# HPA (자동 확장 · 심화 과제)

[← README](../README.md) · [부하 테스트](load-test.md) · [런북](runbook.md) · [모니터링 가이드](monitoring-guide.md)

2026-12-16, dev 클러스터에서 auth · telemetry · device · control에 HPA(HorizontalPodAutoscaler)를 붙이고, [부하 테스트](load-test.md)와 같은 조건(동시 1,000명)으로 적용 전후를 비교했습니다. 설정: [`deploy/overlays/dev/hpa.yaml`](../deploy/overlays/dev/hpa.yaml) (dev만, prod는 그대로)

![부하 중 Pod 수](images/hpa-01-replicas.png)

> 위쪽 계단선이 Pod 수(빨강 auth · 노랑 telemetry · 초록 device · 보라 control), 바닥의 낮은 선들은 같은 화면에 함께 띄운 CPU입니다.

## 1. 한눈에

- **부하가 오면 서비스마다 다르게 늘고, 끝나면 약 5분 뒤 1개로 돌아옴**: auth는 로그인이 몰리자 곧바로 1 → 4개, telemetry는 사용자 수를 따라 1 → 3 → 4개, device 1 → 4개, control 1 → 2개
- **평상시 자원은 줄고 성능은 좋아짐**: auth는 평소 2개 고정 → 1개. 그런데도 로그인 p95 163.6ms → 106.7ms, 이벤트 조회 p95 364.0ms → 133.2ms
- **실패 0%** (적용 전후 모두)

## 2. 구성

