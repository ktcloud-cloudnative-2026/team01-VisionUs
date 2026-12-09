'use strict';
/**
 * 가전 기기 시뮬레이터 (포트 3005, 화면: /simulator)
 *  - 별도 Node.js 서비스, MQTT 클라이언트로만 동작 (서버 DB 에 접근하지 않음)
 *  - meta(retained) 를 받아 가상 기기 생성 → command 구독 → state 발행
 *  - SIM_INTERVAL_SEC 마다 모든 기기 state 재발행 (heartbeat, 오프라인 판정 기준)
 *  - 엘리베이터: call 수신 → 대기열 → arriving → 층 이동 → arrived → 다음 호출
 *  - 화면: 동 · 세대별 기기 상태, 상태 직접 변경(손으로 조작한 경우 재현), 도착 처리, 연결 끊기, 이벤트 로그(SSE)
 *
 * 세대(동·호수) 단위
 *  - 토픽의 homeId = 세대 키: 세대 기기 <동>-<호수> (101-1203), 동 공용 엘리베이터 <동>-common (101-common)
 *  - meta 에 building · unit · shared 가 들어 있어 화면에서 동 → 세대로 묶어 보여 준다
 *  - 엘리베이터는 동마다 1대. 같은 동 여러 세대의 호출을 받은 순서대로 처리한다 (대기열)
 *    시뮬레이터 화면에서도 층을 골라 호출할 수 있다 (승강장 버튼을 누른 경우 재현, 백엔드 기록 없음)
 *
 * 요청 추적 (request_id)
 *  - 명령 · 호출 메시지의 requestId 로 처리하므로, 응답(state · elevator/status)에도 같은 requestId 가 실려 나간다 (공통 mqtt.js)
 *  - 엘리베이터는 대기열에서 호출마다 자기 requestId 로 이동 · 도착을 보고한다 (앞 호출의 ID 가 섞이지 않게)
 */
const crypto = require('node:crypto');
const path = require('node:path');
const {
  createService, connectMqtt, express, envInt,
  Errors, ok, wrap, topics, ALL_TOPICS, parseTopic, initialState, applyCommand, TYPE_LABELS,
  currentRequestId, withRequestId,
} = require('@homeiot/common');

const svc = createService('simulator');
const { logger, app } = svc;
const INTERVAL_SEC = envInt('SIM_INTERVAL_SEC', 5);
const FLOOR_MOVE_MS = envInt('SIM_FLOOR_MOVE_MS', 1500);
const DOOR_MS = envInt('SIM_DOOR_MS', 3000); // 도착 후 문이 열려 있는 시간 (다음 호출 전 대기)
const BASE = '/simulator';

/** key = `${homeId}/${deviceId}` */
const devices = new Map();
const eventLog = [];
const sseClients = new Set();

