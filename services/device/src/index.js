'use strict';
/**
 * device-service : 기기 등록 · 조회 · 삭제 (포트 3002)
 *   GET    /api/v1/devices                    US-04 (type, status 필터, 현재 상태 포함) — 우리 세대 기기 + (사용 중이면) 동 공용 엘리베이터
 *   POST   /api/v1/devices                    US-03 기기 등록 (세대 기기만. 엘리베이터는 아래 사용 설정으로)
 *   GET    /api/v1/devices/elevator/usage     공용 엘리베이터 사용 여부 조회
 *   PUT    /api/v1/devices/elevator/usage     공용 엘리베이터 사용 / 미사용 설정 { enabled: true|false }
 *   GET    /api/v1/devices/:deviceId          US-05
 *   GET    /api/v1/devices/:deviceId/state    US-05
 *   DELETE /api/v1/devices/:deviceId          US-06 (공용 엘리베이터는 삭제 불가)
 *
 * 세대(동·호수) 단위
 *  - 기기는 사용자가 아니라 세대(households)에 속한다. 같은 세대 사용자는 같은 기기를 보고 제어한다
 *  - 엘리베이터는 동마다 1대인 공용 기기 (household_id NULL). 세대가 "사용"으로 설정하면 목록에 보이고 호출할 수 있다
 *    처음 "사용"으로 설정한 세대가 있을 때 elevator-<동> 기기를 만든다
 *  - MQTT 세대 키(homeKey): 세대 기기 <동>-<호수>, 공용 엘리베이터 <동>-common → home/{homeKey}/devices/...
 *
 * 기기 등록/삭제 시 MQTT meta 토픽(retained)을 발행해서 시뮬레이터가 가상 기기를 만들고 지우게 한다.
 * 상태(device_states)와 연결 상태(devices.status)는 telemetry-service 가 MQTT 를 받아 갱신한다.
 */
const {
  createService, createPool, requireUser, connectMqtt, express, envInt,
  Errors, ok, wrap, tx, topics, DEVICE_TYPES, initialState,
} = require('@homeiot/common');

const svc = createService('device-service');
const { logger } = svc;
const pool = createPool(logger);
const mqtt = connectMqtt('device-service', logger);

const DEVICE_ID_RE = /^[a-z0-9][a-z0-9-]{2,49}$/;
const REGISTER_TYPES = DEVICE_TYPES.filter((t) => t !== 'elevator');

const SELECT_DEVICE = `
  SELECT d.device_id, d.household_id, d.building, h.unit, d.user_id, d.name, d.type, d.location, d.status,
         d.last_seen_at, d.created_at,
         d.building || '-' || COALESCE(h.unit, 'common') AS home_key,
         s.power, s.state, s.updated_at AS state_updated_at
  FROM devices d
  LEFT JOIN households h ON h.household_id = d.household_id
  LEFT JOIN device_states s ON s.device_id = d.device_id`;

const toDevice = (row) => ({
  deviceId: row.device_id,
  householdId: row.household_id == null ? null : Number(row.household_id),
  building: row.building,
  unit: row.unit ?? null,
  shared: row.household_id == null, // 동 공용 (엘리베이터)
  homeKey: row.home_key,            // MQTT 토픽에 쓰는 세대 키
  userId: row.user_id == null ? null : Number(row.user_id), // 등록한 사용자
  name: row.name,
  type: row.type,
  location: row.location,
  status: row.status,
  lastSeenAt: row.last_seen_at,
  createdAt: row.created_at,
  power: row.power,
  state: row.state ?? {},
  updatedAt: row.state_updated_at,
});

const publishMeta = (row) =>
  mqtt.publish(topics.meta(row.home_key, row.device_id), {
    deviceId: row.device_id, type: row.type, name: row.name, location: row.location,
    building: row.building, unit: row.unit ?? null, shared: row.household_id == null,
  }, { retain: true });

/** 요청한 사용자의 세대 (동·호수 · 엘리베이터 사용 여부) */
async function myHousehold(db, userId) {
  const { rows } = await db.query(
    `SELECT h.household_id, h.building, h.unit, h.elevator_enabled
     FROM users u JOIN households h ON h.household_id = u.household_id WHERE u.user_id = $1`, [userId]);
  if (!rows[0]) throw Errors.forbidden('세대(동·호수) 정보가 없는 사용자입니다.');
  return rows[0];
}

/**
 * 볼 수 있는 기기만 조회. 없으면 404, 권한이 없으면 403
 *  - 세대 기기: 우리 세대 기기
 *  - 공용 엘리베이터: 같은 동 + 우리 세대가 "사용" 으로 설정
 */
async function loadAccessible(deviceId, userId) {
  const { rows } = await pool.query(`${SELECT_DEVICE} WHERE d.device_id = $1`, [deviceId]);
  const row = rows[0];
  if (!row) throw Errors.deviceNotFound();
  const hh = await myHousehold(pool, userId);
  if (row.household_id == null) {
    if (row.building !== hh.building) throw Errors.forbidden();
    if (!hh.elevator_enabled) throw Errors.forbidden('공용 엘리베이터를 "사용"으로 설정하면 이용할 수 있습니다.');
  } else if (String(row.household_id) !== String(hh.household_id)) {
    throw Errors.forbidden();
  }
  return row;
}

