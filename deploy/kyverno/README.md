# Kyverno (정책 검사)

클러스터에 들어오는 설정(YAML)을 접수 단계에서 검사합니다. 지금은 **dev, Audit(기록만)** 입니다.

| 파일 | 내용 |
|---|---|
| `kyverno-dev.yaml` | Argo Application: Kyverno 본체 (차트 3.10.0 = v1.20.0) |
| `kyverno-policies-dev.yaml` | Argo Application: 공식 규칙 모음 (Pod Security Standards baseline 12개) |
| `values/kyverno.yaml` | 본체 설정: 시스템 네임스페이스 예외, 고장 시 통과 |
| `values/kyverno-policies.yaml` | 규칙 설정: baseline, Audit, 예외 네임스페이스 |

## 처음 설치 (dev cp, 한 번만)

```bash
kubectl apply -f deploy/kyverno/kyverno-dev.yaml
kubectl -n argocd get application kyverno-dev          # Synced / Healthy 까지 기다림
kubectl apply -f deploy/kyverno/kyverno-policies-dev.yaml
kubectl get validatingpolicy                            # 규칙 12개
```

## 보고서 보기

```bash
kubectl get policyreport -A
```

## 지울 때 주의

Kyverno는 실행 중에 접수 창구 설정(webhook)을 스스로 만들어서, 본체를 지워도 남을 수 있습니다.
남으면 파드 생성이 막힐 수 있으니 지운 뒤 꼭 확인합니다.

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations | grep -i kyverno
```

## 다음 단계

1. Audit 보고서로 위반 목록 확인 → 고칠지 예외로 둘지 팀과 결정
2. 규칙별로 Enforce 로 올림 (`values/kyverno-policies.yaml` 의 `validationFailureActionByPolicy`)
3. dev 에서 확인 후 prod
