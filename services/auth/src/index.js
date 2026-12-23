'use strict';
/**
 * auth-service : 회원가입 · 로그인 · JWT 발급 (포트 3001)
 *   POST /api/v1/auth/signup        US-01  (동 building · 호수 unit 필수 → 세대(households)에 연결)
 *   POST /api/v1/auth/login         US-02
 *   POST /api/v1/auth/refresh
 *   POST /api/v1/auth/logout        (인증 필요)
 *   GET  /api/v1/users/me           (인증 필요)
 *   GET  /api/v1/auth/.well-known/jwks.json   공개키 (JWKS)
 *
 * 토큰 발급만 한다. API 요청의 Access 토큰 검증은 Gateway(Envoy / dev-gateway)에서만 하고,
 * 이 서비스도 다른 서비스처럼 Gateway 가 넣어 준 x-user-id 로 사용자를 식별한다.
 *  - Access 토큰  : aud=homeiot          → Gateway 가 받아들이는 토큰
 *  - Refresh 토큰 : aud=homeiot-refresh  → Gateway 가 거부함. /auth/refresh 에서만 이 서비스가 확인
 *
 * 세대(동·호수): 가입할 때 받은 동·호수로 households 를 찾거나 만들고 users.household_id 에 연결한다.
 * 같은 동·호수로 가입한 사용자는 같은 세대 → 기기를 함께 본다.
 * Access 토큰에 hid(세대 ID) · building · unit 을 넣어 화면 표시에 쓴다 (권한 판단은 각 서비스가 DB 로 한다).
 */
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  createService, createPool, requireUser, express, env, envInt, envSecret,
  Errors, AppError, ok, wrap, tx,
} = require('@homeiot/common');

const svc = createService('auth-service');
const { logger } = svc;
const pool = createPool(logger);

// 보안 지표. 라벨은 result만 (이메일 · userId 넣지 않음: 개인정보 + 그래프 줄 폭발)
const loginCounter = new svc.promClient.Counter({
  name: 'homeiot_auth_logins_total', help: '로그인 시도 결과', labelNames: ['result'], registers: [svc.registry],
});
const refreshCounter = new svc.promClient.Counter({
  name: 'homeiot_auth_refresh_total', help: 'Refresh 토큰 재발급 결과', labelNames: ['result'], registers: [svc.registry],
});
// 시작할 때 결과별 줄을 0으로 미리 만든다 (#194)
// → 줄이 첫 실패 때 처음 생기면 Prometheus increase() 가 처음 본 값을 출발점으로 삼아서, 처음 생긴 줄의 첫 증가분을 경보가 놓친다
// (Refresh race · reused 는 평소 0이라 특히 중요: 첫 탈취 신호를 경보가 놓치지 않게)
for (const result of ['success', 'fail', 'locked']) loginCounter.inc({ result }, 0);
for (const result of ['ok', 'invalid', 'expired', 'race', 'reused']) refreshCounter.inc({ result }, 0);

const privateKey = envSecret('JWT_PRIVATE_KEY');
const publicKey = crypto.createPublicKey(privateKey); // 개인키에서 공개키를 꺼냄 (JWKS 제공 · Refresh 토큰 확인용)
const ISSUER = env('JWT_ISSUER', 'homeiot-auth');
const AUDIENCE = env('JWT_AUDIENCE', 'homeiot');
const REFRESH_AUDIENCE = `${AUDIENCE}-refresh`;
const ACCESS_TTL = envInt('ACCESS_TOKEN_TTL_SEC', 3600);
const REFRESH_TTL = envInt('REFRESH_TOKEN_TTL_SEC', 14 * 24 * 3600);
const KID = env('JWT_KID', 'homeiot-1');
// Refresh 재사용 감지: 폐기된 지 이 시간(초) 안에 다시 온 토큰은 정상 동시 요청(race)으로 본다
// (탭 두 개가 동시에 갱신하면 늦은 쪽이 방금 폐기된 토큰을 낸다)
const REUSE_GRACE_SEC = envInt('REFRESH_REUSE_GRACE_SEC', 10);
// 재사용(reused)이 감지되면 그 사용자의 살아 있는 Refresh 토큰을 전부 폐기한다 (정상 사용자도 다시 로그인해야 함).
// 기본은 끔(감지 · 경보만). 켜는 값은 'true'. 이미 발급된 Access 토큰(ACCESS_TTL)은 만료까지 유효하다
const REUSE_REVOKE_ALL = env('REFRESH_REUSE_REVOKE_ALL', 'false') === 'true';

