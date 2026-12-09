# 에러 로그로 원인 찾은 사례

[← README](../README.md) · [관측 설계](observability.md) · [모니터링 가이드](monitoring-guide.md) · [런북](runbook.md)

> KT Cloud 프로젝트 가이드 P2 기본 3 「로그 파이프라인」 결과물: **에러 로그로 원인 찾은 사례 1건**

## 로그 파이프라인 구성

```
서비스 파드 (JSON 한 줄 로그, stdout)
   └─ Alloy (파드 1개, 쿠버네티스 API로 모든 파드 로그를 읽음, 라벨: namespace · app · pod · container)
        └─ Loki (저장, ns monitoring)
             └─ Grafana Explore (LogQL로 검색)
```

- Node.js 서비스 5개(auth · device · control · telemetry · simulator)는 공통 로거로 요청마다 `http request` 로그를 남깁니다: `service`, `request_id`, `method`, `path`, `status`, `durationMs`, `userId`
- 그래서 `| json` 한 번으로 필드를 꺼내 `status >= 400` 처럼 조건 검색이 됩니다

## 사례 1. "기기 제어가 안 돼요" — Loki로 서비스 간 원인 추적 (2026-11-26, dev 재현)

### 증상

등록되지 않은 기기 ID로 제어 요청을 보내 실패하는 상황을 dev에서 재현함 (앱에서 이미 지운 기기를 누르거나, 화면이 잘못된 ID를 보내는 경우와 같음).

```
POST /api/v1/devices/no-such-device/commands   (10:44:57, 요청 직전 PC 시각)
→ {"success":false,"error":{"code":"DEVICE_NOT_FOUND","message":"기기를 찾을 수 없습니다."}}
```

![증상: 제어 요청이 DEVICE_NOT_FOUND로 실패](images/log-case-01-symptom.png)

제어는 control 서비스가 받지만, 기기 정보는 device 서비스가 갖고 있어서 **어느 서비스에서 실패했는지** 응답만으로는 알 수 없음.

### 로그 검색 (Grafana → Explore → Loki)

control과 device 로그를 한 번에, 에러(400 이상)만 검색:

```logql
{namespace="home-iot", app=~"control|device"} | json | status >= 400
```

![Loki: 같은 시각 control·device 둘 다 404](images/log-case-02-loki.png)

| 시각 | 서비스 | 요청 | status | 걸린 시간 |
|---|---|---|---|---|
| 10:44:59.165 | device-service | `GET /api/v1/devices/no-such-device` | 404 | 3ms |
| 10:44:59.170 | control-service | `POST /api/v1/devices/no-such-device/commands` | 404 | 11ms |

### 원인

1. control이 명령을 보내기 전에 device 서비스에 **기기 조회**를 먼저 함
2. device가 `no-such-device` 를 찾지 못해 **404** (5ms 먼저 찍힘)
3. control은 device가 준 에러(404, `DEVICE_NOT_FOUND`)를 그대로 사용자에게 전달 (`common/src/http-client.js`)
4. 같은 `userId`(3)와 같은 기기 ID가 두 로그에 찍혀 있어 **같은 요청의 흐름**임을 확인

→ 결론: control·MQTT·시뮬레이터 문제가 아니라 **등록되지 않은 기기 ID로 요청**한 것. 서버 장애 아님(응답 시간도 정상), 사용자 입력 문제.

### 대응

- 사용자: 기기 목록(`GET /api/v1/devices`)에서 올바른 ID 확인 후 다시 요청
- 운영: 404가 갑자기 많아지면 웹 화면이 잘못된 ID를 보내는지(배포 직후라면 web 버전) 확인

### 이번에 알게 된 개선점

| 문제 | 개선 |
|---|---|
| 로그에 `status`(404)만 있고 에러 코드(`DEVICE_NOT_FOUND`)는 없음 | 에러 응답 시 `code` 도 로그에 남기기 |
| 두 로그를 시각 · userId · 경로로 짝지음 (요청이 많으면 헷갈림) | **적용함 (2026-12)**: `x-request-id` 를 받아(없으면 생성) 서비스 호출 · MQTT 메시지로 전달하고 모든 로그에 `request_id` 로 남김 → 아래 "개선 후 같은 사례 찾기" |

### 개선 후 같은 사례 찾기 (request_id)

응답 헤더 `x-request-id` 값(브라우저 개발자 도구 → Network → 응답 헤더) 하나로 control · device · telemetry · simulator 로그를 한 번에 봅니다.

```logql
{namespace="home-iot"} | json | request_id="<응답 헤더의 x-request-id>"
```

- 서비스 사이(control → device)는 `x-request-id` 헤더, MQTT(명령 · 상태 · 엘리베이터 호출)는 메시지의 `requestId` 필드로 같은 ID가 이어집니다
- DB 에서도 `device_events.payload->>'requestId'` 로 그 요청이 만든 상태 변경 · 명령 기록을 찾을 수 있습니다

## 사례 2. CI에서 sample 빌드 실패 — Jenkins 로그로 원인 찾기 (2026-11-19)

로그 파이프라인(Loki) 밖의 사례지만, 실제로 겪은 장애라 같이 남깁니다.

| 단계 | 내용 |
|---|---|
| 증상 | 디스코드 #배포-알림에 sample 빌드 ❌ (빌드 #23) |
| 로그 | Jenkins 콘솔: Trivy 이미지 검사 단계에서 `SIGBUS` 로 비정상 종료 (exit 2) |
| 원인 | 여러 서비스 빌드가 **동시에** 같은 Trivy 캐시(`/var/lib/jenkins/.trivy`)의 취약점 DB를 갱신하다 파일이 깨짐 |
| 임시 조치 | sample 재빌드 → 성공 |
| 해결 | Jenkinsfile에서 빌드(Job)마다 캐시 폴더 분리: `--cache-dir "$JENKINS_HOME/.trivy-$JOB_NAME"` |
| 결과 | 지금 모든 서비스 Jenkinsfile이 Job별 캐시 폴더를 씀 |
