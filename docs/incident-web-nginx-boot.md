# 서버 재부팅 때 web-nginx 재시작 경보 (2026-12-04 ~ 12-08)

[← README](../README.md) · [런북](runbook.md) · [로그 사례](log-case.md)

## 1. 한눈에

| 항목 | 내용 |
|---|---|
| 증상 | 서버가 아침에 켜질 때마다 prod `HomeIotPodRestart`(web-nginx 5분 안에 3회 이상 재시작) 경보. 몇 분 뒤 저절로 RESOLVED |
| 원인 | 부팅 직후 클러스터 DNS·노드 네트워크보다 nginx가 먼저 떠서 `host not found in upstream "web"` 으로 종료 → 재시작 반복 |
| 조치 | web-nginx에 **대기 단계(initContainer)** 추가 + `imagePullPolicy: IfNotPresent` |
| 결과 | 12/8 아침 재부팅에서 dev·prod 모두 대기 단계가 DNS를 36~38초 기다린 뒤 통과, **경보 없음** ✅ |
| 남은 일 | 런북에 재부팅 후 확인 절차 추가 (파드 생성 실패 경보 `HomeIotPodNotCreated` 는 12/7 dev·prod 추가 완료) |

## 2. 타임라인

| 시각 | 일 |
|---|---|
| 12/4 09:03 | 서버 부팅 (강사님이 밤~09시 서버를 꺼 둠). w1·w2의 모든 파드 재시작 |
| 12/4 09:05 | `HomeIotPodRestart` FIRING (web-nginx, 당시 누적 재시작 6회) → 1분 뒤 RESOLVED |
| 12/7 09:05 | 같은 경보 다시 발생 → 1분 뒤 RESOLVED |
| 12/7 14:50 | bastion 점검으로 서버 재부팅. 이번엔 경보가 오지 않음 |
| 12/7 15:15 | 서버 접속 후 로그·이벤트로 원인 확인 |
| 12/7 16:06 | 수정 PR(#125) 머지 → dev 16:10·prod 16:12 반영 |
| 12/8 09:03 | 서버 부팅. 대기 단계가 DNS를 36~38초 기다린 뒤 통과, **경보 없음** |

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

(캡처는 따로 보관 중, 저장소에는 아직 안 올림)

## 4. 원인 분석 — 처음 생각에서 바뀐 과정

1. **첫 가설: "nginx가 web보다 먼저 떠서"** → 다시 보니 Service 이름(`web`)은 web 파드가 준비되지 않아도 ClusterIP로 풀림. 이름 자체를 못 찾은 건 **DNS가 준비되지 않았기 때문**에 가까움
2. **12/7 14:50 재부팅 로그**로 부팅 직후 **노드 네트워크·DNS까지** 불안정하다는 걸 확인
3. 같은 재부팅에서 `imagePullPolicy: Always` 때문에 재시작마다 GHCR에 접속 → 네트워크가 안 돼 복구가 더 늦어지는 것도 발견

**확인된 것:** 부팅 직후 DNS·네트워크 불안정, nginx 종료 메시지, 이미지 받기 실패
**12/8 확인:** 아침 부팅 때 대기 단계가 dev·prod 모두 "web 주소를 아직 못 찾음"을 5번 남기고 36~38초 뒤 통과 → **부팅 직후 DNS가 늦게 준비되는 것이 원인으로 확정**
**같은 문제가 dev에도 있었는데 경보는 prod에서만 울린 이유** → 아래 8-1 참고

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
| 짧은 장애는 못 잡음 ("5분에 3회" 기준) | 12/7 14:50 재시작 2회 → 경보 없음 | 짧은 장애 경보 2개 추가 (주의 단계 `severity=warning`), dev · prod (#141) |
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

### 8-1. dev는 왜 경보가 안 울렸나 (12/8 조사)

dev도 아침마다 nginx가 같은 이유로 재시작했지만, dev 경보 기록은 11/25 이후로 한 건도 없음. prod는 12/4·12/7 두 번 모두 울림.

**조사 흐름 (꼬리 질문)**

| # | 질문 | 확인한 것 | 답 |
|---|---|---|---|
| 1 | 왜 아침마다 prod 경보가 울리나? | nginx 로그 | DNS가 준비 전이라 nginx가 스스로 종료 |
| 2 | 고친 게 정말 효과가 있나? | 12/8 대기 단계 로그 | dev·prod 모두 36~38초 기다린 뒤 통과, 경보 없음 |
| 3 | 그런데 dev는 왜 한 번도 안 울렸지? | Discord, dev 경보 History | dev는 11/25 이후 경보 기록 자체가 없음 |
| 4 | 재시작이 없었나, 못 본 건가? | 재시작 횟수 그래프 | 모니터링이 09:04에야 켜짐. dev 7→7, prod 8→9 |
| 5 | prod는 1번 늘었는데 왜 울렸지? | prod 경보 History | increase가 5분치로 보정해서 2.28 → 기준 초과 |
| 6 | 왜 prod만 늦게 반영됐지? CoreDNS 배치? | 파드 배치, 노드 부팅 시각 | 그날은 둘 다 w2 → 배치 추정은 틀림 |
| 7 | 실제로 몇 번, 언제 죽었나? | Loki, 노드 kubelet 기록 | 둘 다 2번 죽고 3번째 성공, 7초 차이 |
| 8 | 그럼 8→9는 왜? | 강사님 질문 → 매니페스트의 주기 설정 확인 | 8→9는 09:03:59에 다시 떠서 성공한 것이 늦게 찍힌 것. 수집·probe 주기 같은 설정 때문에 반영 딜레이가 생길 수 있음 (강사님) |

**1) 모니터링이 늦게 떠서 재시작을 거의 못 봄 (확인)**

12/7 아침 재시작 누적 횟수(`kube_pod_container_status_restarts_total`)를 보면 두 환경 모두 **09:04쯤부터** 데이터가 있음. 그 전에 일어난 재시작은 보지 못함.

| | 모니터링이 본 값 | 경보 계산값 (`increase` 5분) | 결과 |
|---|---|---|---|
| dev | 7 → 7 (늘어난 것 0) | 0 | 안 울림 |
| prod | 8 → 9 (늘어난 것 1) | **2.28** (12/4는 2.38) | 기준(2 초과)을 넘어 울림 → 1분 뒤 1.42로 Normal |

- prod도 실제로 본 재시작은 1번뿐. 모니터링이 막 켜져 데이터가 짧으면 `increase`가 5분치로 **늘려서 계산**(프로메테우스 기본 동작)해서 2를 살짝 넘김
- 즉 **두 환경 모두 재부팅 중 재시작은 제대로 못 봤고**, prod 경보는 계산 보정 때문에 울린 것

**2) 그날 아침 실제 순서 (Loki 로그 + 노드 kubelet 기록, 확인)**