const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

// 계정이 없을 때 비교할 가짜 해시. 시작할 때 한 번만 만들고, 실제 비밀번호 해시와 같은 강도(10)로 맞춘다
// → 없는 계정도 bcrypt 비교 시간이 똑같이 걸려서, 응답 시간으로 가입 여부를 알 수 없다 (#173)
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

// 로그인 시도 제한 (#177): 같은 이메일로 15분 안에 10번 시도(성공하면 초기화)하면 15분 잠금
// 파드 메모리에만 저장 → 파드마다 따로 세고, 재시작하면 초기화된다 (이슈의 "한계" 참고)
const LOCK_MAX_TRIES = 10;
const LOCK_MS = 15 * 60 * 1000;
const LOCK_MAX_KEYS = 10000; // 메모리 보호: 기억하는 이메일 수 상한
const attempts = new Map(); // 이메일 → { tries, first, lockedUntil }

function recordAttempt(key, now) {
  let a = attempts.get(key);
  if (!a || now - a.first > LOCK_MS) { // 처음이거나 15분 지난 기록이면 새로 센다
    if (!a && attempts.size >= LOCK_MAX_KEYS) {
      // 지난 기록부터 정리하고, 그래도 차 있으면 가장 오래된 것 하나를 지운다
      for (const [k, v] of attempts) if (v.lockedUntil < now && now - v.first > LOCK_MS) attempts.delete(k);
      if (attempts.size >= LOCK_MAX_KEYS) attempts.delete(attempts.keys().next().value);
    }
    a = { tries: 0, first: now, lockedUntil: 0 };
    attempts.set(key, a);
  }
  a.tries += 1;
  if (a.tries >= LOCK_MAX_TRIES) a.lockedUntil = now + LOCK_MS;
  return a;
}

// 서버 쪽 에러(DB 장애 등)로 비밀번호 판정을 못 한 시도는 되돌린다
// → 장애 뒤에 정상 사용자가 잠기거나, 부하 테스트에서 잠금 때문에 결과가 나빠지지 않게
// (그사이 다른 요청이 성공해서 기록이 지워졌거나 새로 시작됐으면 건드리지 않음)
function undoAttempt(key, a) {
  if (attempts.get(key) !== a || a.tries <= 0) return;
  a.tries -= 1;
  if (a.tries < LOCK_MAX_TRIES) a.lockedUntil = 0;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 동·호수 정리: "101동" → "101", " 1203호 " → "1203", "0101" → "101"
 * 숫자가 아니거나 범위를 벗어나면 null (동 1~9999, 호수 1~99999)
 */
function normalizeNo(v, maxLen) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim().replace(/\s+/g, '').replace(/(동|호)$/, '');
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n < 1 || String(n).length > maxLen) return null;
  return String(n);
}

const USER_SELECT = `
  SELECT u.user_id, u.email, u.name, u.password_hash, u.household_id, h.building, h.unit
  FROM users u JOIN households h ON h.household_id = u.household_id`;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function signTokens(user) {
  const base = { issuer: ISSUER, algorithm: 'RS256', keyid: KID, subject: String(user.user_id) };
  const accessToken = jwt.sign({
    typ: 'access', email: user.email, name: user.name,
    hid: Number(user.household_id), building: user.building, unit: user.unit,
  }, privateKey,
    { ...base, audience: AUDIENCE, expiresIn: ACCESS_TTL });
  const refreshToken = jwt.sign({ typ: 'refresh' }, privateKey,
    { ...base, audience: REFRESH_AUDIENCE, expiresIn: REFRESH_TTL, jwtid: crypto.randomUUID() });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL };
}

