# SonarQube (코드 품질·보안 검사)

소스 코드를 **돌리지 않고 읽어서** 버그, 보안 취약점, 정리가 필요한 코드를 찾습니다.
테스트가 "잘 돌아가나?"를 본다면, SonarQube는 "잘 돌아가는데 위험한 데는 없나?"를 봅니다.

## 파이프라인 어디에 있나

| 시점 | 검사 |
|---|---|
| PR (머지 전, GitHub) | 테스트, Trivy, YAML 형식 |
| 머지 후 (Jenkins, t1-ci) | 테스트 → **코드 검사(SonarQube)** → 빌드 → Trivy → 올리기 → 배포 PR |
| 클러스터 입구 | Kyverno |

- 서버는 **dev 클러스터**에, 검사(스캐너)는 **Jenkins 빌드 안**에서 돕니다.
- 품질 기준에 걸리면 빌드가 멈추고 **이미지도 안 만들어지고 배포도 안 됩니다.**
- PR 검사는 GitHub 서버에서 돌아서 사내망 SonarQube에 닿지 못합니다. 그래서 SonarQube는 **머지는 못 막고 배포를 막습니다.**

## 파일

| 파일 | 내용 |
|---|---|
| `sonarqube-dev.yaml` | Argo Application: SonarQube 차트 2026.6.1000, 무료판이라 실제로 도는 건 Community Build 26.12 (화면·상태 API 기준), 접속 IP 10.10.21.122 고정 |
| `values/sonarqube.yaml` | 설정: 무료판, 특권 초기화 끔, 디스크 5Gi, 메모리 줄임, passcode는 Secret에서 |
| `services/*/Jenkinsfile`, `web/Jenkinsfile` | "코드 검사" 단계 (서비스 7개) |

## 접속

서버는 `http://10.10.21.122:9000` (사내망)입니다. 내 PC는 bastion을 거쳐야 해서 터널을 엽니다.

```bash
ssh -N -L 9000:10.10.21.122:9000 t1-bastion   # 켜 둔 채로 브라우저에서 http://localhost:9000
```

Jenkins(t1-ci)는 사내망이라 터널 없이 바로 접속합니다.

## 처음 설치 (한 번만)

1) `ssh t1-dev-cp` 로 들어가서 네임스페이스와 passcode Secret을 먼저 만듭니다. 값은 Git에 남기지 않습니다. **한 줄씩** 입력합니다.

```bash
kubectl create namespace sonarqube
read -s -p "passcode: " SQ_PASS; echo
kubectl -n sonarqube create secret generic sonarqube-monitoring --from-literal=passcode="$SQ_PASS"
unset SQ_PASS
```

2) `exit` 로 나와서, **내 PC의 저장소 폴더에서** Argo 주문서를 넣습니다 (12/14에 실제로 넣은 방법, Kyverno·모니터링도 같음).

```bash
ssh t1-dev-cp 'kubectl apply -f -' < deploy/sonarqube/sonarqube-dev.yaml
ssh t1-dev-cp 'kubectl -n argocd get application sonarqube-dev; kubectl -n sonarqube get pods,pvc,svc'   # Synced / Healthy, 파드 1/1 까지 (처음 몇 분 걸림)
```

3) 첫 로그인 뒤 관리자 비밀번호를 바로 바꿉니다. 새 비밀번호는 DM으로만 공유합니다.

## Jenkins 연결

| 항목 | 값 |
|---|---|
| 토큰 | SonarQube `jenkins-ci` (Global Analysis Token = 검사용, 관리 권한 없음, 90일 → 2027년 3월 중순 만료) |
| Jenkins 비밀값 | `sonarqube-token` (Secret text) |
| 스캐너 | `sonarsource/sonar-scanner-cli:12.5.0.4351_8.5.0` (docker로 실행, 플러그인 없음) |
| 프로젝트 | `team01-<서비스>` 7개, 검사 전에 화면에서 미리 만듦 (공식 문서 권장) |

- 서버가 응답하지 않으면 ⚠️ 경고만 남기고 넘어갑니다 (검사 서버 장애로 배포까지 막히지 않게).
- 스캐너 작업 폴더는 `/usr/src/.scannerwork`(작업 공간 안)로 바꿨습니다. 이미지 기본 폴더는 1000번 사용자 전용인데 Jenkins는 109번이라 쓰기에 실패합니다.

**새 서비스를 추가할 때**: SonarQube에 `team01-<서비스>` 프로젝트 만들기 → 다른 서비스의 "코드 검사" 단계를 복사하고 이름·폴더만 바꾸기.

## 품질 기준 `team01` (기본값)

기본 제공 `Sonar way`를 복사해서 **커버리지 조건만** 뺐습니다. 모두 **새 코드**에만 적용됩니다.

| 조건 | 실패하면 |
|---|---|
| 새 코드의 문제 | 1개라도 있으면 |
| 새 보안 핫스팟 검토 | 100% 미만이면 (화면에서 사람이 검토해야 풀림) |
| 새 코드 중복 | 3% 넘으면 |

