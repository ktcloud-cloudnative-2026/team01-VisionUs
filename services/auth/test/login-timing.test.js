'use strict';
/**
 * 로그인 응답 시간으로 계정 존재 여부가 드러나지 않는지 (#173)
 * 계정이 없어도 bcrypt 비교를 한 번 하는지 확인한다. 시간을 직접 재면 컴퓨터 속도에 따라 흔들리므로 호출 여부로 본다.
 * CI(Jenkins 테스트 단계)에는 DB가 없으므로 pg 의 query 를 가짜로 바꾸고, JWT 키는 테스트할 때만 새로 만든다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcryptjs');

// 1) 가짜 DB: 이메일에 따라 사용자 있음 / 없음
const REAL_HASH = bcrypt.hashSync('correct-password', 10);
const pgPath = require.resolve('pg', { paths: [path.join(__dirname, '../common/src')] });
const { Pool } = require(pgPath);
Pool.prototype.query = async (sql, params = []) => {
  if (params[0] === 'exists@test.local') {
    return { rows: [{ user_id: 1, email: 'exists@test.local', name: 'tester', password_hash: REAL_HASH, household_id: 1, building: '101', unit: '1203' }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};
Pool.prototype.end = async () => {};

// 2) bcrypt.compare 호출 기록
const calls = [];
const realCompare = bcrypt.compare;
bcrypt.compare = async (password, hash) => { calls.push(hash); return realCompare(password, hash); };

// 3) 테스트용 키 · 빈 포트 아무거나
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.PORT = '0';
process.env.DB_PASSWORD = 'unused-in-test'; // 형식만 채움. query 가 가짜라 DB에 연결하지 않음
process.env.LOG_LEVEL = 'error';

const { server } = require('../src/index');
const base = () => `http://127.0.0.1:${server.address().port}`;
const login = (email, password) => fetch(`${base()}/api/v1/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
});

test.before(async () => { if (!server.listening) await new Promise((r) => server.once('listening', r)); });
test.after(() => server.close());

test('없는 계정도 bcrypt 비교를 한 번 하고 401', async () => {
  calls.length = 0;
  const res = await login('nobody@test.local', 'wrong-password');
  assert.equal(res.status, 401);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0], REAL_HASH); // 가짜 해시와 비교
  assert.match(calls[0], /^\$2[aby]\$10\$/); // 실제 해시와 같은 강도(10)
});

test('있는 계정 · 비밀번호 틀림도 bcrypt 비교 한 번, 같은 401 메시지', async () => {
  calls.length = 0;
  const a = await login('exists@test.local', 'wrong-password');
  const b = await login('nobody@test.local', 'wrong-password');
  assert.equal(a.status, 401);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], REAL_HASH);
  assert.deepEqual((await a.json()).error?.message, (await b.json()).error?.message);
});