async function saveRefresh(db, userId, refreshToken) {
  await db.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [userId, sha256(refreshToken), REFRESH_TTL],
  );
}

// 재사용 감지 시: 그 사용자의 살아 있는 Refresh 토큰을 전부 폐기 (원문 · 해시는 로그에 남기지 않음)
// 폐기에 실패해도 응답은 그대로 401 이므로 여기서 에러를 던지지 않고 로그만 남긴다
async function revokeAllTokens(userId) {
  try {
    const { rowCount } = await pool.query(
      'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    logger.warn('refresh token reuse: all tokens revoked', { userId, revokedCount: rowCount });
  } catch (err) {
    logger.error('refresh token reuse: revoke all failed', { userId, err });
  }
}

const r = express.Router();

// US-01 회원가입
r.post('/auth/signup', wrap(async (req, res) => {
  const { email, password, name } = req.body ?? {};
  const building = normalizeNo(req.body?.building, 4);
  const unit = normalizeNo(req.body?.unit, 5);
  const details = [];
  // 길이를 먼저 본다: 아주 긴 문자열이 정규식에 들어가면 검사 시간이 길이의 제곱으로 늘어나 auth 전체가 멈춘다 (ReDoS)
  if (typeof email !== 'string' || email.length > 255 || !EMAIL_RE.test(email)) details.push({ field: 'email', message: '이메일 형식이 올바르지 않습니다.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) details.push({ field: 'password', message: '비밀번호는 8자 이상(72자 이하)이어야 합니다.' });
  if (typeof name !== 'string' || !name.trim() || name.length > 50) details.push({ field: 'name', message: '이름을 입력하세요 (50자 이하).' });
  // 동·호수 필수 (비어 있거나 숫자가 아니면 가입 거절)
  const empty = (v) => v === undefined || v === null || String(v).trim() === '';
  if (empty(req.body?.building)) details.push({ field: 'building', message: '동을 입력하세요 (필수).' });
  else if (!building) details.push({ field: 'building', message: '동은 1~9999 사이 숫자입니다 (예: 101).' });
  if (empty(req.body?.unit)) details.push({ field: 'unit', message: '호수를 입력하세요 (필수).' });
  else if (!unit) details.push({ field: 'unit', message: '호수는 1~99999 사이 숫자입니다 (예: 1203).' });
  if (details.length) throw Errors.invalid('입력값을 확인하세요.', details);

  const hash = await bcrypt.hash(password, 10);
  try {
    const user = await tx(pool, async (db) => {
      // 세대가 없으면 만들고, 있으면 그 세대를 쓴다 (DO UPDATE 는 기존 행의 id 를 돌려받기 위한 것)
      const { rows: hh } = await db.query(
        `INSERT INTO households (building, unit) VALUES ($1, $2)
         ON CONFLICT (building, unit) DO UPDATE SET building = EXCLUDED.building
         RETURNING household_id`,
        [building, unit],
      );
      const { rows } = await db.query(
        'INSERT INTO users (email, password_hash, name, household_id) VALUES ($1, $2, $3, $4) RETURNING user_id, email, name, household_id',
        [email.toLowerCase(), hash, name.trim(), hh[0].household_id],
      );
      return rows[0];
    });
    logger.info('user signed up', { userId: user.user_id, householdId: user.household_id });
    ok(res, {
      userId: Number(user.user_id), email: user.email, name: user.name,
      householdId: Number(user.household_id), building, unit,
    }, 201);
  } catch (e) {
    if (e.code === '23505') throw Errors.emailDuplicated();
    throw e;
  }
}));

// US-02 로그인
r.post('/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') throw Errors.invalid('이메일과 비밀번호를 입력하세요.');
  if (email.length > 255) throw Errors.invalid('이메일 형식이 올바르지 않습니다.'); // 가입과 같은 규칙. 긴 이메일로 메모리 채우기 방지

  // 잠겨 있으면 DB · 비밀번호 확인 없이 바로 429 (있는 계정 · 없는 계정 같은 응답, 잠금 중 시도는 횟수에 안 더함)
  const key = email.trim().toLowerCase();
  const now = Date.now();
  const lock = attempts.get(key);
  if (lock && lock.lockedUntil > now) {
    loginCounter.inc({ result: 'locked' });
    res.set('Retry-After', String(Math.ceil((lock.lockedUntil - now) / 1000)));
    throw new AppError(429, 'TOO_MANY_REQUESTS', '로그인에 여러 번 실패해 15분 동안 로그인할 수 없습니다. 잠시 후 다시 시도하세요.');
  }
  // 시도하자마자 센다 → DB · bcrypt 를 기다리는 사이에 동시에 몰아 보내도 11번째부터 막힌다
  // (없는 계정도 똑같이 센다: 잠금 여부로 가입 여부가 드러나지 않게)
  const attempt = recordAttempt(key, now);

  let user;
  let passwordOk;
  try {
    // 여기까지(DB 조회 · 비밀번호 판정)에서 난 에러만 되돌린다.
    // 비밀번호가 맞은 뒤(토큰 저장 등)의 에러는 되돌리지 않음: 그 500 자체가 "정답"이라는 신호라서
    const { rows } = await pool.query(`${USER_SELECT} WHERE u.email = $1`, [email.toLowerCase()]);
    user = rows[0];
    // 계정 존재 여부를 드러내지 않도록 같은 메시지 · 같은 시간으로 응답
    // (계정이 없어도 가짜 해시와 비교해서 bcrypt 시간을 맞춤. 가짜 해시는 어떤 비밀번호와도 맞지 않음)
    passwordOk = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  } catch (e) {
    undoAttempt(key, attempt);
    throw e;
  }
  if (!user || !passwordOk) {
    loginCounter.inc({ result: 'fail' });
    throw Errors.unauthorized('이메일 또는 비밀번호를 확인하세요.');
  }
  attempts.delete(key); // 성공하면 시도 횟수 초기화
  const tokens = signTokens(user);
  await saveRefresh(pool, user.user_id, tokens.refreshToken);
  loginCounter.inc({ result: 'success' });
  ok(res, tokens);
}));

