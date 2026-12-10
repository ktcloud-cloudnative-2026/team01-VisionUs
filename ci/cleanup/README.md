# t1-ci Docker 정기 청소

[← 파이프라인 가이드](../../docs/pipeline-guide.md) · [Trivy 서버](../trivy-server/README.md)

## 왜

빌드할 때마다 이미지와 빌드 캐시가 t1-ci에 쌓이고, 지우는 작업(담당)이 없었다.
12/10 기준 서비스 이미지 74개(4.1GB) + 빌드 캐시 5.2GB. 같은 날 빌드 7개가 몰리자 디스크 49% → 58%.
(12/9~10 디스크 94% → 100%의 다른 원인이었던 Trivy 사전 7벌은 [Trivy 서버 모드](../trivy-server/README.md)로 해결)

## 무엇을 · 언제

Jenkins 작업 `docker-cleanup` (이 폴더의 `Jenkinsfile`), **평일 점심 1시대** 자동 실행 (t1-ci는 밤에 꺼져서 새벽 예약은 돌지 않음. 점심엔 빌드가 거의 없음). Jenkins에서 **지금 빌드**로 바로 돌릴 수도 있음.

| 대상 | 기준 | 이유 |
|---|---|---|
| 이미지 | **72시간 지났고** 안 쓰는 것 지움 | 모두 GHCR에 있음. 되돌릴 때 쓸 최근 이미지는 남김. 돌고 있는 컨테이너(trivy-server)의 이미지는 안 지움 |
| 빌드 캐시 | **5GB까지만** 남김 (`--max-used-space`) | 캐시는 다음 빌드를 빠르게 함. 최근에 쓴 것부터 남음 |
| 디스크 검사 | 청소 후 **80% 이상**이면 실패 → 디스코드 알림 | 정식 디스크 경보는 관측 담당이 따로 준비 중. 그 전까지의 안전장치 |

기준값은 `Jenkinsfile` 의 `environment` 에서 바꾼다. 디스크 예산(29GB): 기본 약 6GB + Trivy 사전 2GB + 이미지 약 2GB + 빌드 캐시 5GB ≈ 15GB(52%), 동시 빌드 여유 10GB 이상.

## 알아 둘 것

- `--filter until=72h` 는 이미지를 **만든 시각** 기준이라, 테스트에 쓰는 `node:24-alpine` 같은 공식 이미지는 매일 지워지고 다음 빌드 때 다시 받는다 (약 250MB, 몇 초)
- 확인한 Docker 버전: 29.8.1 (`docker builder prune` 의 `--max-used-space` 지원)

## 처음 한 번: Jenkins 작업 만들기

새로운 Item → 이름 `docker-cleanup` → **Pipeline** → Definition **Pipeline script from SCM** → Git, 저장소 주소와 자격 증명은 다른 서비스 작업과 같게 → Branch `*/main` → Script Path `ci/cleanup/Jenkinsfile` → 저장 → **지금 빌드** 한 번 (예약은 첫 실행 뒤부터 적용됨)
