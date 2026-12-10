# Trivy 서버 모드 (t1-ci)

[← 파이프라인 가이드](../../docs/pipeline-guide.md)

## 왜

| 시기 | 방식 | 문제 |
|---|---|---|
| ~11/19 | 모든 Jenkins 작업이 Trivy 사전(DB) 하나를 같이 씀 | 여러 빌드가 **동시에 사전을 갱신**하다 파일이 깨짐 (sample 빌드 `SIGBUS`, [에러 로그 사례 2](../../docs/log-case.md)) |
| 11/19~12/10 | 작업마다 사전을 따로 둠 (`$JENKINS_HOME/.trivy-<작업>`) | 같은 사전이 **7벌** (1.9GB × 7 ≈ 13GB) → 12/9 t1-ci 디스크 **94%** |
| 12/10~ | **Trivy 서버 모드**: 사전은 서버 컨테이너 하나만 갖고 스스로 갱신, 빌드는 물어보기만 함 | - |

비교한 방법: 사전 한 벌 + 갱신할 때만 잠금(`flock`) / 검사를 한 번에 하나씩 / **서버 모드** / Harbor / 디스크 증설.
서버 모드를 고른 이유: 사전이 한 곳에만 있어 동시 갱신 충돌이 없고, 빌드끼리 동시에 검사할 수 있음. 서버는 Jenkins와 같은 t1-ci에 있어 서버가 죽는 위험이 새로 늘지 않음 (t1-ci가 죽으면 Jenkins도 멈춤).
Harbor는 t1-ci 사양(CPU 2, 메모리 3.8GB, 스왑 없음)이 Harbor 최소 사양과 비슷해 함께 운영할 수 없어 제외.

## 구성

```
Jenkins 빌드 (t1-ci)                     trivy-server 컨테이너 (t1-ci)
trivy image --server http://127.0.0.1:4954 ──▶ 사전(DB) 한 벌, 스스로 갱신
  └ 이미지 안 패키지 목록만 만들어 보냄         └ 사전에서 찾아 결과 돌려줌
```

- 버전: 서버 이미지 `aquasec/trivy:0.76.2` = t1-ci에 설치된 trivy 0.76.2. **한쪽만 올리면 통신이 안 될 수 있음** → 같이 올린다
- 접속: `127.0.0.1:4954` (t1-ci 안에서만)
- 메모리: 상한 1500MB. 12/10 시험에서 실제 사용(anon) 약 46MB, 나머지는 사전 파일 캐시(필요하면 리눅스가 비움). OOM 0회
- 빌드 쪽 `--cache-dir "$JENKINS_HOME/.trivy-$JOB_NAME"` 는 그대로 둠: 이미지 분석 캐시(작음)만 작업별로 남고, 사전은 받지 않음

## 운영 명령 (t1-ci)

```bash
# 켜기 / 설정 바꾼 뒤 다시 맞추기 (여러 번 실행해도 결과 같음)
docker compose -f ci/trivy-server/compose.yaml up -d

# 상태 · 로그
docker ps --filter name=trivy-server
docker logs --tail 20 trivy-server

# 동작 확인 (결과가 나오면 정상)
trivy image --server http://127.0.0.1:4954 -q --severity CRITICAL alpine:3.24

# 메모리 (anon = 실제 사용, file = 사전 파일 캐시, oom_kill = 메모리 부족으로 죽은 횟수)
ID=$(docker inspect -f '{{.Id}}' trivy-server)
D=$(dirname "$(find /sys/fs/cgroup -path "*$ID*" -name memory.peak | head -1)")
grep -E '^(anon|file) ' "$D/memory.stat"; grep oom_kill "$D/memory.events"

# 끄기 · 완전히 지우기
docker compose -f ci/trivy-server/compose.yaml down          # 사전은 남김
docker compose -f ci/trivy-server/compose.yaml down -v       # 사전까지 지움
```

## 서버가 죽으면

빌드의 스캔 단계가 실패해 **이미지를 올리지 않음** (검사를 건너뛰고 올리는 일은 없음). `restart: unless-stopped` 라 보통 스스로 다시 켜지고, 안 되면 위 `up -d` 로 켬.
