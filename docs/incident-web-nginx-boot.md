# 서버 재부팅 때 web-nginx 재시작 경보 (2026-12-04 ~ 12-07)

[← README](../README.md) · [런북](runbook.md) · [로그 사례](log-case.md)

## 1. 한눈에

| 항목 | 내용 |
|---|---|
| 증상 | 서버가 아침에 켜질 때마다 prod `HomeIotPodRestart`(web-nginx 5분 안에 3회 이상 재시작) 경보. 몇 분 뒤 저절로 RESOLVED |
| 원인 | 부팅 직후 클러스터 DNS·노드 네트워크보다 nginx가 먼저 떠서 `host not found in upstream "web"` 으로 종료 → 재시작 반복 |
| 조치 | web-nginx에 **대기 단계(initContainer)** 추가 + `imagePullPolicy: IfNotPresent` |
| 남은 일 | 다음 날 아침 확인, 런북에 재부팅 후 확인 절차 추가 (파드 생성 실패 경보 `HomeIotPodNotCreated` 는 12/7 dev 추가 완료) |

## 2. 타임라인

| 시각 | 일 |
|---|---|
| 12/4 09:03 | 서버 부팅 (강사님이 밤~09시 서버를 꺼 둠). w1·w2의 모든 파드 재시작 |
| 12/4 09:05 | `HomeIotPodRestart` FIRING (web-nginx 6회 재시작) → 몇 분 뒤 RESOLVED |
| 12/7 09:05 | 같은 경보 다시 발생 |
| 12/7 14:50 | bastion 점검으로 서버 재부팅. 이번엔 경보가 오지 않음 |
| 12/7 15:15 | 서버 접속 후 로그·이벤트로 원인 확인 |

## 3. 증거

```bash
kubectl -n home-iot logs <web-nginx 파드> --previous --tail=20
kubectl -n home-iot describe pod -l app=web-nginx | tail -25
kubectl -n monitoring get pods -o wide
```

- 12/4 nginx 로그: `[emerg] host not found in upstream "web" in /etc/nginx/conf.d/web.conf:24`
- 12/4 이벤트: `Pod sandbox changed` → `BackOff restarting failed container` → `Readiness probe failed: connection refused`
- 12/7 14:50 이벤트: 노드가 GHCR에 연결 못 함 `no route to host`, 노드 DNS `lookup ghcr.io on 127.0.0.53:53: i/o timeout` → `ImagePullBackOff`
- 12/7 14:50 모니터링(Prometheus·Grafana·Loki)도 같은 시각에 재시작

(캡처: `images/incident-boot-*.png`)

## 4. 원인 분석 — 처음 생각에서 바뀐 과정

1. **첫 가설: "nginx가 web보다 먼저 떠서"** → 다시 보니 Service 이름(`web`)은 web 파드가 준비되지 않아도 ClusterIP로 풀림. 이름 자체를 못 찾은 건 **DNS가 준비되지 않았기 때문**에 가까움
2. **12/7 14:50 재부팅 로그**로 부팅 직후 **노드 네트워크·DNS까지** 불안정하다는 걸 확인
3. 같은 재부팅에서 `imagePullPolicy: Always` 때문에 재시작마다 GHCR에 접속 → 네트워크가 안 돼 복구가 더 늦어지는 것도 발견

**확인된 것:** 부팅 직후 DNS·네트워크 불안정, nginx 종료 메시지, 이미지 받기 실패
**아직 추정:** 12/4·12/7 아침 종료가 클러스터 DNS(CoreDNS) 때문인지 → 조치 후 대기 단계 로그로 확인 예정

## 5. 검토한 방법

| | resolver (nginx가 버티기) | initContainer (준비될 때까지 기다리기) |
|---|---|---|
| 방식 | nginx 설정에 resolver를 넣어 주소를 못 찾아도 일단 켜짐 | nginx를 켜기 전에 `nginx -t` 가 통과할 때까지 기다림 |
| 재시작 경보 | 사라짐 | 사라짐 |
| 새로 생기는 구멍 | 502가 조용히 계속 남. 파드가 Ready라 "준비 안 됨" 경보도 안 울림 | Init에서 멈출 수 있음 |
| 막는 방법 | 5xx 오류 경보 필요 | 대기 시간 제한 + 기존 `HomeIotPodNotReady`(5분) |
| 설정 실수(오타) | 숨음 | 드러남 |
| 실행 중 DNS 끊김 | 버팀 | 못 막음 |
| 이미지 재빌드 | 필요 | 필요 없음 |

처음 계획은 "resolver + 아침 시간대 경보 무음"이었음. 무음은 임시방편이고 resolver는 실수가 숨는다는 점을 확인한 뒤 initContainer로 바꿈.

