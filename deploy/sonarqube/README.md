# SonarQube (코드 품질·보안 검사)

소스 코드를 읽어서 버그, 보안 취약점, 냄새나는 코드를 찾습니다. 지금은 **dev 클러스터에 서버만** 둡니다.
검사는 Jenkins가 Trivy 옆 단계에서 요청합니다 (서버가 응답 없으면 경고만 하고 넘어감).

| 파일 | 내용 |
|---|---|
| `sonarqube-dev.yaml` | Argo Application: SonarQube 차트 2026.6.1000 (= 2026.6.0), 접속 IP 고정 |
| `values/sonarqube.yaml` | 설정: 무료판, 특권 초기화 끔, 디스크 5Gi, 메모리 줄임, passcode는 Secret에서 |

접속: `http://10.10.21.122:9000` (사내망)

## 처음 설치 (dev cp, 한 번만)

1) 네임스페이스와 passcode Secret을 먼저 만듭니다. 값은 Git에 남기지 않습니다.

```bash
kubectl create namespace sonarqube
read -s -p "passcode: " SQ_PASS; echo
kubectl -n sonarqube create secret generic sonarqube-monitoring --from-literal=passcode="$SQ_PASS"
unset SQ_PASS
```

2) Argo 주문서를 넣습니다.

```bash
kubectl apply -f deploy/sonarqube/sonarqube-dev.yaml
kubectl -n argocd get application sonarqube-dev      # Synced / Healthy 까지 기다림 (처음 몇 분 걸림)
kubectl -n sonarqube get pods,pvc,svc
```

3) 브라우저로 접속해 첫 로그인 뒤 관리자 비밀번호를 바로 바꿉니다. 새 비밀번호는 DM으로만 공유합니다.

## 왜 이렇게 했나

- **dev 클러스터 안**: CI 서버(t1-ci)는 메모리 4GB에 swap이 없어 부족, 외부 클라우드나 새 VM은 쓰지 않기로 함
- **특권 컨테이너 끔**: 차트 기본값은 노드 커널 값을 바꾸려고 privileged 컨테이너를 띄움. dev 워커는 이미 값이 충분해서 필요 없고, Kyverno 규칙에도 걸림
- **H2 내장 DB**: 따로 DB를 두지 않음. 시험·실습용으로는 충분, 운영용 아님

