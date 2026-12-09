'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createLogger, normalizeRequestId, newRequestId, currentRequestId, withRequestId, withRequestIdPayload,
} = require('../common/src/logger');
const { callService } = require('../common/src/http-client');

/** stdout 로 찍힌 JSON 로그 줄을 잡아 온다 */
function captureLogs(fn) {
  const lines = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(JSON.parse(String(chunk))); return true; };
  try { fn(); } finally { process.stdout.write = orig; }
  return lines;
}

test('요청 ID 형식: 영문·숫자·._:- 1~128자만 받음', () => {
  assert.equal(normalizeRequestId('3f2b9c1e-aa'), '3f2b9c1e-aa');
  for (const bad of [undefined, null, '', 'a b', 'a\nb', '"x"', 'x'.repeat(129), 123]) {
    assert.equal(normalizeRequestId(bad), null);
  }
  assert.match(newRequestId(), /^[0-9a-f-]{36}$/);
});

test('요청 컨텍스트 안의 로그에는 request_id 가 붙고, 밖에는 없음', () => {
  const log = createLogger('test-service');
  const lines = captureLogs(() => {
    log.info('outside');
    withRequestId('req-1', () => log.info('inside', { deviceId: 'd1' }));
  });
  assert.equal(lines[0].request_id, undefined);
  assert.equal(lines[1].request_id, 'req-1');
  assert.equal(lines[1].msg, 'inside');
  assert.equal(lines[1].deviceId, 'd1');
});

test('비동기로 이어져도 같은 요청 ID 유지', async () => {
  await withRequestId('req-async', async () => {
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(currentRequestId(), 'req-async');
  });
  assert.equal(currentRequestId(), null);
});

test('MQTT 메시지에 requestId 넣기 (이미 있으면 그대로)', () => {
  assert.deepEqual(withRequestIdPayload({ a: 1 }), { a: 1 }); // 요청 밖
  withRequestId('req-m', () => {
    assert.deepEqual(withRequestIdPayload({ a: 1 }), { a: 1, requestId: 'req-m' });
    assert.deepEqual(withRequestIdPayload({ requestId: 'other' }), { requestId: 'other' });
    assert.equal(withRequestIdPayload(null), null);
  });
});

test('서비스 호출 시 x-request-id 헤더 전달', async () => {
  const origFetch = global.fetch;
  let sent;
  global.fetch = async (url, opts) => {
    sent = opts.headers;
    return { ok: true, status: 200, json: async () => ({ success: true, data: { ok: 1 } }) };
  };
  try {
    await withRequestId('req-h', () => callService('http://x', '/y', { user: { id: 1, email: 'a@b.c' } }));
    assert.equal(sent['x-request-id'], 'req-h');
    await callService('http://x', '/y', {});
    assert.equal(sent['x-request-id'], undefined);
  } finally {
    global.fetch = origFetch;
  }
});