## 6. 선택과 이유

**initContainer + `imagePullPolicy: IfNotPresent`** (Init 멈춤은 기존 `HomeIotPodNotReady` 경보가 잡음)

- 문제가 **켜질 때만** 생김 → 켜질 때 기다리면 충분
- **이미지 재빌드 없이** 배포 YAML만으로 고칠 수 있음
- 설정 실수가 숨지 않음
- 우리 이미지 태그는 `sha-커밋` → 같은 태그 = 같은 이미지라 노드에 있으면 다시 받을 필요 없음

## 7. 바뀐 것 (`deploy/base/web/web-nginx.yaml`)

- 대기 단계 `wait-upstream`: 같은 web-nginx 이미지로 `nginx -t` 를 2초마다 확인
  - **최대 3분**(시간 기준), 검사 한 번에 **최대 10초**
  - 그래도 안 되면 마지막 검사 오류를 로그에 남기고 실패 → 파드가 `Init:Error` 로 드러남
- 대기 단계와 nginx 모두 `imagePullPolicy: IfNotPresent`

처음 패치는 끝없이 기다리게 되어 있어서 설정 실수가 Init 대기에 숨을 수 있었고, 횟수 기준 제한은 DNS가 응답하지 않으면 실제로 훨씬 오래 걸릴 수 있어서 시간 기준으로 바꿈.

## 8. 경보에서 찾은 문제

| 문제 | 사례 | 조치 |
|---|---|---|
| 예정된 재부팅에도 매일 울림 | 12/4, 12/7 아침 | 이번 조치 |
| 짧은 장애는 못 잡음 ("5분에 3회" 기준) | 12/7 14:50 재시작 2회 → 경보 없음 | 짧은 장애 경보 (별도 항목) |
| 재부팅 직후 모니터링도 같이 꺼짐 | 12/7 14:50 Prometheus·Grafana 재시작 | 런북: 재부팅 후 `kubectl get pods` 로 직접 확인 |
| 대기 단계 실패·안 뜨는 상태는 **재시작 경보로는** 못 잡음 | initContainer 도입으로 생김, 14:50 ImagePullBackOff | 기존 `HomeIotPodNotReady`(5분째 Ready 아님)가 잡음 → 추가 조치 없음 |
| 파드가 **아예 만들어지지 않으면** 어떤 파드 경보도 못 잡음 | Kyverno Enforce 거부, 할당량 초과 시 예상 (아직 발생 전) | `HomeIotPodNotCreated` 경보 추가 (Deployment 기준, 10분) |

```promql
# HomeIotPodNotCreated: 10분 넘게 준비 안 된 Deployment
max by (deployment) (kube_deployment_status_replicas_unavailable{namespace="home-iot"}) > 0   # for: 10m
```

- 처음에는 "10분 준비 안 됨" 경보를 새로 만들려 했으나, 기존 경보를 다시 보니 **`HomeIotPodNotReady`(파드가 5분째 Ready 아님)가 이미 있어서** Init 멈춤과 ImagePullBackOff는 이미 잡히고 있었음
- 기존 경보는 **파드 기준**이라 파드가 아예 만들어지지 않으면(Kyverno 거부 등) 울릴 대상이 없음 → 이 경우만 잡도록 **Deployment 기준** 경보를 `HomeIotPodNotCreated` 로 추가
- 파드가 있는데 준비가 안 된 경우에는 두 경보가 함께 울릴 수 있음 (5분 → 10분 순서)

## 9. 확인 방법

```bash
kubectl -n home-iot get pods -w | grep web-nginx      # Init:0/1 → Running
kubectl -n home-iot logs <web-nginx 파드> -c wait-upstream   # 다음 부팅 때 몇 번 기다렸는지
```

- 다음 날 아침 재시작 경보가 오지 않는지
- 대기 단계 로그의 "web 주소를 아직 못 찾음" 횟수로 원인(DNS 지연) 확정

## 10. 배운 점

- 저절로 복구되는 문제에 계속 울리는 경보는 무시하게 됨 → **울리는 경보는 사람이 할 일이 있어야 함**
- 고치면 생기는 **새 구멍**까지 같이 봐야 함 (resolver → 502 숨음, initContainer → Init 멈춤)
- 서버 전체 재부팅 때는 모니터링도 같이 꺼짐 → 재부팅 직후 경보는 믿을 수 없음
- 첫 가설은 틀릴 수 있음 → 로그와 동작 원리로 다시 확인하고, **확인된 것과 추정을 나눠 기록**
- 새 경보를 만들기 전에 **기존 경보가 이미 막고 있는지** 먼저 확인
