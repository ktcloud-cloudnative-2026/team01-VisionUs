# 런북 (장애 대응 절차)

[← README](../README.md) · [관측 설계](observability.md) · [모니터링 가이드](monitoring-guide.md) · [로그 사례](log-case.md)

장애가 났을 때 처음 보는 팀원도 그대로 따라 할 수 있게 씁니다. 경보가 디스코드로 오면 아래에서 **경보 이름**을 찾아 순서대로 확인합니다.

- 경보 채널: dev → `#모니터링-알림`, prod → `#모니터링-알림-prod` (제목에 `[prod]`)
- 배포 알림: dev → `#배포-알림` (Jenkins 빌드 결과), prod → `#배포-알림-prod` (Argo CD 배포 결과) → [prod 배포 알림](#prod-배포-알림-argo-cd)
- 경보는 Grafana Alerting에서 1분마다 검사합니다 (폴더 · 그룹 `home-iot`). 기준은 [관측 설계 4절](observability.md#4-알림-기준)
- 명령은 해당 클러스터 cp 노드에서 실행합니다: dev `t1-dev-cp`, prod `t1-prod-cp`
- Grafana: dev `http://localhost:13000` · prod `http://localhost:13001` (터널은 [모니터링 가이드](monitoring-guide.md#브라우저로-grafana--prometheus-보기))

## 공통 확인 순서

1. **어디인가**: 디스코드 제목에 `[prod]` 가 있는지 → 해당 cp 노드로 접속
2. **파드 상태**
   ```bash
   kubectl -n home-iot get pods -o wide
   ```
3. **이벤트 · 직전 로그**
   ```bash
   kubectl -n home-iot describe pod <파드 이름> | tail -20
   kubectl -n home-iot logs <파드 이름> --tail=50
   kubectl -n home-iot logs <파드 이름> --previous --tail=50   # 재시작된 경우 죽기 직전 로그
   ```
4. **에러 로그 검색** (Grafana → Explore → Loki)
   ```logql
   {namespace="home-iot"} | json | level="error" or status >= 500
   ```
5. **최근 배포 확인**: [배포 이력](deploy-history.md) 맨 위 줄, Argo CD 앱(`home-iot-dev` / `home-iot-prod`)의 최근 Sync 시각. 경보 직전에 배포가 있었다면 그 배포를 먼저 의심합니다

> `home-iot` 네임스페이스는 Argo CD가 관리합니다. `kubectl edit` · `scale` 로 고치면 Argo CD가 Git 상태로 되돌립니다. 고칠 때는 **Git(PR)** 로 고칩니다. (예외: Secret, postgres EndpointSlice — Git에 안 올리거나 Argo CD가 무시하는 것이라 손으로 적용)

## 되돌리기 (모든 경보 공통)

배포 때문이면 **직전 태그로 되돌리는 PR** 을 올립니다.

1. [배포 이력](deploy-history.md)에서 해당 서비스의 직전 `sha-` 태그 확인
2. `deploy/overlays/dev/kustomization.yaml` (prod면 `overlays/prod`) 의 그 서비스 `newTag` 를 직전 태그로 바꾸는 PR
3. dev는 merge 후 Argo CD가 3분 안에 반영, prod는 `deploy(prod)` PR merge = 승인
4. 반영 확인: `kubectl -n home-iot get pods` 에서 새 파드 Running, 디스코드 경보 `[RESOLVED]`

---

## 장애별 대응

### HomeIotPodNotReady — 파드가 5분 넘게 준비 안 됨

| 항목 | 내용 |
|---|---|
| 뜻 | 파드의 `/readyz` 가 실패. Ready 조건: control · device · telemetry = **DB + MQTT**, auth = DB, simulator = MQTT |
| 확인할 명령 | `kubectl -n home-iot get pods` → `describe pod` 의 Events → `logs` |
| 흔한 원인 | ① `ImagePullBackOff`: GHCR 토큰 만료 · Secret `ghcr-pull` 없음 ② `CreateContainerConfigError`: Secret(`home-iot-secrets`, `auth-jwt`) 없음 ③ DB 연결 실패: t1-db(10.10.21.10:5432) 꺼짐, svc `postgres` 의 EndpointSlice 없음 ④ MQTT 연결 실패: mosquitto 파드 이상 |
| 조치 | ① GHCR 토큰 재발급 → `ghcr-pull` Secret 다시 만들기 ② Secret 다시 등록 (값은 담당자 DM), 등록 후 `kubectl -n home-iot delete pod -l app=<서비스>` 로 새로 띄우기 ③ `kubectl -n home-iot get endpointslice -l kubernetes.io/service-name=postgres` 로 주소(10.10.21.10) 확인, 없으면 `kubectl apply -f deploy/external/postgres-endpointslice.yaml` (Argo CD가 관리 안 하는 파일), t1-db에서 `systemctl status postgresql` ④ 아래 MQTT 항목 |
| 되돌리기 | 배포 직후라면 직전 태그로 되돌리기 PR |

### HomeIotHighErrorRate — 서비스 5xx 에러율 5% 초과 (5분)

| 항목 | 내용 |
|---|---|
| 뜻 | 경보의 `service` 라벨 서비스가 서버 에러(500번대)를 많이 냄 |
| 확인할 명령 | Loki: `{namespace="home-iot", app="<서비스>"} \| json \| status >= 500` · `level="error"` 로그의 `msg`, `err` |
| 흔한 원인 | ① 방금 배포한 코드 버그 ② DB 연결 끊김(`pg pool error`) ③ 다른 서비스 호출 실패(502 `UPSTREAM_ERROR`, 예: control → device) ④ 기기 응답 없음(504 `DEVICE_TIMEOUT`) |
| 조치 | ① 직전 태그로 되돌리기 ② DB 상태 확인 ③ 호출 대상 서비스 파드 상태부터 확인 ④ 아래 제어 실패 항목 |
| 되돌리기 | 직전 태그로 되돌리기 PR |

### HomeIotSlowResponse — 응답 p95 1초 초과 (5분)

| 항목 | 내용 |
|---|---|
| 뜻 | 요청 100개 중 느린 5개가 1초보다 오래 걸림 (평소 p95 약 10ms) |
| 확인할 명령 | Grafana 대시보드 `Home IoT 개요` 의 응답 시간 패널 · Loki: `{namespace="home-iot", app="<서비스>"} \| json \| durationMs > 1000` |
| 흔한 원인 | ① 제어 명령이 기기 응답을 기다리다 시간 초과(최대 `COMMAND_TIMEOUT_MS` 5초) ② DB 느림 ③ 노드 자원 부족 |
| 조치 | ① 시뮬레이터 · MQTT 상태 확인(아래 항목) ② t1-db 부하 확인 ③ `kubectl describe node t1-<dev\|prod>-w1` 의 Allocated resources, Grafana 기본 대시보드 `Node Exporter / Nodes` 의 CPU · 메모리 |
| 되돌리기 | 배포 직후라면 직전 태그로 되돌리기 PR |

### HomeIotPodRestart — 5분 안에 3번 이상 재시작

| 항목 | 내용 |
|---|---|
| 뜻 | 컨테이너가 계속 죽었다 다시 뜸 (CrashLoopBackOff 직전) |
| 확인할 명령 | `kubectl -n home-iot logs <파드> --previous --tail=50` · `describe pod` 의 `Last State` |
| 흔한 원인 | ① `OOMKilled`: 메모리 limit(예: control 256Mi) 초과 ② 시작하자마자 에러(설정값 · Secret 누락) ③ livenessProbe(`/healthz`) 실패 |
| 조치 | ① 메모리 limit 올리는 PR (`deploy/base/<서비스>/deployment.yaml`) ② `--previous` 로그의 마지막 에러로 원인 수정 ③ 앱이 멈췄는지 로그 확인 |
| 되돌리기 | 직전 태그로 되돌리기 PR |

### HomeIotPodRestartOnce — 5분 안에 1번 이상 재시작 (주의 · `severity=warning`)

| 항목 | 내용 |
|---|---|
| 뜻 | 컨테이너가 한 번 죽었다 다시 뜸. 사용자는 거의 못 느꼈을 수 있지만 원인이 남아 있으면 반복됨. 3회 이상이면 `HomeIotPodRestart` 가 같이 울림 |
| 쿼리 | `sum by (pod) (increase(kube_pod_container_status_restarts_total{namespace="home-iot"}[5m])) > 0` (대기 없음, 1분마다 평가) |
| 확인할 명령 | `kubectl -n home-iot get pods` 의 RESTARTS · `kubectl -n home-iot logs <파드> --previous --tail=50` · `describe pod` 의 `Last State` (`Completed` = 스스로 정상 종료, `Error` · `OOMKilled` = 비정상 종료) |
| 흔한 원인 | ① 메모리 limit 초과 ② 일시적 에러로 종료 ③ 사람이 재시작시킴 (테스트 · 설정 반영) |
| 조치 | ① · ② `--previous` 로그의 마지막 에러 확인. 같은 파드에서 반복되면 위 `HomeIotPodRestart` 항목대로 대응 ③ 작업 시각과 겹치면 Running 확인 후 종료 |
| 알아 둘 점 | **서버 전체 재부팅 때는 울리지 않음** (12/9 dev 확인: 파드 재시작 0 → 1 이었지만, Prometheus도 같이 재시작해서 최근 5분 안에 재부팅 전 값이 없음). 재부팅 뒤에는 `kubectl -n home-iot get pods` 로 직접 확인 |
| 되돌리기 | 배포 직후라면 직전 태그로 되돌리기 PR |

### HomeIotGatewayErrorSpike — 입구 5xx 1% 초과, 최근 2분 (주의 · `severity=warning`)

| 항목 | 내용 |
|---|---|
| 뜻 | 사용자가 받은 응답 중 서버 에러(500번대)가 최근 2분 동안 1% 넘음. 파드가 죽었거나 준비가 안 된 동안 Envoy가 직접 돌려준 503은 서비스 지표(`HomeIotHighErrorRate`)에 안 잡혀서 입구에서 봄 |
| 쿼리 | `sum(rate(envoy_http_downstream_rq_xx{envoy_http_conn_manager_prefix!~"admin\|eg-.*", envoy_response_code_class="5"}[2m])) / sum(rate(envoy_http_downstream_rq_xx{envoy_http_conn_manager_prefix!~"admin\|eg-.*"}[2m])) > 0.01` (대기 없음, 1분마다 평가). Envoy 관리용(`admin`) · Envoy Gateway 내부용(`eg-stats-http` · `eg-ready-http`)만 빼고 모든 입구를 봄 → 리스너(지금 `http-10080`)가 바뀌거나 HTTPS가 추가돼도 그대로 동작 |
| 왜 `[2m]` · 대기 없음 | Envoy 지표는 30초마다 수집, 경보는 1분마다 검사. `[1m]` 이면 3초짜리 장애가 기준을 넘는 시간이 약 30초뿐이라 검사가 반반 확률로 놓침 (12/9 dev 시험: 503 10건 → 경보 안 옴). `[2m]` 이면 약 90초 유지돼 반드시 한 번 걸림 (같은 시험: 503 11건 → 1분 안에 경보). 대기(Pending)를 두면 조건이 그 시간만큼 계속돼야 해서 몇 초짜리 장애는 놓치기 쉬움 |
| 확인할 명령 | Grafana `Home IoT 개요` 의 입구 5xx · 서비스별 에러율 · 경로별 5xx 비교 → `kubectl -n home-iot get pods` |
| 흔한 원인 | ① 서비스는 0인데 입구만 높음 → 파드 재시작 · 준비 안 됨 (위 재시작 · NotReady 항목) ② 서비스도 높음 → 그 서비스 문제 (`HomeIotHighErrorRate` 항목) |
| 조치 | 원인별로 위 항목 따름. dev · prod 모두 요청이 적어서 5xx **한 건에도** 울릴 수 있음 → 한 번 울리고 바로 해결되면 로그만 확인 |
| 되돌리기 | 배포 직후라면 직전 태그로 되돌리기 PR |

### HomeIotControlFailure — 기기 제어 실패율 10% 초과 (5분)

| 항목 | 내용 |
|---|---|
| 뜻 | `homeiot_commands_total` 중 `completed` 가 아닌 결과(`timeout`, `failed`)가 10% 넘음 |
| 확인할 명령 | Loki: `{namespace="home-iot", app="control"} \| json \| msg="command timeout"` · Prometheus: `sum by (result) (rate(homeiot_commands_total[5m]))` |
| 흔한 원인 | ① 시뮬레이터(기기)가 명령을 못 받음 → `timeout` ② MQTT 끊김 ③ 기기가 명령을 처리 못 함 → `failed` (`COMMAND_FAILED`) |
| 조치 | ① `kubectl -n home-iot get pods -l app=simulator`, 시뮬레이터 로그 ② 아래 MQTT 항목 ③ 시뮬레이터 로그의 에러 메시지 확인 |
| 되돌리기 | control · simulator 직전 태그로 되돌리기 PR |

### HomeIotMqttDisconnected — MQTT 연결 수 2 미만 (2분)

| 항목 | 내용 |
|---|---|
| 뜻 | 브로커에 붙은 클라이언트가 exporter 자신(1개)뿐 → 서비스가 모두 끊김. 값이 아예 없으면(No data) exporter도 죽은 것 |
| 확인할 명령 | `kubectl -n home-iot get pods -l app=mosquitto` (정상 `2/2`) · `kubectl -n home-iot logs deploy/mosquitto -c mosquitto --tail=30` · 서비스 로그의 `mqtt reconnecting` |
| 흔한 원인 | ① mosquitto 파드 재시작 · 죽음 ② 계정 불일치(`home-iot-secrets` 의 `MQTT_USERNAME` · `MQTT_PASSWORD`) ③ svc `mosquitto` 문제 |
| 조치 | ① 파드 상태 · Events 확인 (서비스들은 자동 재연결) ② Secret 값 확인 후 다시 등록 → 값은 파드가 **시작할 때만** 읽으므로 `kubectl -n home-iot delete pod -l app=mosquitto` 로 다시 띄움 (Deployment가 새 파드를 만듦, 서비스 쪽 값도 바꿨다면 그 서비스 파드도 같은 방법) ③ `kubectl -n home-iot get endpointslice -l kubernetes.io/service-name=mosquitto` (ENDPOINTS 칸에 파드 IP가 있어야 정상) |
| 되돌리기 | `deploy/base/infra/mosquitto.yaml` 최근 변경이 원인이면 되돌리는 PR (base라 dev · prod 둘 다 영향) |

### 보안 경보

아래 3개 중 **로그인 실패 · JWT 거부는 dev와 prod에, Refresh 재사용은 dev에만** 있고 라벨은 `severity=warning` · `category=security`, 디스코드 메시지 앞에 `(보안)` 이 붙습니다. 알림은 다른 경보와 같은 채널(dev `#모니터링-알림` · prod `#모니터링-알림-prod`)로 오고(라벨로 따로 보내는 설정은 아직 없음), 대응은 Auth Service 담당입니다. 임계값은 dev를 12/9~12/11 이틀 관찰해(시험 시간 제외, 평소 최대 로그인 실패·잠김 4.4회 · JWT 거부 3.3건, 사용자 1~2명) 그대로 유지하기로 했고, prod도 같은 값을 씁니다. prod는 트래픽을 본 뒤 필요하면 조정합니다. Grafana 대시보드 **Home IoT 보안**에서 같이 봅니다 ([지표 가이드 2-5](metrics-guide.md#2-5-보안-home-iot-보안-대시보드)).

#### 알아 둘 점: 재시작 직후에는 경보 숫자가 적게 잡힐 수 있음

auth는 시작할 때 결과별 지표 줄(`success` · `fail` · `locked`, `ok` · `invalid` · `expired` · `race` · `reused`)을 **0으로 미리 만들어 둡니다** (#194). 미리 만들지 않으면 줄이 첫 실패 때 처음 생기고, `increase()` 가 처음 본 값을 출발점으로 삼아 그 증가분을 0으로 계산해서 **경보 숫자에 안 잡힙니다** (잠금 · auth 로그는 정상). 12/10 dev **#194 수정 전**: 배포 2분 뒤 첫 공격 25번 → 경보 쿼리 0. **#194 수정 후**에는 파드가 뜨고 Prometheus가 0을 한 번이라도 수집한 뒤의 공격은 모두 잡힙니다. 새 결과 값을 추가할 때도 같이 0으로 만들어야 합니다.

단, 새 파드가 뜬 뒤 Prometheus가 처음 수집하기 전(약 10~30초)에 끝난 짧은 공격은 0인 순간을 못 봐서 **#194 수정 후에도 경보 숫자에 덜 잡힙니다.** 이때도 **잠금(429)과 auth 로그는 정상**입니다 (12/10 dev: 파드 시작 9~14초 뒤 25번 → 401 20번 · 429 5번으로 잠김, auth 로그에 25줄 모두 남음, 경보 쿼리만 7.6). 공격이 그 뒤에도 계속되면 모두 세서 경보가 울립니다. 고치려면 Prometheus 설정이나 배포 방식을 바꿔야 해서 알려진 한계로 둡니다 (#194).

### HomeIotLoginFailSpike — 로그인 실패·잠김 5분 20회 이상

| 항목 | 내용 |
|---|---|
| 뜻 | 5분 동안 로그인 실패(`fail`, 401)와 잠금으로 거절된 요청(`locked`, 429)이 합쳐서 20회 이상. 평소 최대 약 4회 (12/9 dev, 실패만) |
| 쿼리 | `sum(increase(homeiot_auth_logins_total{result=~"fail\|locked"}[5m])) > 19` (대기 없음) |
| 왜 `locked` 도 세나 | 같은 이메일로 10번 시도하면 auth가 15분 잠가서(#177), 그 뒤 시도는 `fail` 이 아니라 `locked` 로 셉니다. `fail` 만 세면 한 계정을 계속 두드리는 공격이 10에서 멈춰 경보가 안 울립니다 |
| `locked` 의 뜻 | **잠금 중에 거절된 요청 수**입니다 (잠긴 계정 수 아님). 10번째 시도까지는 `fail`, 11번째부터 `locked` → 한 계정을 15번 시도하면 `fail` 10 · `locked` 5 (잠긴 계정은 1개). 파드마다 따로 세서 dev(HPA로 파드 1~4개)는 `fail` 이 최대 약 10~40 (아래 '잠긴 계정' 참고) |
| 확인할 것 | 보안 대시보드 "로그인 결과별"(`fail` · `locked` 줄) · "최근 로그인 실패 로그"(401만 보임, 429는 안 보임) 에서 시각과 응답 시간. 공격 중에는 auth의 429 때문에 "Home IoT 개요"의 입구 4xx 비율도 오를 수 있음 (5xx 기준인 에러율 경보 · GatewayErrorSpike 와는 무관) |
| 흔한 원인 | ① 무차별 대입 ② 팀원 시험 ③ **새 DB에서 부하 테스트를 처음 돌릴 때** — `load/capacity.js` 준비 단계가 계정마다 로그인해 보고 없으면 가입해서 로그인 실패가 계정 수(기본 200)만큼 남 (계정마다 1번씩이라 잠기지는 않음). 두 번째부터는 계정이 있어서 안 남 |
| 조치 | ① 게이트웨이 로그에서 요청 출처 확인 ② · ③ 시각이 맞으면 종료. 부하 테스트 전에는 팀에 알리거나 그 시간 동안 Silence |
| 잠긴 계정 | 15분 뒤 자동으로 풀림 (잠금을 푸는 관리 기능은 없음). 급하면 auth 파드 재시작 → **모든 잠금 · 지표가 초기화**되니 주의. 기록이 파드마다 따로라 prod(파드 1개)는 한 이메일당 10번, dev(HPA로 파드 1~4개)는 최대 약 10~40번(파드 수 × 10)까지 시도될 수 있음 |
| 알아 둘 점 | 공격자가 남의 이메일로 15분마다 10번씩 보내면 그 계정을 계속 잠가 둘 수 있음 (이메일별 잠금의 대가). 여러 계정을 잠그면 이 경보로 알 수 있고, 근본 대책은 IP별 제한(게이트웨이, 아직 없음) |

### HomeIotTokenDenySpike — JWT 거부 5분 10건 이상

| 항목 | 내용 |
|---|---|
| 뜻 | 5분 동안 게이트웨이가 JWT 검사에서 거절한 요청이 10건 이상. **토큰 없이 보호된 API 호출, 만료 토큰, 위조 토큰**이 모두 포함. 게이트웨이가 직접 거절해서 서비스 지표에는 안 잡힘 |
| 쿼리 | `sum(increase(envoy_http_jwt_authn_denied[5m])) > 9` (대기 없음) |
| 평소 모습 | 12/9 dev(사용자 1~2명): 1시간 간격으로 2~3건, 같은 때 Refresh `ok` 1건 → Access 토큰(1시간) 만료 뒤 자동 갱신으로 보임 (화면이 API 2개를 동시에 불러 둘 다 거절된 것으로 추정). **사용자가 많으면 평소 거부 수도 늘어남** |
| 확인할 것 | 보안 대시보드에서 "JWT 거부 수" 와 "Refresh 결과별" 이 같은 시각에 오르면 만료 갱신, 거부만 오르면 비정상 요청 |
| 조치 | 비정상이면 게이트웨이(Envoy) 접근 로그에서 경로 · 출처 확인 |

### HomeIotRefreshReuse — Refresh 재사용 감지 5분 1건 이상

| 항목 | 내용 |
|---|---|
| 뜻 | 이미 폐기된 Refresh 토큰이 **폐기된 지 10초가 넘어서** 다시 왔다는 기록 (`reused`). 누군가 옛 토큰을 들고 있었다는 뜻이라 토큰 탈취가 의심됨 |
| 쿼리 | `sum(increase(homeiot_auth_refresh_total{result="reused"}[5m])) > 0` (대기 없음) |
| 어떻게 나누나 | 폐기할 살아 있는 토큰이 없으면 auth가 DB에서 그 토큰을 한 번 더 찾아 분류함 (응답은 모두 같은 401). ① 기록 없음 → `invalid` ② 기록 있음 + 폐기 안 됨(DB 기준 만료) → `expired` ③ 폐기된 지 10초 이내 → `race` (탭 두 개 동시 갱신 같은 정상 경우) ④ 10초 초과 → `reused`. 유예 시간은 환경변수 `REFRESH_REUSE_GRACE_SEC`(기본 10) |
| 확인할 것 | auth 로그에서 `refresh token reuse detected` (warn) 를 찾아 `userId` · `revokedSec`(폐기 뒤 몇 초 만에 왔는지) · `request_id` 확인. 토큰 원문 · 해시는 로그에 없음. `race` 는 `refresh token race` (info) 로 실제 간격이 남아서 유예 시간 10초가 적당한지 볼 수 있음. 보안 대시보드 "Refresh 결과별" 에서 `reused` 줄 확인 |
| 흔한 원인 | ① 응답이 유실돼 클라이언트가 옛 토큰으로 재시도 (한계 ①) ② 로그아웃한 토큰을 다시 씀 (한계 ③, 웹은 로그아웃 때 토큰을 지워서 드묾) ③ 토큰 탈취 |
| 조치 | ① 한 번이면 응답 유실(한계 ①)일 수 있으니 로그의 `userId` · `revokedSec` · `request_id` 를 기록해 둠 ② 같은 `userId` 에서 반복되면 탈취 의심 → 팀에 공유. **스위치를 켠 환경은 `reused` 가 감지되면 그 사용자의 Refresh 토큰을 전부 폐기함** (환경변수 `REFRESH_REUSE_REVOKE_ALL=true`. 응답은 그대로 401, 로그 `refresh token reuse: all tokens revoked` 에 `userId` · `revokedCount`. 정상 사용자도 로그아웃되어 다시 로그인해야 하고, 이미 발급된 Access 토큰은 만료(기본 1시간)까지 유효함). 기본값은 꺼짐이고, 켜지 않은 환경은 감지 · 경보만 함 (현재 켠 곳: `deploy/overlays/dev`) |
| 한계 | ① 응답이 유실돼 클라이언트가 옛 토큰으로 다시 보내면 정상 사용자인데 `reused` 로 셈 (오탐) ② 폐기 뒤 10초 안의 재사용은 `race` 로 분류돼 경보가 울리지 않음 (같은 토큰을 공격자와 사용자가 10초 안에 연달아 쓰면 `race` 로 분류됨) ③ 로그아웃으로 폐기된 토큰을 다시 써도 `reused` 로 셈 (로그아웃 폐기와 회전 폐기를 구분하지 않음) |
| 알아 둘 점 | 시작할 때 `race` · `reused` 줄도 0으로 미리 만들어 첫 재사용을 경보가 놓치지 않게 함 (#194). 값 이름이 바뀌면 이 쿼리도 같이 바꿀 것 |

## CI 서버 (t1-ci)

경보가 아니라 **Jenkins 빌드 실패**로 알게 되는 장애입니다. 명령은 `ssh t1-ci` 에서 실행합니다.

### t1-ci 디스크 가득 참 — 빌드가 `No space left on device` 로 실패

| 항목 | 내용 |
|---|---|
| 알아채는 법 | 여러 서비스 빌드가 한꺼번에 ❌, 콘솔 끝에 `java.io.IOException: No space left on device` · 디스코드 🧹❌ (docker-cleanup 실패 또는 디스크 80% 이상) |
| 확인할 명령 | `df -h /` (Use% · Avail) · `docker system df` (이미지 · 빌드 캐시 · 볼륨 크기) · `docker ps` (지금 도는 빌드가 있는지) |
| 조치 (안전한 것부터) | ① `docker builder prune -f` (빌드 캐시. 다음 빌드가 조금 느려질 뿐) ② `docker image prune -a -f --filter "until=24h"` (하루 지났고 안 쓰는 이미지. 모두 GHCR에 있음. 돌고 있는 trivy-server 이미지는 안 지워짐) ③ `df -h /` 로 확인. 정리 전에 팀 채널에 한 줄 알림 |
| 다시 빌드 | 실패한 서비스만 Jenkins에서 **지금 빌드** (변경이 없으면 저절로 다시 돌지 않음). 배포된 태그가 **최신 커밋을 담았는지**도 확인 (12/10: 디스크로 실패한 사이 머지된 auth 수정이 빠져 있었음 → auth만 다시 빌드) |
| 원인 사례 | 12/9~10 94% → 100%: Jenkins 작업마다 Trivy 사전을 따로 둬서 7벌(약 13GB) + 이미지 · 빌드 캐시가 쌓이고 정리 담당이 없었음 |
| 예방 (적용됨) | [Trivy 서버 모드](../ci/trivy-server/README.md) (사전 한 벌) · [docker-cleanup](../ci/cleanup/README.md) (평일 점심 자동 정리, 80% 넘으면 알림) |

## prod 배포 알림 (Argo CD)

경보가 아니라 **배포 결과 알림**입니다. prod Argo CD가 `home-iot-prod` 배포를 끝내면 디스코드 `#배포-알림-prod`로 보냅니다 (설정 [`notifications-prod.yaml`](../deploy/argocd/notifications-prod.yaml), #212). 명령은 `ssh t1-prod-cp` 에서 실행합니다.

### ❌ prod 배포 실패 · ⚠️ prod 상태 Degraded

| 항목 | 내용 |
|---|---|
| 뜻 | ❌ 새 설정을 prod에 다 넣지 못함 → **일부 또는 전부가 옛 버전**일 수 있음 / ⚠️ 앱 상태가 나빠짐. 배포 직후가 아니어도 옴 (파드가 나중에 죽는 경우 등) |
| 확인 | 메시지의 "이유" → [공통 확인 순서](#공통-확인-순서) (prod). 파드 이미지 태그가 머지한 태그와 같은지도 확인: `kubectl -n home-iot get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.containers[0].image}{"\n"}{end}'` |
| 조치 | 같은 때 `#모니터링-알림-prod` 경보가 있으면 [장애별 대응](#장애별-대응)의 그 경보 절을 따름 · 배포 때문이면 [되돌리기](#되돌리기-모든-경보-공통) |

### 배포했는데 알림이 안 올 때

알림이 안 와도 **배포 자체에는 영향이 없습니다.** 먼저 Argo CD 화면에서 배포가 됐는지 보고, 알림 문제는 따로 확인합니다.

| 순서 | 확인 | 명령 |
|---|---|---|
| 1 | 알림 프로그램 에러 | `kubectl -n argocd logs deploy/argocd-notifications-controller --since=30m \| grep -i error` |
| 2 | 앱에 구독 표시 3줄이 있나 (Application 파일을 옛 버전으로 다시 apply하면 사라짐) | `kubectl -n argocd get application home-iot-prod -o jsonpath='{.metadata.annotations}'` |
| 3 | 비밀값 **이름**이 `discord-deploy-prod-url` 인가 (값은 출력하지 않음) | `kubectl -n argocd get secret argocd-notifications-secret -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'` |
| 4 | 디스코드 웹훅이 지워지지 않았나 | 디스코드 `#배포-알림-prod` → 채널 설정 → 연동 → 웹후크 |

---

## 사례

실제로 로그로 원인을 찾은 기록은 [로그 사례](log-case.md)에 남깁니다.