- **커버리지 80%를 뺀 이유**: 테스트 커버리지 보고서를 아직 SonarQube에 보내지 않아서 항상 0%로 나옵니다. 그대로 두면 새 코드가 늘어나는 순간 막힙니다.
- **기존 코드의 문제는 막지 않습니다.** 첫 검사 때 있던 문제는 남아 있어도 통과입니다.

## 왜 이렇게 했나 (근거)

| 결정 | 근거 |
|---|---|
| 서버를 CI가 아니라 dev 클러스터에 | t1-ci는 4GB·swap 없음. 서버만 대기 중에 약 2.6GB 사용 (설치 후 컨테이너 메모리 측정, 캐시 포함) |
| 특권 초기화 컨테이너 끔 | dev 워커 `vm.max_map_count` = 1048576 (필요 524288 이상)이라 필요 없음. 켜면 Kyverno 규칙에 걸림. 설치 후 Kyverno FAIL 0 |
| 검사는 한 번에 하나만 (`flock`) | 스캐너 1개가 t1-ci 메모리 최대 약 1.7GB 사용 (평소 남음 2.6GB → 검사 중 1.0GB). Jenkins는 빌드 2개까지 동시 실행 → 검사 2개가 겹치면 부족 |
| `flock`을 고른 이유 | Jenkins Lockable Resources 플러그인이 없어서 공용 Jenkins를 건드리지 않는 방법으로 |
| H2 내장 DB | 따로 DB를 두지 않음. 화면에 "평가용" 경고가 뜨는 것을 알고 선택 (확장·버전 업그레이드·DB 이전 불가) |

**flock 적용 후 측정**: 6개 서비스를 연달아 빌드했을 때 검사 바닥이 6번 모두 따로 찍힘, 최저 남음 822MB.

**병렬로 돌리려면** (계산): 평소 약 1.2GB + 검사 2개 약 3.4GB + 다른 단계 여유 → 서버 전체 6~8GB.
7개를 전부 동시에 돌리면 검사만 1.7GB × 7 = 약 13GB 이상. 지금은 속도보다 자원을 아끼는 쪽을 골랐고, 대가는 겹칠 때 뒤 빌드가 앞 검사(1개 약 35~40초)가 끝날 때까지 기다리는 것입니다.

**Trivy와 차이**: Trivy 서버는 t1-ci에 늘 떠 있는 컨테이너라 메모리가 평소 사용량에 이미 들어 있고, 빌드 때는 물어보기만 해서 거의 늘지 않습니다. SonarQube 스캐너는 빌드 때마다 새로 켜져서 그때마다 1.7GB가 늘었다 줄어듭니다.

## 차단 시험 (12/15)

sample에 어디에서도 부르지 않는 함수로 나쁜 코드를 넣고 막히는지 확인한 뒤 되돌렸습니다 (#238 → #239).

| 단계 | 결과 |
|---|---|
| PR 검사 (테스트, Trivy) | 통과 |
| 머지 후 코드 검사 | **실패** (`QUALITY GATE STATUS: FAILED`), 빌드·스캔·올리기·배포 PR 실행 안 됨 |

| 넣은 코드 | SonarQube |
|---|---|
| `eval(input)` (받은 글자를 그대로 실행) | 보안 High로 잡음 |
| 안 쓰는 변수 · 부르지 않는 함수 | 정리 필요(Maintainability) 1개로 잡음 |
| 비밀번호 하드코딩 `'admin1234'` | **못 잡음** → 비밀값은 전용 검사(예: gitleaks)가 따로 필요 |

## 검사로 찾은 것

| 서비스 | 내용 | 판단 |
|---|---|---|
| auth | 이메일 정규식 백트래킹. 회원가입이 255자 길이 검사보다 정규식을 먼저 돌려, 아주 긴 이메일 하나로 auth가 수 초 멈춤 (따로 재 본 node: 5만 자 3.7초, 9만 9천 자 13.4초) | SonarQube는 Reliability Medium이었지만, 로그인 없이 부르는 주소 + prod 파드 1개 + 게이트웨이 횟수 제한 없음 → **보안 문제(ReDoS)로 보고 수정** (#234, 길이 먼저 → 0ms) |
| web | 같은 이메일 정규식 2곳 | `'use client'` 화면이라 사용자 브라우저에서만 돎 → 서버 영향 없음 |
| web | 접근성 5개 (`div` 클릭, 입력칸 이름표) | 보안 아님, web 담당이 시간 날 때 |
| sample | Express 버전 헤더(X-Powered-By) 노출, Low | 다른 서비스는 `common`에서 이미 끔. dev 전용 견본이라 급하지 않음 |

같은 정규식이라도 **어디서 실행되느냐**(서버인지 브라우저인지)에 따라 위험도가 다릅니다. 도구 등급을 그대로 믿지 않고 우리 환경으로 다시 판단했습니다.

## 남은 것

- 테스트 커버리지 보고서 보내기 → 커버리지 조건 다시 켜기 (팀 결정 필요: 80% 못 넘는 서비스는 막힘)
- 비밀값 전용 검사(gitleaks)를 PR 검사에 추가 (차단 시험에서 SonarQube가 비밀번호를 못 잡음)
- 머지 전에 막기: 사내망 러너가 필요해서 보류 (보안·운영 부담)
- 토큰 만료(2027년 3월 중순) 전에 다시 발급
