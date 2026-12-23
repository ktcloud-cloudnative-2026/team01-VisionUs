'use strict';
/**
 * Refresh 토큰 재사용 감지 (2번 작업 A)
 *   폐기된 Refresh 토큰이 다시 오면 응답은 그대로 401, 지표만 나눠서 센다.
 *   - DB에 없는 토큰            → invalid
 *   - 기록은 있는데 폐기 안 됨  → expired (DB 기준 만료)
 *   - 폐기된 지 10초 이내       → race   (탭 두 개 동시 갱신 같은 정상 경우)
 *   - 폐기된 지 10초 넘음       → reused (탈취 의심 → 경보)
 * CI에는 DB가 없으므로 refresh_tokens 테이블을 메모리(Map)로 흉내 낸다.
 * "몇 초 전에 폐기됐나"는 기다리지 않고 revoked_at 을 과거 시각으로 바꿔서 만든다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const jwt = require('jsonwebtoken');

// 1) 가짜 DB: refresh_tokens 를 Map 으로 (token_hash → { user_id, revoked_at(ms 또는 null), expired })
const table = new Map();
const USER = { user_id: 1, email: 'a@test.local', name: 'tester', household_id: 1, building: '101', unit: '1203' };
async function fakeQuery(sql, params = []) {
  if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [], rowCount: 0 };
  if (sql.includes('UPDATE refresh_tokens') && sql.includes('token_hash = $1')) { // 회전: 살아 있는 토큰만 폐기
    const row = table.get(params[0]);
    if (!row || row.revoked_at !== null || row.expired) return { rows: [], rowCount: 0 };
    row.revoked_at = Date.now();
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('UPDATE refresh_tokens') && sql.includes('user_id = $1')) { // 사용자 전체 폐기
    let n = 0;
    for (const row of table.values()) if (row.user_id === params[0] && row.revoked_at === null) { row.revoked_at = Date.now(); n += 1; }
    return { rows: [], rowCount: n };
  }
  if (sql.includes('revoked_sec')) { // 재사용 감지 조회
    const row = table.get(params[0]);
    if (!row) return { rows: [], rowCount: 0 };
    const sec = row.revoked_at === null ? null : (Date.now() - row.revoked_at) / 1000;
    return { rows: [{ user_id: row.user_id, revoked_sec: sec }], rowCount: 1 };
  }
  if (sql.includes('INSERT INTO refresh_tokens')) {
    table.set(params[1], { user_id: params[0], revoked_at: null });
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('FROM users')) return { rows: [USER], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}
const pgPath = require.resolve('pg', { paths: [path.join(__dirname, '../common/src')] });
const { Pool } = require(pgPath);
Pool.prototype.query = fakeQuery;
Pool.prototype.connect = async () => ({ query: fakeQuery, release() {} }); // tx() 가 쓰는 연결
Pool.prototype.end = async () => {};

// 2) 테스트용 키 · 빈 포트
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.PORT = '0';
process.env.DB_PASSWORD = 'unused-in-test';
process.env.LOG_LEVEL = 'info'; // dev · prod 와 같은 수준: race(info) · reused(warn) 로그가 실제로 보이는지 확인

// 로그 줄 모으기: 테스트 동안 stdout 으로 나가는 JSON 로그를 잡아 둔다
const logs = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const text = String(chunk);
  if (text.startsWith('{')) { for (const l of text.trim().split('\n')) { try { logs.push(JSON.parse(l)); } catch { /* 로그 아님 */ } } return true; }
  return realWrite(chunk, ...rest);
};

const { server } = require('../src/index');
const base = () => `http://127.0.0.1:${server.address().port}`;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// 서버와 같은 키로 Refresh 토큰을 만들고 DB(가짜)에 넣는다
function issue() {
  const token = jwt.sign({ typ: 'refresh' }, privateKey, {
    algorithm: 'RS256', issuer: 'homeiot-auth', audience: 'homeiot-refresh', keyid: 'homeiot-1',
    subject: '1', expiresIn: 3600, jwtid: crypto.randomUUID(),
  });
  table.set(sha256(token), { user_id: 1, revoked_at: null });
  return token;
}
const revokedSecondsAgo = (token, sec) => { table.get(sha256(token)).revoked_at = Date.now() - sec * 1000; };
const refresh = (refreshToken) => fetch(`${base()}/api/v1/auth/refresh`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken }),
});
const count = async (result) => {
  const text = await (await fetch(`${base()}/metrics`)).text();
  const m = text.match(new RegExp(`^homeiot_auth_refresh_total\\{[^}]*result="${result}"[^}]*\\} (\\d+)`, 'm'));
  return m ? Number(m[1]) : null;
};

