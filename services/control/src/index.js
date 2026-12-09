'use strict';
/**
 * control-service : 명령 발행 · 응답 처리 (포트 3003)
 *   POST /api/v1/devices/:deviceId/commands   US-07 ~ US-11
 *   POST /api/v1/elevator/calls               US-12  동 공용 엘리베이터 호출 (floor 생략 시 우리 세대 층)
 *   GET  /api/v1/elevator/calls/:callId       US-12  우리 세대 호출만 조회
 *
 * 명령 흐름 (아키텍처 3-1 조명 켜기 시퀀스)
 *   1) device-service 에 기기 조회(REST, x-user-id 전달) → 소유권·온라인 확인
 *   2) commands 에 requested 저장 → MQTT command 발행 (commandId 포함)
 *   3) 기기가 같은 commandId 로 state 를 발행하면 completed 로 바꾸고 결과 응답
 *   4) COMMAND_TIMEOUT_MS 안에 응답이 없으면 timeout 저장 후 504
 *
 * 세대(동·호수) 단위
 *  - MQTT 토픽의 homeId 는 device-service 가 알려 준 세대 키(homeKey: 101-1203 / 101-common)
 *  - 엘리베이터는 같은 동 세대들이 함께 쓴다. 여러 세대가 호출하면 시뮬레이터가 순서대로 처리하고,
 *    같은 세대는 진행 중인 호출이 끝나기 전에 다시 호출할 수 없다 (409)
 */
const crypto = require('node:crypto');
const {
  createService, createPool, requireUser, connectMqtt, callService, express, env, envInt,
  AppError, Errors, ok, wrap, topics, ALL_TOPICS, parseTopic, sharedTopic, validateCommand,
} = require('@homeiot/common');

const svc = createService('control-service');
const { logger } = svc;
const pool = createPool(logger);
const DEVICE_SERVICE_URL = env('DEVICE_SERVICE_URL', 'http://localhost:3002');
const COMMAND_TIMEOUT_MS = envInt('COMMAND_TIMEOUT_MS', 5000);
// 이 시간이 지난 requested/arriving 호출은 끝난 것으로 본다 (시뮬레이터 재시작 등으로 응답을 못 받은 호출 때문에 막히지 않게)
const ELEVATOR_CALL_STALE_SEC = envInt('ELEVATOR_CALL_STALE_SEC', 600);

// ---- 업무 지표 (관측 설계) ----
const commandCounter = new svc.promClient.Counter({
  name: 'homeiot_commands_total', help: '기기 제어 명령 수', labelNames: ['type', 'command', 'result'], registers: [svc.registry],
});
const commandLatency = new svc.promClient.Histogram({
  name: 'homeiot_command_roundtrip_seconds', help: '명령 발행 → 기기 응답 시간', labelNames: ['type'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5], registers: [svc.registry],
});

/** commandId → { resolve, timer } : 이 인스턴스가 발행하고 기다리는 명령 */
const pending = new Map();

const mqtt = connectMqtt('control-service', logger, {
  subscriptions: [
    ALL_TOPICS.state, // 명령 결과는 명령을 보낸 인스턴스가 받아야 하므로 공유 구독 아님
    sharedTopic('control', ALL_TOPICS.elevatorStatus),
  ],
  onMessage: async (topic, payload) => {
    const t = parseTopic(topic);
    if (!t || !payload) return;
    if (t.channel === 'state' && payload.commandId && pending.has(payload.commandId)) {
      const p = pending.get(payload.commandId);
      pending.delete(payload.commandId);
      clearTimeout(p.timer);
      p.resolve(payload);
    } else if (t.channel === 'elevator/status' && payload.callId) {
      const allowed = ['requested', 'arriving', 'arrived', 'failed'];
      if (!allowed.includes(payload.status)) return;
      // 공용 엘리베이터는 호출한 세대와 토픽의 세대 키가 다르므로, 호출 ID + 기기 ID 로 찾는다
      const { rowCount } = await pool.query(
        `UPDATE elevator_calls SET status = $1
         WHERE call_id = $2 AND device_id = $3 AND status NOT IN ('arrived','failed')`,
        [payload.status, payload.callId, payload.deviceId ?? null],
      );
      if (rowCount) logger.info('elevator status', { callId: payload.callId, status: payload.status });
    }
  },
});

