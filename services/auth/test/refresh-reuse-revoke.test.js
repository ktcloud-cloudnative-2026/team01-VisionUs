'use strict';
/**
 * Refresh 재사용(reused) 감지 시 사용자 토큰 전체 폐기 (REFRESH_REUSE_REVOKE_ALL=true)
 *   - reused → 그 사용자의 살아 있는 Refresh 토큰을 전부 폐기, 응답은 그대로 401
 *   - race(10초 안) · invalid · expired 는 폐기하지 않음
 *   - 다른 사용자의 토큰은 건드리지 않음
 *   - 전체 폐기는 401 을 던지는 트랜잭션 밖에서 해야 ROLLBACK 되지 않는다 → 폐기가 실제로 남아 있는지 확인
 * 가짜 DB 방식은 refresh-reuse.test.js 와 같다 (스위치는 프로세스 시작 때 읽으므로 파일을 나눔).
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
process.env.REFRESH_REUSE_REVOKE_ALL = 'true'; // 이 파일만 스위치 켬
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

const issueFor = (userId) => {
  const token = jwt.sign({ typ: 'refresh' }, privateKey, {
    algorithm: 'RS256', issuer: 'homeiot-auth', audience: 'homeiot-refresh', keyid: 'homeiot-1',
    subject: String(userId), expiresIn: 3600, jwtid: crypto.randomUUID(),
  });
  table.set(sha256(token), { user_id: userId, revoked_at: null });
  return token;
};
const alive = (token) => table.get(sha256(token)).revoked_at === null;

test('reused → 401, 그 사용자의 살아 있는 토큰이 전부 폐기됨 (ROLLBACK 되지 않고 남음)', async () => {
  const old = issue(); revokedSecondsAgo(old, 60); // 옛 토큰 (탈취 의심)
  const phone = issue();  // 같은 사용자의 다른 기기
  const laptop = issue();
  assert.equal((await refresh(old)).status, 401);
  assert.equal(alive(phone), false, '다른 기기 토큰이 아직 살아 있음');
  assert.equal(alive(laptop), false);
  // 폐기된 토큰으로 갱신해도 401
  assert.equal((await refresh(phone)).status, 401);
});

test('폐기한 개수를 warn 로그로 남김, 토큰 원문 · 해시는 없음', async () => {
  const old = issue(); revokedSecondsAgo(old, 60);
  const a = issue(); const b = issue();
  logs.length = 0;
  await refresh(old);
  const line = logs.find((l) => l.msg === 'refresh token reuse: all tokens revoked');
  assert.ok(line, '전체 폐기 로그가 없음');
  assert.equal(line.level, 'warn');
  assert.equal(line.userId, 1);
  assert.equal(typeof line.revokedCount, 'number');
  assert.ok(line.revokedCount >= 2);
  const all = JSON.stringify(logs);
  for (const t of [old, a, b]) assert.ok(!all.includes(t) && !all.includes(sha256(t)), '로그에 토큰 · 해시가 남음');
});

test('다른 사용자의 토큰은 폐기하지 않음', async () => {
  const old = issue(); revokedSecondsAgo(old, 60); // 사용자 1
  const other = issueFor(2);
  assert.equal((await refresh(old)).status, 401);
  assert.equal(alive(other), true);
});

test('race(폐기된 지 10초 안)는 전체 폐기를 하지 않음', async () => {
  const t = issue(); revokedSecondsAgo(t, 2);
  const live = issue();
  assert.equal((await refresh(t)).status, 401);
  assert.equal(alive(live), true);
});

test('DB에 없는 토큰(invalid) · DB 기준 만료(expired)도 전체 폐기를 하지 않음', async () => {
  const gone = issue(); table.delete(sha256(gone));
  const expired = issue(); table.get(sha256(expired)).expired = true;
  const live = issue();
  assert.equal((await refresh(gone)).status, 401);
  assert.equal((await refresh(expired)).status, 401);
  assert.equal(alive(live), true);
});

test('reused 의 응답은 스위치와 상관없이 같은 401 (공격자에게 폐기 여부를 알리지 않음)', async () => {
  const a = issue(); revokedSecondsAgo(a, 1);   // race
  const b = issue(); revokedSecondsAgo(b, 60);  // reused (+ 전체 폐기)
  const [ja, jb] = [await (await refresh(a)).json(), await (await refresh(b)).json()];
  assert.deepEqual(ja.error, jb.error);
});

test('reused 는 지표도 그대로 +1 (경보는 전체 폐기와 별개로 계속 울림)', async () => {
  const before = await count('reused');
  const t = issue(); revokedSecondsAgo(t, 60);
  await refresh(t);
  assert.equal(await count('reused'), before + 1);
});