test.before(async () => { if (!server.listening) await new Promise((r) => server.once('listening', r)); });
test.after(() => server.close());

test('시작하자마자 race · reused 줄이 0으로 있다 (#194와 같은 이유)', async () => {
  assert.equal(await count('race'), 0);
  assert.equal(await count('reused'), 0);
});

test('정상 회전: 살아 있는 토큰 → 200, ok +1', async () => {
  const before = await count('ok');
  const res = await refresh(issue());
  assert.equal(res.status, 200);
  assert.equal(await count('ok'), before + 1);
});

test('폐기된 지 10초 안에 다시 옴 → 401, race +1 (reused 아님)', async () => {
  const t = issue();
  revokedSecondsAgo(t, 2);
  const [race, reused] = [await count('race'), await count('reused')];
  assert.equal((await refresh(t)).status, 401);
  assert.equal(await count('race'), race + 1);
  assert.equal(await count('reused'), reused);
});

test('폐기된 지 10초 넘어서 다시 옴 → 401, reused +1', async () => {
  const t = issue();
  revokedSecondsAgo(t, 30);
  const reused = await count('reused');
  assert.equal((await refresh(t)).status, 401);
  assert.equal(await count('reused'), reused + 1);
});

test('실제 흐름: 한 번 쓴 토큰을 바로 다시 쓰면 race (탭 두 개 동시 갱신)', async () => {
  const t = issue();
  assert.equal((await refresh(t)).status, 200); // 탭 A 성공 → t 폐기
  const race = await count('race');
  assert.equal((await refresh(t)).status, 401); // 탭 B 가 같은 t 로 → 방금 폐기됨
  assert.equal(await count('race'), race + 1);
});

test('DB에 없는 토큰 → 401, invalid +1 (race · reused 아님)', async () => {
  const t = issue();
  table.delete(sha256(t));
  const [invalid, reused] = [await count('invalid'), await count('reused')];
  assert.equal((await refresh(t)).status, 401);
  assert.equal(await count('invalid'), invalid + 1);
  assert.equal(await count('reused'), reused);
});

test('기록은 있는데 폐기 안 됨(DB 기준 만료) → 401, expired +1 (invalid 아님)', async () => {
  const t = issue();
  table.get(sha256(t)).expired = true;
  const [expired, invalid] = [await count('expired'), await count('invalid')];
  assert.equal((await refresh(t)).status, 401);
  assert.equal(await count('expired'), expired + 1);
  assert.equal(await count('invalid'), invalid);
});

test('reused 는 warn 로그: userId · 경과 초 · request_id 만, 토큰은 남기지 않음', async () => {
  const t = issue();
  revokedSecondsAgo(t, 45);
  logs.length = 0;
  await refresh(t);
  const line = logs.find((l) => l.msg === 'refresh token reuse detected');
  assert.ok(line, 'reused 경고 로그가 없음');
  assert.equal(line.level, 'warn');
  assert.equal(line.userId, 1);
  assert.ok(line.revokedSec >= 44 && line.revokedSec <= 46);
  assert.ok(line.request_id, 'request_id 가 없음');
  const all = JSON.stringify(logs);
  assert.ok(!all.includes(t) && !all.includes(sha256(t)), '로그에 토큰 · 해시가 남음');
});

test('race 는 info 로그로 실제 간격만 남김 (유예 시간 판단용, dev · prod 가 LOG_LEVEL=info)', async () => {
  const t = issue();
  revokedSecondsAgo(t, 3);
  logs.length = 0;
  await refresh(t);
  const line = logs.find((l) => l.msg === 'refresh token race');
  assert.ok(line, 'race 로그가 없음');
  assert.equal(line.level, 'info');
  assert.ok(line.revokedSec >= 2.5 && line.revokedSec <= 4);
  assert.ok(!logs.some((l) => l.msg === 'refresh token reuse detected'), 'race 인데 reused 로그가 남음');
});

test('응답은 race · reused 모두 같은 401 메시지 (공격자에게 힌트를 주지 않음)', async () => {
  const a = issue(); revokedSecondsAgo(a, 1);
  const b = issue(); revokedSecondsAgo(b, 60);
  const [ja, jb] = [await (await refresh(a)).json(), await (await refresh(b)).json()];
  assert.deepEqual(ja.error, jb.error);
});

test('기본값(스위치 끔): reused 여도 그 사용자의 다른 살아 있는 토큰은 폐기하지 않음 (감지만)', async () => {
  const old = issue(); revokedSecondsAgo(old, 60);
  const live = issue(); // 같은 사용자의 살아 있는 토큰 (다른 기기)
  assert.equal((await refresh(old)).status, 401);
  assert.equal(table.get(sha256(live)).revoked_at, null);
});