function broadcast(kind, data) {
  const line = `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(line);
}

function log(direction, topic, payload) {
  const e = { at: new Date().toISOString(), direction, topic, payload };
  eventLog.unshift(e);
  if (eventLog.length > 200) eventLog.pop();
  broadcast('log', e);
}

/** 세대 키(101-1203 / 101-common) → { building, unit, shared } (meta 에 값이 없을 때 대비) */
function splitHomeKey(homeId) {
  const [building, rest] = String(homeId).split('-');
  const shared = rest === 'common';
  return { building: building || '?', unit: shared ? null : (rest ?? null), shared };
}

// 화면에 보낼 호출 정보 (타이머 객체는 JSON 으로 바꿀 수 없으므로 필요한 값만)
const callView = (c) => ({ callId: c.callId, floor: c.floor, unit: c.unit ?? null, source: c.source });

const view = (d) => ({
  key: `${d.homeId}/${d.deviceId}`, homeId: d.homeId, deviceId: d.deviceId, type: d.type, typeLabel: TYPE_LABELS[d.type],
  building: d.building, unit: d.unit, shared: d.shared,
  name: d.name, location: d.location, power: d.power, state: d.state, connected: d.connected,
  lastCommandAt: d.lastCommandAt,
  call: d.call ? callView(d.call) : null,
  queue: (d.queue ?? []).map(callView),
});

async function publish(topic, payload, opts) {
  await mqtt.publish(topic, payload, opts);
  log('out', topic, payload);
}

async function publishState(d, extra = {}) {
  if (!d.connected) return;
  await publish(topics.state(d.homeId, d.deviceId), {
    ...extra, power: d.power, state: d.state, reportedAt: new Date().toISOString(),
  });
  broadcast('device', view(d));
}

// ---------------- MQTT 메시지 처리 ----------------
// 세대 키 형식: 101-1203 / 101-common. 예전 형식(home/<사용자ID>/...) retained 메시지는 무시
const HOME_KEY_RE = /^[1-9][0-9]{0,3}-([1-9][0-9]{0,4}|common)$/;

async function onMeta(t, payload) {
  if (!HOME_KEY_RE.test(t.homeId)) return;
  const key = `${t.homeId}/${t.deviceId}`;
  if (!payload) { // retained 삭제 = 기기 삭제
    const old = devices.get(key);
    if (old?.type === 'elevator') clearElevator(old);
    if (devices.delete(key)) broadcast('removed', { key });
    return;
  }
  let d = devices.get(key);
  if (!d) {
    const init = initialState(payload.type);
    d = { homeId: t.homeId, deviceId: t.deviceId, type: payload.type, power: init.power, state: init.state, connected: true, lastCommandAt: null };
    if (payload.type === 'elevator') { d.queue = []; d.call = null; d.state = { ...d.state, queue: [] }; }
    devices.set(key, d);
    logger.info('virtual device created', { key, type: payload.type });
  }
  const fromKey = splitHomeKey(t.homeId);
  d.building = payload.building ?? fromKey.building;
  d.unit = payload.unit ?? fromKey.unit;
  d.shared = payload.shared ?? fromKey.shared;
  d.name = payload.name;
  d.location = payload.location;
  await publish(topics.status(d.homeId, d.deviceId), { status: 'online' });
  await publishState(d);
}

async function onCommand(t, msg) {
  const d = devices.get(`${t.homeId}/${t.deviceId}`);
  if (!d || !d.connected || !msg) return; // 연결 끊긴 기기는 응답하지 않음 → 504 재현
  d.lastCommandAt = new Date().toISOString();
  try {
    const next = applyCommand(d.type, { power: d.power, state: d.state }, msg.command, msg.params ?? {});
    d.power = next.power;
    d.state = next.state;
    await publishState(d, { commandId: msg.commandId });
  } catch (e) {
    await publish(topics.state(d.homeId, d.deviceId), { commandId: msg.commandId, error: { code: e.code ?? 'COMMAND_FAILED', message: e.message } });
  }
}

// ---------------- 공용 엘리베이터 (대기열) ----------------
// 사용자 앱에서 온 호출만 백엔드에 진행 상태를 보고한다 (시뮬레이터 화면 호출은 백엔드에 기록이 없음)
async function elevatorStatus(d, call, status, extra = {}) {
  if (call.source !== 'app') return;
  await publish(topics.elevatorStatus(d.homeId), { callId: call.callId, deviceId: d.deviceId, status, currentFloor: d.state.currentFloor, ...extra });
}

/** 대기열을 state 에도 담아 보고 → 사용자 화면에서 "대기 n건" 을 볼 수 있다 */
function syncQueueState(d) {
  d.state = { ...d.state, queue: d.queue.map((c) => ({ floor: c.floor, unit: c.unit ?? null })) };
}

/** 대기열의 다음 호출을 시작. 없으면 대기 상태 */
async function startNext(d) {
  if (d.call) return;
  const c = d.queue.shift();
  if (!c) {
    return withRequestId(null, async () => { // 호출과 상관없는 "대기로 돌아감"
      d.state = { ...d.state, callStatus: 'idle', targetFloor: null };
      syncQueueState(d);
      await publishState(d);
    });
  }
  d.call = c;
  // 이 호출의 이동 · 도착 보고(타이머 포함)는 모두 이 호출의 requestId 로
  return withRequestId(c.requestId, () => moveTo(d, c));
}

async function moveTo(d, c) {
  d.state = { ...d.state, callStatus: 'arriving', targetFloor: c.floor };
  syncQueueState(d);
  await elevatorStatus(d, c, 'arriving');
  await publishState(d);
  c.timer = setInterval(() => {
    if (d.call !== c) { clearInterval(c.timer); return; }
    const cur = d.state.currentFloor;
    if (cur === c.floor) { arrive(d).catch(() => {}); return; }
    let next = cur + (c.floor > cur ? 1 : -1);
    if (next === 0) next += c.floor > cur ? 1 : -1; // 0층은 없음
    d.state = { ...d.state, currentFloor: next };
    publishState(d).catch(() => {});
  }, FLOOR_MOVE_MS);
}

async function arrive(d) {
  const c = d.call;
  if (!c) return;
  clearInterval(c.timer);
  d.state = { ...d.state, currentFloor: c.floor, callStatus: 'arrived', targetFloor: null };
  d.call = null;
  syncQueueState(d);
  await elevatorStatus(d, c, 'arrived');
  await publishState(d);
  // 문이 열려 있는 동안 기다렸다가 다음 호출 (없으면 대기)
  clearTimeout(d.doorTimer);
  d.doorOpen = true;
  d.doorTimer = setTimeout(() => withRequestId(null, () => { d.doorOpen = false; startNext(d).catch(() => {}); }), DOOR_MS);
}

/** 호출을 대기열에 넣는다. 엘리베이터가 쉬고 있으면 바로 출발 */
async function enqueue(d, c) {
  d.queue.push(c);
  syncQueueState(d);
  const resting = !d.call && !d.doorOpen; // 도착 직후(문 열림)면 doorTimer 가 다음을 시작
  if (resting) await startNext(d);
  else await publishState(d); // 대기열만 바뀜
}

async function onElevatorCall(t, msg) {
  const d = devices.get(`${t.homeId}/${msg?.deviceId}`);
  if (!d || d.type !== 'elevator' || !d.connected) return;
  d.lastCommandAt = new Date().toISOString();
  if (!Number.isInteger(msg.floor) || msg.floor === 0) {
    await publish(topics.elevatorStatus(d.homeId), { callId: msg.callId, deviceId: d.deviceId, status: 'failed', reason: 'bad-floor' });
    return;
  }
  await enqueue(d, { callId: msg.callId, floor: msg.floor, unit: msg.unit ?? null, source: 'app', requestId: currentRequestId() });
}

function clearElevator(d) {
  if (d.call) clearInterval(d.call.timer);
  clearTimeout(d.doorTimer);
}

const mqtt = connectMqtt('simulator', logger, {
  subscriptions: [ALL_TOPICS.meta, ALL_TOPICS.command, ALL_TOPICS.elevatorCall],
  onMessage: async (topic, payload) => {
    const t = parseTopic(topic);
    if (!t) return;
    if (t.channel !== 'meta') log('in', topic, payload);
    if (t.channel === 'meta') await onMeta(t, payload);
    else if (t.channel === 'command') await onCommand(t, payload);
    else if (t.channel === 'elevator/call') await onElevatorCall(t, payload);
  },
});
mqtt.client.on('connect', () => broadcast('mqtt', { connected: true }));
mqtt.client.on('close', () => broadcast('mqtt', { connected: false }));

// heartbeat
setInterval(() => {
  for (const d of devices.values()) publishState(d).catch(() => {});
}, INTERVAL_SEC * 1000);

// ---------------- 화면 + 화면용 API ----------------
const r = express.Router();
r.use(express.static(path.join(__dirname, '..', 'public')));

r.get('/api/devices', (req, res) => ok(res, { mqttConnected: mqtt.isConnected(), devices: [...devices.values()].map(view), log: eventLog.slice(0, 100) }));

const find = (req) => {
  const d = devices.get(`${req.params.homeId}/${req.params.deviceId}`);
  if (!d) throw Errors.deviceNotFound();
  return d;
};

// 상태 직접 변경 (사용자가 기기를 손으로 조작한 경우)
r.post('/api/devices/:homeId/:deviceId/state', wrap(async (req, res) => {
  const d = find(req);
  const { power, state } = req.body ?? {};
  if (power !== undefined && d.power !== null) {
    if (!['on', 'off'].includes(power)) throw Errors.invalid('power 는 on | off');
    d.power = power;
  }
  if (state && typeof state === 'object') d.state = { ...d.state, ...state };
  await publishState(d);
  ok(res, view(d));
}));

// 엘리베이터 도착 처리
r.post('/api/devices/:homeId/:deviceId/arrive', wrap(async (req, res) => {
  const d = find(req);
  if (!d.call) throw Errors.invalid('진행 중인 호출이 없습니다.');
  await arrive(d);
  ok(res, view(d));
}));

// 엘리베이터 호출 (시뮬레이터 화면 = 승강장에서 버튼을 누른 경우). 백엔드 호출 기록은 남지 않음
r.post('/api/devices/:homeId/:deviceId/call', wrap(async (req, res) => {
  const d = find(req);
  if (d.type !== 'elevator') throw Errors.invalid('엘리베이터가 아닙니다.');
  if (!d.connected) throw Errors.deviceOffline();
  const floor = Number(req.body?.floor);
  if (!Number.isInteger(floor) || floor === 0 || floor < -10 || floor > 200) throw Errors.invalid('층은 -10~200 사이 정수(0 제외)');
  d.lastCommandAt = new Date().toISOString();
  await enqueue(d, { callId: `sim-${crypto.randomBytes(3).toString('hex')}`, floor, unit: null, source: 'sim', requestId: currentRequestId() });
  ok(res, view(d));
}));

// 연결 끊기/다시 연결 (오프라인·타임아웃 테스트)
r.post('/api/devices/:homeId/:deviceId/connection', wrap(async (req, res) => {
  const d = find(req);
  d.connected = Boolean(req.body?.connected);
  await publish(topics.status(d.homeId, d.deviceId), { status: d.connected ? 'online' : 'offline' });
  if (d.connected) await publishState(d);
  broadcast('device', view(d));
  ok(res, view(d));
}));

r.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(`event: mqtt\ndata: ${JSON.stringify({ connected: mqtt.isConnected() })}\n\n`);
  sseClients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
});

app.use(BASE, r);
app.get('/', (req, res) => res.redirect(BASE + '/'));

svc.start({
  port: envInt('PORT', 3005),
  readiness: async () => { if (!mqtt.isConnected()) throw new Error('mqtt not connected'); },
  onShutdown: async () => mqtt.client.end(),
});
