'use strict';
/**
 * 보안 지표 테스트: 로그인 실패 후 /metrics 의 homeiot_auth_logins_total{result="fail"} 이 1 오르는지.
 * CI(Jenkins 테스트 단계)에는 DB가 없으므로 pg 의 query 를 가짜로 바꾸고,
 * JWT 키는 테스트할 때만 새로 만든다 (진짜 키 사용 X, 파일에 남지 않음).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

// 1) 가짜 DB: 어떤 사용자도 없다고 대답
const pgPath = require.resolve('pg', { paths: [path.join(__dirname, '../common/src')] });
const { Pool } = require(pgPath);
Pool.prototype.query = async () => ({ rows: [], rowCount: 0 });
Pool.prototype.end = async () => {};

// 2) 테스트용 키 · 빈 포트 아무거나
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.PORT = '0';
process.env.DB_PASSWORD = 'unused-in-test'; // 형식만 채움. query 가 가짜라 DB에 연결하지 않음
process.env.LOG_LEVEL = 'error';

const { server } = require('../src/index');

const base = () => `http://127.0.0.1:${server.address().port}`;
const failCount = async () => {
  const text = await (await fetch(`${base()}/metrics`)).text();
  const m = text.match(/^homeiot_auth_logins_total\{[^}]*result="fail"[^}]*\} (\d+)/m);
  return m ? Number(m[1]) : 0;
};

test.after(() => server.close());

// 이 테스트는 로그인 요청 전에 돌아야 하므로 파일 맨 앞에 둔다 (#194)
test('시작하자마자 결과별 줄이 0으로 있다 (재시작 직후 첫 공격도 경보가 세도록)', async () => {
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const text = await (await fetch(`${base()}/metrics`)).text();
  const expected = [
    ['homeiot_auth_logins_total', ['success', 'fail', 'locked']],
    ['homeiot_auth_refresh_total', ['ok', 'invalid', 'expired', 'race', 'reused']],
  ];
  for (const [name, results] of expected) {
    for (const result of results) {
      const re = new RegExp(`^${name}\\{[^}]*result="${result}"[^}]*\\} 0$`, 'm');
      assert.match(text, re, `${name}{result="${result}"} 0 이 없음`);
    }
  }
});

test('로그인 실패 후 homeiot_auth_logins_total{result="fail"} 이 1 오른다', async () => {
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const before = await failCount();

  const res = await fetch(`${base()}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@test.local', password: 'wrong-password' }),
  });
  assert.equal(res.status, 401);

  assert.equal(await failCount(), before + 1);
});
