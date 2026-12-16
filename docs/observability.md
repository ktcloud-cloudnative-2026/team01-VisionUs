# 관측 설계

[← README](../README.md)

> Home IoT 시스템(MSA) 관측 설계 초안입니다.
> 서비스: Gateway(Envoy Gateway) · Auth Service · Device Service · MQTT Broker · 기기 시뮬레이터.

## 1. 공통 지표 (모든 서비스) — 골든 시그널: 지연 · 트래픽 · 에러 · 포화

| 지표 | 이름(Prometheus) | 대시보드 |
|------|------------------|----------|
| 요청 수 | `http_requests_total{service,method,route,status}` | Grafana · 서비스 공통 |
| 에러율 | `http_requests_total{status=~"5.."}` ÷ 전체 요청 수 | Grafana · 서비스 공통 |
| 응답 시간(p95) | `histogram_quantile(0.95, http_request_duration_seconds_bucket)` | Grafana · 서비스 공통 |
| CPU · 메모리 · 재시작 수 | `container_cpu_usage_seconds_total` · `container_memory_working_set_bytes` · `kube_pod_container_status_restarts_total` | Grafana · 클러스터/Pod |

- Auth · Device Service(Node.js/Express)는 `prom-client`로 `/metrics`를 노출합니다.
- Gateway(Envoy Gateway)는 Envoy 기본 지표(`envoy_cluster_upstream_rq_*`, `envoy_cluster_upstream_rq_time`)로 같은 항목을 대신합니다.

## 2. 업무 지표 (서비스별) — [성공 기준](./plan.md#5-성공-기준-숫자로)에서

> 성공 기준 문서가 확정되면 목표 숫자를 맞춰 조정합니다.

| 서비스 | 지표 | 왜 |
|--------|------|----|
| Auth Service | `homeiot_auth_logins_total{result=success\|fail\|locked}`, `homeiot_auth_refresh_total{result=ok\|invalid\|expired\|race\|reused}` | 로그인 실패 급증(오류·무차별 대입), Refresh 토큰 이상(재사용) 확인 |
| Gateway | `gateway_jwt_rejected_total{reason}` | 토큰 만료·위조로 거부되는 요청 파악 |
| Device Service | `device_control_total{device,result}` | 기기별(조명·에어컨·난방기기·공기청정기·커튼·엘리베이터 호출) 제어 성공/실패 |
| Device Service | `device_control_latency_seconds` (명령 발행 → 상태 수신) | 사용자가 체감하는 제어 반응 시간 |
| Device Service | `mqtt_publish_failed_total` | 명령이 브로커에 전달되지 않는 경우 감지 |
| MQTT Broker | 연결 클라이언트 수 · 메시지 수신/발행 수 | 브로커 단절·메시지 정체 확인 |
| 기기 시뮬레이터 | `simulator_state_published_total{device}` | 시뮬레이터가 상태를 정상 발행하는지 확인 |

## 3. 로그 형식 (모든 서비스 같게)

```
{"time":"2026-11-05T09:00:00+09:00","level":"info","service":"device-service","request_id":"<id>","message":"light control requested"}
```

- 필수 필드: `time` · `level` · `service` · `request_id` · `message`
- 한 줄에 JSON 하나로 stdout에 출력합니다. 비밀번호·JWT 원문은 기록하지 않습니다.
- 기기 제어 로그에는 `device`, `command`를 추가로 넣어 MQTT 명령/상태와 같은 `request_id`로 추적합니다.

## 4. 알림 기준

| 조건 | 받는 사람 | 대응 문서(런북) |
|------|-----------|-----------------|
| Pod가 5분 넘게 Ready 아님 | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotPodNotReady |
| 에러율 5%가 5분 넘음 | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotHighErrorRate |
| p95 응답 시간 1초가 5분 넘음 | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotSlowResponse |
| Pod 재시작 5분 내 3회 이상 | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotPodRestart |
| 기기 제어 실패율 10%가 5분 넘음 | Device Service 담당 | [runbook.md](runbook.md) · HomeIotControlFailure |
| MQTT Broker 연결 클라이언트 0 (2분 이상) — exporter 자신이 1로 잡혀서 Grafana 기준은 `broker_clients_connected < 2` | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotMqttDisconnected |
| Deployment에 준비된 파드가 10분 넘게 부족 (파드가 아예 만들어지지 않는 경우 포함, 예: Kyverno 거부) | 관측 영역 담당 | [incident-web-nginx-boot.md](incident-web-nginx-boot.md) · HomeIotPodNotCreated |
| (주의) Pod 재시작 5분 내 1회 이상 (짧은 장애. 3회 이상은 HomeIotPodRestart) | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotPodRestartOnce |
| (주의) 입구(게이트웨이) 5xx가 최근 2분 동안 1% 넘음 (파드가 죽은 동안의 503은 서비스 지표에 안 잡혀서 입구 기준) | 관측 영역 담당 | [runbook.md](runbook.md) · HomeIotGatewayErrorSpike |
| (보안) 로그인 실패·잠김 5분 20회 이상 — 무차별 대입 의심 (잠금 중 거절된 시도도 셈). dev · prod | Auth Service 담당 (알림은 dev `#모니터링-알림` · prod `#모니터링-알림-prod`) | [runbook.md](runbook.md) · HomeIotLoginFailSpike |
| (보안) JWT 거부 5분 10건 이상 — 토큰 없음 · 만료 · 위조 토큰 반복. dev · prod | Auth Service 담당 (알림은 dev `#모니터링-알림` · prod `#모니터링-알림-prod`) | [runbook.md](runbook.md) · HomeIotTokenDenySpike |
| (보안) Refresh 재사용 감지 5분 1건 이상 — 폐기된 지 10초가 넘은 Refresh 토큰이 다시 오면(`reused`) 토큰 탈취 의심. 10초 안의 재사용은 정상 동시 요청(`race`)으로 따로 세고 경보 대상이 아님. dev만 | Auth Service 담당 (알림은 `#모니터링-알림` 공통) | [runbook.md](runbook.md) · HomeIotRefreshReuse |

- 경보는 Grafana Alerting(dev · prod 각각)에서 보내고, 디스코드 dev `#모니터링-알림` · prod `#모니터링-알림-prod` 로 옵니다
- 로그로 원인을 찾은 기록: [log-case.md](log-case.md)

## 5. 코드에 처음부터 넣을 것

- [ ] `/metrics` 엔드포인트 (Auth · Device Service · 시뮬레이터)
- [x] 요청 ID 헤더(`x-request-id`)를 받아서 다음 서비스와 MQTT 메시지로 전달 (없으면 Gateway에서 생성) — 2026-12 적용: 공통 모듈 `common/src/logger.js` · `service.js` · `http-client.js` · `mqtt.js`. Gateway(Envoy)가 넣어 주고, 없으면 서비스가 만들어 응답 헤더로 돌려줌. MQTT 는 메시지의 `requestId` 필드
- [ ] JSON 로그 형식 (3번) 공통 로거 사용
- [ ] `/health` 엔드포인트 (쿠버네티스 probe용)