| | 1번째 대기 | 2번째 대기 | 마지막 종료 | 다시 켜짐 (계산) | 모니터링 첫 값 (09:04:30쯤) |
|---|---|---|---|---|---|
| dev (w2) | 09:03:17 `back-off 10s` | 09:03:37 `back-off 20s` | 09:03:32 | 09:03:52쯤 → 성공 | 7, 그 뒤로 7 |
| prod (w2) | 09:03:27 `back-off 10s` | 09:03:45 `back-off 20s` | 09:03:39 | 09:03:59쯤 → 성공 | 8, 09:05에 9 |

- 두 환경 모두 **똑같이 2번 종료하고 3번째에 성공**. 문제의 크기는 같았음
- 차이는 약 7초. prod 노드가 dev보다 몇 초 늦게 켜짐 (12/4·12/7 모두 dev w2 09:02:21, prod w2 09:02:30 전후)
- prod는 다시 켜진 뒤의 재시작 횟수가 Prometheus에 늦게 반영되어(kubelet → API → kube-state-metrics → Prometheus) 첫 값 8 → 다음 값 9로 보였고, dev는 7초 일찍 끝나 첫 값부터 7이었던 것으로 보임 (반영 지연 정확한 시간은 기록이 없어 모름. 12/8 강사님께 여쭤보니 상태 반영·수집 주기 때문에 이런 차이는 "그럴 수 있다"고 하심)
- 강사님 조언대로 주기 설정을 확인: 프로메테우스 수집 주기 30초(기본값), web-nginx readinessProbe 5초. 이런 주기 때문에 실제 시각과 그래프에 찍히는 시각이 어긋날 수 있음
- 재시작 원인 자체는 probe가 아니라 nginx가 스스로 종료한 것 (livenessProbe 없음, kubelet 기록에 `CrashLoopBackOff`만 있고 probe 실패 기록 없음)
- **결론: 경보가 울리고 안 울린 건 몇 초 차이의 타이밍 결과.** 재부팅 직후 재시작은 이 경보로 믿을 수 있게 잡을 수 없음