// Access 토큰 재발급 (Refresh 토큰 회전)
r.post('/auth/refresh', wrap(async (req, res) => {
  const { refreshToken } = req.body ?? {};
  if (typeof refreshToken !== 'string') throw Errors.invalid('refreshToken 이 필요합니다.');
  // Refresh 토큰은 Gateway 를 거치지 않는 공개 경로로 오므로 여기서 서명·만료를 확인 (재발급 절차의 일부)
  let payload;
  try {
    payload = jwt.verify(refreshToken, publicKey, { algorithms: ['RS256'], issuer: ISSUER, audience: REFRESH_AUDIENCE });
  } catch (e) {
    const expired = e.name === 'TokenExpiredError';
    refreshCounter.inc({ result: expired ? 'expired' : 'invalid' });
    throw expired ? Errors.tokenExpired() : Errors.unauthorized('유효하지 않은 토큰입니다.');
  }
  let reusedUserId = null; // reused 로 판정된 토큰의 주인 (트랜잭션 밖에서 전체 폐기하려고 기록)
  const rotate = async (db) => {
    const { rowCount } = await db.query(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [sha256(refreshToken)],
    );
    if (rowCount === 0) {
      // 폐기할 살아 있는 토큰이 없었다 → 왜인지 한 번 더 확인해서 지표를 나눈다 (응답은 모두 같은 401)
      // 경과 시간은 DB 의 now() 로 계산 → 파드마다 시계가 달라도 같은 결과
      const { rows: [old] } = await db.query(
        `SELECT user_id, EXTRACT(EPOCH FROM (now() - revoked_at)) AS revoked_sec
         FROM refresh_tokens WHERE token_hash = $1`,
        [sha256(refreshToken)],
      );
      if (!old) {
        refreshCounter.inc({ result: 'invalid' }); // DB에 기록이 없는 토큰
      } else if (old.revoked_sec === null) {
        refreshCounter.inc({ result: 'expired' }); // 기록 있음 + 폐기 안 됨 → DB 기준 만료
      } else {
        const revokedSec = Number(old.revoked_sec);
        if (revokedSec <= REUSE_GRACE_SEC) {
          // 정상 동시 요청. 유예 시간이 적당한지 나중에 판단하도록 실제 간격을 info 로 남긴다
          // (dev · prod 는 LOG_LEVEL=info 라 debug 로 남기면 보이지 않음. race 는 드물어서 로그 양 부담 없음)
          refreshCounter.inc({ result: 'race' });
          logger.info('refresh token race', { userId: old.user_id, revokedSec });
        } else {
          // 오래전에 폐기된 토큰이 다시 왔다 → 누군가 옛 토큰을 들고 있었다 (탈취 의심 → HomeIotRefreshReuse 경보)
          // 토큰 원문 · 해시는 남기지 않는다. request_id 는 공통 로거가 자동으로 붙인다
          refreshCounter.inc({ result: 'reused' });
          reusedUserId = old.user_id;
          logger.warn('refresh token reuse detected', { userId: old.user_id, revokedSec: Math.round(revokedSec) });
        }
      }
      throw Errors.unauthorized('폐기되었거나 만료된 토큰입니다.');
    }
    const { rows } = await db.query(`${USER_SELECT} WHERE u.user_id = $1`, [payload.sub]);
    if (!rows[0]) {
      refreshCounter.inc({ result: 'invalid' });
      throw Errors.unauthorized();
    }
    const tokens = signTokens(rows[0]);
    await saveRefresh(db, rows[0].user_id, tokens.refreshToken);
    return tokens;
  };
  let result;
  try {
    result = await tx(pool, rotate);
  } catch (e) {
    // 트랜잭션 안에서 401 을 던지면 ROLLBACK 되므로, 전체 폐기는 트랜잭션이 끝난 여기서 한다
    if (reusedUserId !== null && REUSE_REVOKE_ALL) await revokeAllTokens(reusedUserId);
    throw e;
  }
  refreshCounter.inc({ result: 'ok' });
  ok(res, result);
}));