const r = express.Router();
r.use(requireUser); // 사용자 식별: Gateway 가 넣어 준 x-user-id

r.get('/devices', wrap(async (req, res) => {
  const { type, status } = req.query;
  if (type && !DEVICE_TYPES.includes(type)) throw Errors.invalid(`type 은 ${DEVICE_TYPES.join(' | ')} 중 하나여야 합니다.`);
  if (status && !['online', 'offline'].includes(status)) throw Errors.invalid('status 는 online | offline 중 하나여야 합니다.');
  const hh = await myHousehold(pool, req.user.id);
  const { rows } = await pool.query(
    `${SELECT_DEVICE}
     WHERE (d.household_id = $1 OR (d.household_id IS NULL AND d.building = $2 AND $3::boolean))
       AND ($4::text IS NULL OR d.type = $4) AND ($5::text IS NULL OR d.status = $5)
     ORDER BY (d.household_id IS NULL), d.created_at`,
    [hh.household_id, hh.building, hh.elevator_enabled, type ?? null, status ?? null],
  );
  ok(res, rows.map(toDevice));
}));

/**
 * 기기 ID 자동 생성: <종류>-<동>-<호수>-<순번 2자리>  예) light-101-1203-01, aircon-101-1203-01
 * 세대·종류별로 지금 있는 가장 큰 순번 + 1 (삭제된 번호는 다시 쓰지 않도록 최댓값 기준)
 */
async function nextDeviceId(db, type, hh) {
  const prefix = `${type}-${hh.building}-${hh.unit}-`;
  const { rows } = await db.query('SELECT device_id FROM devices WHERE device_id LIKE $1', [`${prefix}%`]);
  const max = rows.reduce((m, x) => {
    const n = Number.parseInt(x.device_id.slice(prefix.length), 10);
    return Number.isInteger(n) && n > m ? n : m;
  }, 0);
  return `${prefix}${String(max + 1).padStart(2, '0')}`;
}

/**
 * 기기 등록 (US-03) — 요청한 사용자의 세대에 등록
 *  - deviceId 를 보내지 않으면 서버가 자동 생성 (화면은 항상 자동 생성)
 *  - deviceId 를 보내면 그 값을 사용 (API 직접 호출·테스트용, 중복이면 409)
 *  - 엘리베이터는 등록하지 않는다 (동 공용 → /devices/elevator/usage 로 사용 설정)
 */
