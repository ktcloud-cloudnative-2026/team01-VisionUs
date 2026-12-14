'use strict';
/**
 * 로그인 시도 제한 (#177): 같은 이메일로 15분 안에 10번 시도(성공하면 초기화)하면 15분 잠금 → 429
 * 나중에 로그인 코드를 고칠 때 아래 규칙이 깨지지 않았는지 확인하는 테스트.
 *   - 횟수는 "시도하자마자" 센다 (동시에 몰아 보내도 10번만 통과)
 *   - 없는 이메일도 똑같이 세고 잠근다 (가입 여부가 드러나지 않게)
 *   - 서버 쪽 에러(DB 장애)는 세지 않는다
 * CI(Jenkins 테스트 단계)에는 DB가 없으므로 pg 의 query 를 가짜로 바꾸고, JWT 키는 테스트할 때만 새로 만든다.
 * 잠금 기록은 서버 메모리에 남으므로 테스트마다 다른 이메일을 쓴다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcryptjs');

// 1) 가짜 DB: "exists" 로 시작하는 이메일은 있는 계정 (비밀번호 correct-password)
//    진짜 DB처럼 조금 늦게 응답 (동시 요청 테스트용). dbDown 이면 에러
const REAL_HASH = bcrypt.hashSync('correct-password', 10);
let dbDown = false;
const pgPath = require.resolve('pg', { paths: [path.join(__dirname, '../common/src')] });
const { Pool } = require(pgPath);
Pool.prototype.query = async (sql, params = []) => {
  await new Promise((r) => setTimeout(r, 5));
  if (dbDown) throw new Error('db down (test)');
  if (typeof params[0] === 'string' && params[0].startsWith('exists')) {
    return { rows: [{ user_id: 1, email: params[0], name: 'tester', password_hash: REAL_HASH, household_id: 1, building: '101', unit: '1203' }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};
Pool.prototype.end = async () => {};

// 2) 테스트용 키 · 빈 포트 아무거나
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.PORT = '0';
process.env.DB_PASSWORD = 'unused-in-test'; // 형식만 채움. query 가 가짜라 DB에 연결하지 않음
process.env.LOG_LEVEL = 'error'; // 마지막 DB 장애 테스트는 일부러 에러 로그(db down)를 남긴다

const { server } = require('../src/index');
const base = () => `http://127.0.0.1:${server.address().port}`;
const login = (email, password = 'wrong-password') => fetch(`${base()}/api/v1/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
});
const statuses = async (email, n, password) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push((await login(email, password)).status);
  return out;
};
const lockedCount = async () => {
  const text = await (await fetch(`${base()}/metrics`)).text();
  const m = text.match(/^homeiot_auth_logins_total\{[^}]*result="locked"[^}]*\} (\d+)/m);
  return m ? Number(m[1]) : 0;
};

test.before(async () => { if (!server.listening) await new Promise((r) => server.once('listening', r)); });
test.after(() => server.close());

test('같은 이메일 10번 시도 → 11번째 429 (Retry-After · 지표 locked)', async () => {
  const before = await lockedCount();
  assert.deepEqual(await statuses('a1@test.local', 10), Array(10).fill(401));
  const res = await login('a1@test.local');
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.code, 'TOO_MANY_REQUESTS');
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.equal(await lockedCount(), before + 1);
});

test('동시에 30번 몰아 보내도 비밀번호 확인(401)은 10번만', async () => {
  const res = await Promise.all(Array.from({ length: 30 }, () => login('a2@test.local').then((r) => r.status)));
  assert.equal(res.filter((s) => s === 401).length, 10);
  assert.equal(res.filter((s) => s === 429).length, 20);
});

test('잠긴 계정은 맞는 비밀번호도 429 · 없는 계정도 똑같이 잠김', async () => {
  await statuses('exists-lock@test.local', 10);
  assert.equal((await login('exists-lock@test.local', 'correct-password')).status, 429);
  await statuses('nobody-lock@test.local', 10);
  assert.equal((await login('nobody-lock@test.local')).status, 429);
});

test('한 이메일이 잠겨도 다른 이메일은 영향 없음', async () => {
  await statuses('a4@test.local', 11);
  assert.equal((await login('a4-other@test.local')).status, 401);
});

test('9번 틀린 뒤 성공하면 초기화 → 다시 10번 틀려도 모두 401', async () => {
  assert.deepEqual(await statuses('exists-reset@test.local', 9), Array(9).fill(401));
  assert.equal((await login('exists-reset@test.local', 'correct-password')).status, 200);
  assert.deepEqual(await statuses('exists-reset@test.local', 10), Array(10).fill(401));
});

test('대소문자 · 앞뒤 공백만 바꾼 이메일도 같은 이메일로 센다', async () => {
  await statuses('Case@Test.local', 5);
  await statuses('  case@test.local ', 5);
  assert.equal((await login('CASE@TEST.LOCAL')).status, 429);
});

test('255자 넘는 이메일은 400 (가입과 같은 규칙 · 메모리 보호)', async () => {
  assert.equal((await login(`${'a'.repeat(250)}@test.local`)).status, 400);
});

test('회원가입: 아주 긴 이메일은 정규식 검사 전에 바로 400 (ReDoS 방지)', async () => {
  // "a@" 뒤에 점을 잔뜩 붙이면 이메일 정규식이 되돌아가며 다시 맞춰 보느라 수 초가 걸린다 (길이의 제곱)
  // 길이(255자)를 먼저 보면 정규식까지 가지 않고 바로 거절된다
  const email = `a@${'.'.repeat(90000)} `;
  const started = Date.now();
  const res = await fetch(`${base()}/api/v1/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'tester', building: '101', unit: '1203' }),
  });
  assert.equal(res.status, 400);
  assert.ok(Date.now() - started < 1000, `거절까지 ${Date.now() - started}ms (1초 넘으면 정규식이 먼저 돈 것)`);
});

test('DB 장애로 판정 못 한 시도는 세지 않음 → 회복 후 바로 401', async () => {
  dbDown = true;
  try {
    assert.deepEqual(await statuses('a8@test.local', 12), Array(12).fill(500));
  } finally {
    dbDown = false;
  }
  assert.equal((await login('a8@test.local')).status, 401);
});
