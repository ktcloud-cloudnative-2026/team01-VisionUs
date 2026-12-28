# Kyverno (정책 검사)

클러스터에 들어오는 설정(YAML)을 접수 단계에서 검사합니다. 지금은 **dev·prod 모두 Enforce(막기)** 입니다. 위반이면 거절하고, Kyverno가 응답하지 못해도 차단(Fail)합니다.
두 곳 모두 Audit(기록만)로 시작해 보고서 FAIL 0 을 확인한 뒤 올렸습니다 (dev 12/18, prod 12/31).

| 파일 | 내용 |
|---|---|
| `kyverno-dev.yaml` | Argo Application: Kyverno 본체 (차트 3.10.0 = v1.20.0) |
| `kyverno-policies-dev.yaml` | Argo Application: 공식 규칙 모음 (Pod Security Standards baseline 12개) |
| `values/kyverno.yaml` | 본체 설정 (dev·prod 공용): 시스템 네임스페이스 예외, Fail 덮어쓰기 끔, 검사 담당 파드 2개 |
| `values/kyverno-policies.yaml` | 규칙 설정 (dev): baseline, Enforce, Fail, 예외 네임스페이스 |
| `kyverno-prod.yaml` | prod 본체 (dev와 같은 차트·설정 `values/kyverno.yaml`) |
| `kyverno-policies-prod.yaml` | prod 규칙 모음 |
| `values/kyverno-policies-prod.yaml` | 규칙 설정 (prod): dev와 같음 (baseline, Enforce, Fail, 예외) |

## 처음 설치 (dev cp, 한 번만)

```bash
kubectl apply -f deploy/kyverno/kyverno-dev.yaml
kubectl -n argocd get application kyverno-dev          # Synced / Healthy 까지 기다림
kubectl apply -f deploy/kyverno/kyverno-policies-dev.yaml
kubectl get validatingpolicy                            # 규칙 12개
```

## 처음 설치 (prod cp, 한 번만)

PR 머지 후, 내 컴퓨터의 최신 파일을 prod cp 로 넘겨서 apply 합니다 (공용 서버 폴더는 옛 버전일 수 있음).

```bash
git switch main && git pull
ssh t1-prod-cp 'kubectl apply -f -' < deploy/kyverno/kyverno-prod.yaml
ssh t1-prod-cp 'kubectl -n argocd get application kyverno-prod'      # Synced / Healthy 까지 기다림
ssh t1-prod-cp 'kubectl apply -f -' < deploy/kyverno/kyverno-policies-prod.yaml
ssh t1-prod-cp 'kubectl get validatingpolicy'                          # 규칙 12개
```

## 보고서 보기

```bash
kubectl get policyreport -A
```

## 배포가 막혔을 때

거절 메시지에 걸린 규칙 이름(예: `disallow-privileged-containers`)이 나옵니다. 메시지 그대로 DevSecOps 담당에게 주세요.
급하면 `values/kyverno-policies.yaml`(dev) 또는 `values/kyverno-policies-prod.yaml`(prod) 의 `validationFailureAction` 을 `Audit` 로 되돌리는 PR을 올립니다.
kubectl 로 규칙을 직접 고치면 Argo 가 다시 되돌리니 꼭 PR로 바꿉니다. 이미 떠 있는 파드에는 영향이 없습니다.

## Kyverno가 멈췄을 때

`failurePolicy: Fail` 이라 검사 담당(kyverno-admission-controller)이 응답하지 못하면, 예외가 아닌 네임스페이스의 새 파드 생성·재시작이 막힙니다.
kyverno 네임스페이스는 차트 기본값(`excludeKyvernoNamespace: true`)으로 검사에서 빠져 있어서, Kyverno 자신은 다시 뜰 수 있습니다.

```bash
kubectl -n kyverno get pods                     # 먼저 다시 뜨는지 확인
kubectl get validatingwebhookconfigurations | grep -i kyverno
```

오래 안 살아나면, Kyverno가 만든 webhook 설정을 지워 검사를 잠시 멈출 수 있습니다 (Kyverno가 다시 뜨면 스스로 다시 만듭니다). 팀에 알리고 진행합니다.

## 지울 때 주의

Kyverno는 실행 중에 접수 창구 설정(webhook)을 스스로 만들어서, 본체를 지워도 남을 수 있습니다.
남으면 파드 생성이 막힐 수 있으니 지운 뒤 꼭 확인합니다.

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations | grep -i kyverno
```

## 다음 단계

1. ~~Audit 보고서로 위반 목록 확인 → 예외 결정~~ (12/14, #222)
2. ~~Enforce 로 올림~~ (12/18, 12개 한 번에, #248)
3. ~~검사 담당 파드 2개로 늘리기~~ (Fail 이라 1개가 죽으면 막힘, dev·prod 같이)
4. ~~dev 에서 확인 후 prod (Audit 부터)~~ (12/24, #262)
5. ~~prod 보고서 FAIL 0 확인 → prod Enforce · Fail 로 올림~~ (12/31)
6. (개선 후보) monitoring 예외를 네임스페이스 대신 프로그램(라벨) 단위로 좁히기