r.post('/devices', wrap(async (req, res) => {
  const { deviceId: requestedId, name, type, location } = req.body ?? {};
  const details = [];
  const auto = requestedId === undefined || requestedId === null || requestedId === '';
  if (!auto && (typeof requestedId !== 'string' || !DEVICE_ID_RE.test(requestedId))) details.push({ field: 'deviceId', message: '기기 ID는 소문자·숫자·하이픈 3~50자 (예: light-living-01)' });
  if (typeof name !== 'string' || !name.trim() || name.length > 100) details.push({ field: 'name', message: '기기 이름을 입력하세요 (100자 이하).' });
  if (type === 'elevator') details.push({ field: 'type', message: '엘리베이터는 동 공용입니다. 기기 현황 화면의 "공용 엘리베이터"에서 사용으로 설정하세요.' });
  else if (!REGISTER_TYPES.includes(type)) details.push({ field: 'type', message: `기기 종류는 ${REGISTER_TYPES.join(', ')} 중 하나` });
  if (location !== undefined && location !== null && (typeof location !== 'string' || location.length > 50)) details.push({ field: 'location', message: '설치 위치는 50자 이하' });
  if (details.length) throw Errors.invalid('입력값을 확인하세요.', details);

  const hh = await myHousehold(pool, req.user.id);
  const init = initialState(type);
  let row;
  // 자동 생성은 동시에 등록하면 같은 번호가 나올 수 있어 중복이면 다시 시도
  for (let attempt = 1; !row; attempt++) {
    try {
      row = await tx(pool, async (db) => {
        const deviceId = auto ? await nextDeviceId(db, type, hh) : requestedId;
        await db.query(
          `INSERT INTO devices (device_id, household_id, building, user_id, name, type, location)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [deviceId, hh.household_id, hh.building, req.user.id, name.trim(), type, location?.trim() || null],
        );
        await db.query('INSERT INTO device_states (device_id, power, state) VALUES ($1, $2, $3)',
          [deviceId, init.power, init.state]);
        const { rows } = await db.query(`${SELECT_DEVICE} WHERE d.device_id = $1`, [deviceId]);
        return rows[0];
      });
    } catch (e) {
      if (e.code !== '23505') throw e;
      if (!auto || attempt >= 5) throw Errors.deviceDuplicated();
    }
  }
  await publishMeta(row).catch((err) => logger.warn('meta publish failed', { err: err.message, deviceId: row.device_id }));
  logger.info('device registered', { deviceId: row.device_id, type, householdId: hh.household_id, autoId: auto });
  ok(res, toDevice(row), 201);
}));

// ---------------- 공용 엘리베이터 사용 설정 ----------------
// (/devices/:deviceId 보다 먼저 둬야 'elevator' 가 기기 ID 로 잡히지 않는다)
const elevatorIdOf = (building) => `elevator-${building}`;

async function elevatorUsage(hh) {
  const { rows } = await pool.query(`${SELECT_DEVICE} WHERE d.household_id IS NULL AND d.building = $1 AND d.type = 'elevator'`, [hh.building]);
  const { rows: cnt } = await pool.query(
    'SELECT count(*)::int AS n FROM households WHERE building = $1 AND elevator_enabled', [hh.building]);
  return {
    building: hh.building,
    unit: hh.unit,
    enabled: hh.elevator_enabled,
    usingHouseholds: cnt[0].n, // 이 동에서 사용 중인 세대 수
    device: rows[0] ? toDevice(rows[0]) : null,
  };
}

r.get('/devices/elevator/usage', wrap(async (req, res) => {
  ok(res, await elevatorUsage(await myHousehold(pool, req.user.id)));
}));

r.put('/devices/elevator/usage', wrap(async (req, res) => {
  const { enabled } = req.body ?? {};
  if (typeof enabled !== 'boolean') throw Errors.invalid('enabled 는 true | false 여야 합니다.');
  const hh = await myHousehold(pool, req.user.id);

  const created = await tx(pool, async (db) => {
    await db.query('UPDATE households SET elevator_enabled = $1 WHERE household_id = $2', [enabled, hh.household_id]);
    if (!enabled) return null;
    // 이 동의 공용 엘리베이터가 아직 없으면 만든다 (동마다 1대: 다른 세대가 동시에 만들면 DO NOTHING)
    const init = initialState('elevator');
    const deviceId = elevatorIdOf(hh.building);
    const { rowCount } = await db.query(
      `INSERT INTO devices (device_id, household_id, building, user_id, name, type, location)
       VALUES ($1, NULL, $2, $3, $4, 'elevator', '공용') ON CONFLICT DO NOTHING`,
      [deviceId, hh.building, req.user.id, `${hh.building}동 엘리베이터`]);
    if (rowCount === 0) return null;
    await db.query('INSERT INTO device_states (device_id, power, state) VALUES ($1, $2, $3) ON CONFLICT (device_id) DO NOTHING',
      [deviceId, init.power, init.state]);
    return deviceId;
  });

  const usage = await elevatorUsage({ ...hh, elevator_enabled: enabled });
  if (created) {
    const { rows } = await pool.query(`${SELECT_DEVICE} WHERE d.device_id = $1`, [created]);
    await publishMeta(rows[0]).catch((err) => logger.warn('meta publish failed', { err: err.message, deviceId: created }));
    logger.info('shared elevator created', { deviceId: created, building: hh.building });
  }
  logger.info('elevator usage changed', { householdId: hh.household_id, building: hh.building, enabled });
  ok(res, usage);
}));

// ---------------- 기기 하나 ----------------
r.get('/devices/:deviceId', wrap(async (req, res) => {
  ok(res, toDevice(await loadAccessible(req.params.deviceId, req.user.id)));
}));

r.get('/devices/:deviceId/state', wrap(async (req, res) => {
  const d = await loadAccessible(req.params.deviceId, req.user.id);
  ok(res, { deviceId: d.device_id, type: d.type, status: d.status, power: d.power, state: d.state ?? {}, updatedAt: d.state_updated_at });
}));

r.delete('/devices/:deviceId', wrap(async (req, res) => {
  const d = await loadAccessible(req.params.deviceId, req.user.id);
  if (d.household_id == null) throw Errors.invalid('공용 엘리베이터는 삭제할 수 없습니다. "미사용"으로 설정하세요.');
  await pool.query('DELETE FROM devices WHERE device_id = $1', [d.device_id]);
  // retained 메시지 지우기 = 빈 페이로드를 retain 으로 발행
  await mqtt.publish(topics.meta(d.home_key, d.device_id), null, { retain: true })
    .catch((err) => logger.warn('meta clear failed', { err: err.message }));
  logger.info('device deleted', { deviceId: d.device_id, userId: req.user.id });
  ok(res, { deviceId: d.device_id, deleted: true });
}));

svc.app.use('/api/v1', r);

// 브로커가 초기화돼도 시뮬레이터가 기기를 알 수 있도록, 연결될 때마다 등록 기기 meta 를 다시 발행
mqtt.client.on('connect', async () => {
  try {
    const { rows } = await pool.query(SELECT_DEVICE);
    await Promise.all(rows.map(publishMeta));
    logger.info('device meta republished', { count: rows.length });
  } catch (err) {
    logger.warn('meta republish failed', { err: err.message });
  }
});

svc.start({
  port: envInt('PORT', 3002),
  readiness: async () => {
    await pool.query('SELECT 1');
    if (!mqtt.isConnected()) throw new Error('mqtt not connected');
  },
  onShutdown: async () => { mqtt.client.end(); await pool.end(); },
});