| 순서 | 한 일 | 위치 |
|---|---|---|
| 1 | metrics-server 설치 (HPA가 Pod CPU를 읽는 곳) | [`deploy/monitoring/monitoring-dev.yaml`](../deploy/monitoring/monitoring-dev.yaml) (#244) |
| 2 | 적용 전 부하 테스트로 서비스별 CPU 측정 | 아래 3장 |
| 3 | 서비스별 HPA · `requests.cpu` 설정, `replicas` 제거 | [`deploy/overlays/dev/`](../deploy/overlays/dev/) (#245) |
| 4 | 적용 후 같은 조건으로 부하 테스트 | 아래 4장 |

- **metrics-server**: kubeadm 클러스터라 kubelet 인증서 검증을 끔(`--kubelet-insecure-tls`, 실습 환경 한정). `monitoring-dev.yaml` 은 Argo CD 주문서 자체라 병합 후 cp 노드에서 `kubectl apply -f` 를 한 번 해야 반영됩니다
- **`replicas` 제거**: Deployment에 `replicas` 가 적혀 있으면 Argo CD(selfHeal)가 HPA가 늘린 개수를 Git 값으로 되돌립니다. dev overlay에서 네 서비스의 `replicas` 를 지워 Pod 수는 HPA만 정하게 했습니다 (이전 auth 2개 고정 patch는 HPA `minReplicas` 로 대체)

## 3. 값 정하기

### 적용 전 측정 (before-hpa, auth 2개 · 나머지 1개 고정)

| 서비스 | 평상시 (Pod당) | 부하 시 최대 (Pod당) | 부하 모양 |
|---|---|---|---|
| auth | 약 4m | 약 460m (2개 → 1개로 받으면 약 900m) | 로그인 · 가입이 몰릴 때만 짧고 높게 튐 (bcrypt) |
| telemetry | 약 4m | 약 240m | 사용자(기기) 수를 따라 꾸준히 상승 |
| device | 약 4m | 약 170m | 완만히 상승 |
| control | 약 4m | 약 80m | 낮음 |

![적용 전 CPU](images/hpa-02-cpu-before.png)

> Pod 하나당 CPU(코어). 12:40 봉우리는 준비 단계의 계정 334개 가입, 12:46은 1,000명 구간 로그인입니다.

### 서비스별 설정

모든 서비스가 같은 `requests.cpu: 50m`(공통 템플릿 기본값)이면, 부하 때 사용률이 수백 %가 되어 목표 %를 다르게 줘도 모두 최대치로 갑니다. 그래서 `requests` 를 실측에 맞추고 부하 모양에 따라 목표를 나눴습니다.

| 서비스 | requests | 목표 | 기준선 (Pod당) | 최소 ~ 최대 | 이유 |
|---|---|---|---|---|---|
| auth | 250m | 50% | 125m | 1 ~ 4 | 갑자기 튐 → 기준을 낮게 잡아 일찍 늘림 |
| telemetry | 100m | 70% | 70m | 1 ~ 4 | 꾸준히 상승 → 여유를 덜 둠 |
| device | 100m | 70% | 70m | 1 ~ 4 | 〃 |
| control | 50m | 80% | 40m | 1 ~ 2 | 부하가 작음 → 늦게, 최대 2개 |

- 기준선 = `requests × 목표 %`. Pod 평균 CPU가 이걸 넘으면 늘림
- 목표 %(50 · 70 · 80)는 관례적 출발값이고, 측정으로는 평상시(약 4m)엔 늘지 않고 부하 땐 확실히 느는 것을 확인했습니다
- 노드 여유: 모두 최대일 때 예약 합 약 1,900m, 워커 두 대 남은 예약 약 6,000m

## 4. 결과

### Pod 수 (after-hpa)

| 시각 | 일어난 일 |
|---|---|
| 15:05 | HPA 적용, 네 서비스 모두 1개 |
| 15:15 | 부하 시작 → auth 바로 4개, telemetry 3개 |
| 15:20 | 1,000명 구간 → telemetry · device 4개, control 2개 |
| 15:27 | 부하 끝나고 약 5분 → auth · device · control 1개 (telemetry는 테스트 기기 메시지 처리로 2개 유지) |
| 15:35 | 뒷정리 스크립트의 로그인 334건 → auth 잠깐 4개 |
| 15:42 | 테스트 기기 삭제 후 약 5분 → 모두 1개 |

```promql
kube_horizontalpodautoscaler_status_current_replicas{namespace="home-iot"}
```

### 적용 전후 비교 (동시 1,000명, k6 `capacity.js`)

| | before-hpa (auth 2개 고정) | after-hpa (HPA, 1개에서 시작) |
|---|---|---|
| 100명 유지 | 초당 23.1건 · p95 51.0ms · 실패 0% | 초당 22.8건 · p95 49.4ms · 실패 0% |
| 300명 유지 | 초당 67.1건 · p95 56.5ms · 실패 0% | 초당 67.2건 · p95 54.2ms · 실패 0% |
| 500명 유지 | 초당 112.2건 · p95 69.9ms · 실패 0% | 초당 111.5건 · p95 57.4ms · 실패 0% |
| 1,000명 유지 | 초당 225.3건 · p95 69.1ms · 실패 0% | 초당 226.3건 · p95 66.8ms · 실패 0% |
| **로그인 p95** | 163.6ms | **106.7ms** (약 35% 단축) |
| **이벤트 조회 p95** | 364.0ms | **133.2ms** (약 63% 단축) |
| 기기 목록 · 제어 p95 | 4.5ms · 81.8ms | 6.2ms · 85.9ms (비슷함) |
| 평상시 auth Pod | 2개 | 1개 |

![적용 후 CPU](images/hpa-03-cpu-after.png)

> Pod 하나당 CPU(코어) — 초록 auth · 노랑 control · 파랑 device · 주황 telemetry. Pod가 늘며 나눠 받아 auth 최고치가 약 0.46 → 0.22로 낮아졌습니다. 15:25 이후 telemetry가 남은 것은 테스트 기기 메시지 처리(5장).

- 이벤트 조회가 가장 좋아진 것은 이 API를 맡은 telemetry가 4개까지 늘었기 때문으로 봅니다 ([부하 테스트](load-test.md)의 "이벤트 조회" 개선점)
- **한계**: 전후 각 1번씩만 돌렸습니다. 몇 ms 차이는 오차로 보고, 30% 넘게 차이 난 로그인 · 이벤트 조회만 개선으로 봅니다

## 5. 트러블슈팅 (이번에 만난 것)

| 증상 | 원인 | 조치 |
|---|---|---|
| `kubectl top nodes` → `Metrics API not available` | metrics-server 없음 | 1장 구성 1번 |
| k6 준비 단계에서 `계정 k6-u001@visionus.test 로그인 실패 401` | ① 비밀번호가 8자 미만이라 가입이 거부됨 ② t1-ci의 `~/k6/capacity.js` 가 옛 버전이라 가입할 때 동·호수(`building` · `unit`)를 안 보냄 (세대 필수가 된 뒤 갱신 안 됨) | 8자 이상 비밀번호, 저장소 최신 스크립트로 교체 (`grep -c building ~/k6/capacity.js` 가 0이면 옛 버전) |
| 병합 직후 `kubectl get hpa` 의 TARGETS가 `<unknown>` | `requests` 변경으로 Pod가 새로 떠서 첫 측정 전 | 1~2분 기다림 |
| 테스트 끝났는데 telemetry만 2개 유지 | 테스트 기기 1,002대가 남아 상태 메시지를 계속 보냄 | 뒷정리(`capacity-cleanup.js`) 후 약 5분 뒤 1개 |

> 가입 응답은 스크립트가 보여 주지 않으므로, 같은 내용으로 `curl -X POST .../api/v1/auth/signup` 을 직접 보내 보면 거부 이유가 나옵니다.

## 6. 다시 해보기

```bash
# t1-dev-cp: HPA 상태 지켜보기
watch -n 5 kubectl get hpa -n home-iot

# t1-ci: 스크립트는 저장소 최신으로 (옛 버전 주의)
cd ~/k6
curl -fsSL -o capacity.js https://raw.githubusercontent.com/ktcloud-cloudnative-2026/team01-VisionUs/main/load/capacity.js
curl -fsSL -o capacity-cleanup.js https://raw.githubusercontent.com/ktcloud-cloudnative-2026/team01-VisionUs/main/load/capacity-cleanup.js

read -s K6_PASSWORD; export K6_PASSWORD      # 8자 이상. Git에 쓰지 않음
LABEL=after-hpa ACCOUNTS=334 STEPS=100,300,500,1000 ./k6-v0.54.0-linux-amd64/k6 run capacity.js
ACCOUNTS=334 ./k6-v0.54.0-linux-amd64/k6 run capacity-cleanup.js
unset K6_PASSWORD
```

- 돌리기 전 팀에 알리기: main 병합(배포) · Jenkins 빌드 잠시 멈춤 (k6가 t1-ci에서 돌고, dev · prod가 DB 서버를 같이 씀)
- 줄어드는 건 부하가 끝나고 약 5분 뒤(HPA 기본 안정화 시간)