// 로그아웃: refreshToken 을 주면 그 토큰만, 없으면 사용자의 모든 토큰 폐기
r.post('/auth/logout', requireUser, wrap(async (req, res) => {
  const { refreshToken } = req.body ?? {};
  if (typeof refreshToken === 'string') {
    await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL',
      [sha256(refreshToken), req.user.id]);
  } else {
    await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.user.id]);
  }
  ok(res, { loggedOut: true });
}));

r.get('/users/me', requireUser, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.user_id, u.email, u.name, u.created_at, u.household_id, h.building, h.unit, h.elevator_enabled
     FROM users u JOIN households h ON h.household_id = u.household_id WHERE u.user_id = $1`, [req.user.id]);
  if (!rows[0]) throw Errors.notFound('사용자를 찾을 수 없습니다.');
  const u = rows[0];
  ok(res, {
    userId: Number(u.user_id), email: u.email, name: u.name, createdAt: u.created_at,
    householdId: Number(u.household_id), building: u.building, unit: u.unit, elevatorEnabled: u.elevator_enabled,
  });
}));

r.get('/auth/.well-known/jwks.json', (req, res) => res.json({ keys: [jwk] }));

svc.app.use('/api/v1', r);
const server = svc.start({
  port: envInt('PORT', 3001),
  readiness: () => pool.query('SELECT 1'),
  onShutdown: () => pool.end(),
});

module.exports = { server, pool }; // 테스트에서 서버를 닫을 때 사용
