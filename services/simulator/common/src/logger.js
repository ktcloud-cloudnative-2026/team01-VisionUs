'use strict';
/**
 * JSON 한 줄 로그 (Loki 수집 전제). 필드: time, level, service, request_id, msg, ...extra
 *
 * 요청 추적 (request_id)
 *  - HTTP 요청마다 x-request-id 를 받아(없으면 새로 만들어) 요청 컨텍스트에 넣는다 (service.js)
 *  - 그 요청을 처리하는 동안 찍는 모든 로그에 request_id 가 자동으로 붙는다 (AsyncLocalStorage)
 *  - 다른 서비스 호출(http-client.js)에는 x-request-id 헤더로, MQTT 메시지(mqtt.js)에는 requestId 필드로 넘긴다
 *  - MQTT 메시지를 받으면 메시지의 requestId 로 컨텍스트를 만든다 → 서비스 · MQTT 를 건너도 같은 ID 로 검색
 *  Loki: {namespace="home-iot"} | json | request_id="<id>"
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/; // 로그를 깨뜨리는 값(줄바꿈·따옴표 등)은 받지 않음

const context = new AsyncLocalStorage();

/** 받은 요청 ID 가 쓸 수 있는 값이면 그대로, 아니면 null */
const normalizeRequestId = (v) => (typeof v === 'string' && REQUEST_ID_RE.test(v) ? v : null);
const newRequestId = () => randomUUID();
/** 지금 처리 중인 요청의 ID (요청 밖이면 null) */
const currentRequestId = () => context.getStore()?.requestId ?? null;
/** fn 을 주어진 요청 ID 컨텍스트에서 실행 (id 가 없거나 이상하면 request_id 없이 실행) */
const withRequestId = (requestId, fn) => context.run({ requestId: normalizeRequestId(requestId) }, fn);

/** MQTT 로 보낼 메시지에 지금 요청 ID 를 requestId 로 넣는다 (이미 있으면 그대로) */
function withRequestIdPayload(message) {
  const requestId = currentRequestId();
  if (!requestId || !message || typeof message !== 'object' || Array.isArray(message)) return message;
  if (message.requestId !== undefined) return message;
  return { ...message, requestId };
}

function createLogger(service) {
  const min = LEVELS[process.env.LOG_LEVEL || 'info'] ?? 20;
  const write = (level, msg, extra) => {
    if (LEVELS[level] < min) return;
    const line = { time: new Date().toISOString(), level, service };
    const requestId = currentRequestId();
    if (requestId) line.request_id = requestId;
    line.msg = msg;
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        line[k] = v instanceof Error ? { message: v.message, stack: v.stack } : v;
      }
    }
    (level === 'error' ? process.stderr : process.stdout).write(JSON.stringify(line) + '\n');
  };
  return {
    debug: (m, e) => write('debug', m, e),
    info: (m, e) => write('info', m, e),
    warn: (m, e) => write('warn', m, e),
    error: (m, e) => write('error', m, e),
  };
}

module.exports = {
  createLogger, REQUEST_ID_HEADER, normalizeRequestId, newRequestId,
  currentRequestId, withRequestId, withRequestIdPayload,
};