확인 명령 (노드에서):

```bash
sudo journalctl --list-boots | tail -5            # 12/7 아침 부팅 번호 확인
sudo journalctl -u kubelet -b -2 --no-pager | grep web-nginx | grep -i "back-off"
```

- 처음엔 "prod는 CoreDNS가 늦게 뜨는 노드(w2)에 몰려 있어서"라고 추정했으나, 그날은 두 환경 모두 nginx가 w2에 있었고 대기 횟수도 같아서 **틀린 추정**이었음 (지금 배치는 12/7 오후 수정 배포 후의 것)

**덤으로 보인 것**
- CoreDNS 두 개가 dev는 w1, prod는 w2 한 노드에 몰려 있음 → 그 노드가 죽으면 DNS 전체가 멈춤 (kube-system 이라 손대기 전 확인 필요)
- 모니터링의 `loki-gateway`도 부팅 직후 `back-off 10s → 20s` 로 재시작을 반복함 (dev w1, 12/7) → 부팅 직후 로그 수집이 늦어지는 원인일 수 있음
- 재시작 횟수가 CoreDNS·node-exporter는 5, Prometheus·kube-state-metrics·operator는 10 → 모니터링은 부팅마다 한 번 더 죽었다 뜨는 것으로 보여 감시 공백이 더 길어질 수 있음 (추정)

## 9. 확인 방법

```bash
kubectl -n home-iot get pods -w | grep web-nginx      # Init:0/1 → Running
kubectl -n home-iot logs <web-nginx 파드> -c wait-upstream   # 다음 부팅 때 몇 번 기다렸는지
```

- 다음 날 아침 재시작 경보가 오지 않는지
- 대기 단계 로그의 "web 주소를 아직 못 찾음" 횟수로 원인(DNS 지연) 확정

**12/8 아침 결과** (서버 09:03경 부팅)

| | 대기 시작 → 통과 (KST) | 기다린 시간 | "못 찾음" 로그 | web-nginx 재시작 | 경보 |
|---|---|---|---|---|---|
| dev | 09:03:09 → 09:03:45 | 36초 | 5번 | 1 (재부팅으로 다시 켜짐) | 없음 |
| prod | 09:03:19 → 09:03:57 | 38초 | 5번 | 1 (재부팅으로 다시 켜짐) | 없음 ✅ |

- 예전에는 이 30여 초 동안 nginx가 종료·재시작을 반복해 prod에서 경보가 울렸음. 이제는 기다렸다가 한 번에 시작
- 재시작 1회는 노드 재부팅으로 파드가 다시 켜진 것이라 오류가 아님 (경보 기준 5분에 3회 미만)

```bash
# 몇 초 기다렸는지
kubectl -n home-iot get pod -l app=web-nginx -o jsonpath='{.items[0].status.initContainerStatuses[0].state.terminated.startedAt}{" → "}{.items[0].status.initContainerStatuses[0].state.terminated.finishedAt}{"\n"}'
```

## 10. 배운 점

- 저절로 복구되는 문제에 계속 울리는 경보는 무시하게 됨 → **울리는 경보는 사람이 할 일이 있어야 함**
- 고치면 생기는 **새 구멍**까지 같이 봐야 함 (resolver → 502 숨음, initContainer → Init 멈춤)
- 서버 전체 재부팅 때는 모니터링도 같이 꺼짐 → 재부팅 직후 경보는 믿을 수 없음. **경보가 안 울렸다고 문제가 없던 게 아님** (dev 사례)
- 같은 일이 일어나도 모니터링에 1:1로 똑같이 찍히지는 않음 (30초마다 찍는 사진이라 몇 초 차이로 찍히기도, 안 찍히기도 함)
- 부팅 때 재시작이 반복되면 보통 probe 설정이 원인인 경우가 많음 (강사님) → probe부터 확인할 것. 이번에는 확인해 보니 nginx가 스스로 종료한 경우였음
- 첫 가설은 틀릴 수 있음 → 로그와 동작 원리로 다시 확인하고, **확인된 것과 추정을 나눠 기록**
- 새 경보를 만들기 전에 **기존 경보가 이미 막고 있는지** 먼저 확인