function waitForResult(commandId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(commandId);
      resolve(null);
    }, COMMAND_TIMEOUT_MS);
    pending.set(commandId, { resolve, timer });
  });
}

const newId = (prefix) => {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${d}-${crypto.randomBytes(4).toString('hex')}`;
};

/** 요청한 사용자의 세대 (같은 DB 의 users · households) */
async function myHousehold(userId) {
  const { rows } = await pool.query(
    `SELECT h.household_id, h.building, h.unit
     FROM users u JOIN households h ON h.household_id = u.household_id WHERE u.user_id = $1`, [userId]);
  if (!rows[0]) throw Errors.forbidden('세대(동·호수) 정보가 없는 사용자입니다.');
  return rows[0];
}

/** 호수 → 층: 1203호 → 12층, 305호 → 3층, 두 자리 이하(예: 12호) → 1층 */
function floorOfUnit(unit) {
  const n = Number.parseInt(unit, 10);
  if (!Number.isInteger(n) || n < 100) return 1;
  return Math.floor(n / 100);
}

const r = express.Router();
r.use(requireUser); // 사용자 식별: Gateway 가 넣어 준 x-user-id

// 기기 제어
r.post('/devices/:deviceId/commands', wrap(async (req, res) => {
  const { command, params = {} } = req.body ?? {};
  const device = await callService(DEVICE_SERVICE_URL, `/api/v1/devices/${encodeURIComponent(req.params.deviceId)}`, { user: req.user });
  if (device.type === 'elevator') throw Errors.unsupportedCommand('엘리베이터는 /elevator/calls 로 호출하세요.');
  const cleanParams = validateCommand(device.type, command, params);
  if (device.status !== 'online') throw Errors.deviceOffline();

  const commandId = newId('cmd');
  await pool.query(
    'INSERT INTO commands (command_id, device_id, user_id, command, params) VALUES ($1, $2, $3, $4, $5)',
    [commandId, device.deviceId, req.user.id, command, cleanParams],
  );

  const started = process.hrtime.bigint();
  const resultPromise = waitForResult(commandId); // 발행 전에 대기 등록 (응답이 아주 빨라도 놓치지 않게)
  await mqtt.publish(topics.command(device.homeKey, device.deviceId), { commandId, command, params: cleanParams, issuedAt: new Date().toISOString() });
  logger.info('command published', { commandId, deviceId: device.deviceId, command });

  const result = await resultPromise;
  if (!result) {
    await pool.query("UPDATE commands SET status = 'timeout', completed_at = now() WHERE command_id = $1", [commandId]);
    commandCounter.inc({ type: device.type, command, result: 'timeout' });
    logger.warn('command timeout', { commandId, deviceId: device.deviceId });
    throw Errors.deviceTimeout();
  }
  commandLatency.observe({ type: device.type }, Number(process.hrtime.bigint() - started) / 1e9);

  if (result.error) {
    await pool.query("UPDATE commands SET status = 'failed', completed_at = now() WHERE command_id = $1", [commandId]);
    commandCounter.inc({ type: device.type, command, result: 'failed' });
    throw Errors.commandFailed(result.error.message);
  }

  await pool.query("UPDATE commands SET status = 'completed', completed_at = now() WHERE command_id = $1", [commandId]);
  commandCounter.inc({ type: device.type, command, result: 'completed' });
  ok(res, {
    commandId,
    deviceId: device.deviceId,
    status: 'completed',
    state: { power: result.power ?? null, ...(result.state ?? {}) },
  });
}));

// 엘리베이터 호출 (동 공용)
//  - deviceId 생략: 우리 동의 공용 엘리베이터 (사용으로 설정한 경우만 목록에 있음)
//  - floor 생략: 우리 세대 층 (호수 1203 → 12층)
r.post('/elevator/calls', wrap(async (req, res) => {
  const { deviceId, direction } = req.body ?? {};
  let { floor } = req.body ?? {};
  const hh = await myHousehold(req.user.id);
  if (floor === undefined || floor === null || floor === '') floor = floorOfUnit(hh.unit);
  if (!Number.isInteger(floor) || floor < -10 || floor > 200 || floor === 0) throw Errors.invalid('floor 는 -10~200 사이 정수(0 제외)여야 합니다.');
  if (direction !== undefined && direction !== null && !['up', 'down'].includes(direction)) throw Errors.invalid('direction 은 up | down 중 하나여야 합니다.');

  let device;
  if (deviceId) {
    // device-service 가 같은 동 + 사용 설정 여부를 확인 (아니면 403)
    device = await callService(DEVICE_SERVICE_URL, `/api/v1/devices/${encodeURIComponent(deviceId)}`, { user: req.user });
    if (device.type !== 'elevator') throw Errors.unsupportedCommand('엘리베이터 기기가 아닙니다.');
  } else {
    const list = await callService(DEVICE_SERVICE_URL, '/api/v1/devices?type=elevator', { user: req.user });
    if (!list.length) throw new AppError(404, 'DEVICE_NOT_FOUND', '공용 엘리베이터를 "사용"으로 설정한 뒤 호출하세요.');
    device = list[0];
  }
  if (device.status !== 'online') throw Errors.deviceOffline();

  // 같은 세대의 진행 중인 호출이 있으면 거절. 다른 세대 호출은 대기열로 들어간다
  const { rows: mine } = await pool.query(
    `SELECT call_id FROM elevator_calls
     WHERE device_id = $1 AND household_id = $2 AND status IN ('requested','arriving')
       AND requested_at > now() - make_interval(secs => $3) LIMIT 1`,
    [device.deviceId, hh.household_id, ELEVATOR_CALL_STALE_SEC]);
  if (mine.length) throw new AppError(409, 'ELEVATOR_ALREADY_CALLED', '우리 세대의 호출이 이미 진행 중입니다.');

  // 앞에 기다리는 다른 세대 호출 수 (화면 안내용)
  const { rows: waiting } = await pool.query(
    `SELECT count(*)::int AS n FROM elevator_calls
     WHERE device_id = $1 AND status IN ('requested','arriving') AND requested_at > now() - make_interval(secs => $2)`,
    [device.deviceId, ELEVATOR_CALL_STALE_SEC]);

  const callId = newId('call');
  const { rows } = await pool.query(
    `INSERT INTO elevator_calls (call_id, device_id, user_id, household_id, floor, direction)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING requested_at`,
    [callId, device.deviceId, req.user.id, hh.household_id, floor, direction ?? null],
  );
  await mqtt.publish(topics.elevatorCall(device.homeKey), {
    callId, deviceId: device.deviceId, floor, direction: direction ?? null,
    householdId: Number(hh.household_id), building: hh.building, unit: hh.unit,
  });
  logger.info('elevator called', { callId, deviceId: device.deviceId, floor, householdId: hh.household_id, ahead: waiting[0].n });
  ok(res, {
    callId, deviceId: device.deviceId, floor, status: 'requested', requestedAt: rows[0].requested_at,
    ahead: waiting[0].n, // 먼저 호출한 다른 세대 수
  }, 202);
}));

r.get('/elevator/calls/:callId', wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT call_id, device_id, user_id, household_id, floor, direction, status, requested_at FROM elevator_calls WHERE call_id = $1',
    [req.params.callId]);
  const c = rows[0];
  if (!c) throw Errors.notFound('호출을 찾을 수 없습니다.');
  const hh = await myHousehold(req.user.id);
  const mine = Number(c.user_id) === req.user.id || (c.household_id != null && String(c.household_id) === String(hh.household_id));
  if (!mine) throw Errors.forbidden();
  ok(res, { callId: c.call_id, deviceId: c.device_id, floor: c.floor, direction: c.direction, status: c.status, requestedAt: c.requested_at });
}));

svc.app.use('/api/v1', r);
svc.start({
  port: envInt('PORT', 3003),
  readiness: async () => {
    await pool.query('SELECT 1');
    if (!mqtt.isConnected()) throw new Error('mqtt not connected');
  },
  onShutdown: async () => { mqtt.client.end(); await pool.end(); },
});
