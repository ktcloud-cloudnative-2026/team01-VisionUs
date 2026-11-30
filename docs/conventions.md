# 공통 규칙

[← README](../README.md)

> 시작용 예시입니다. 팀에서 정한 내용으로 고치거나, 필요 없으면 지워도 됩니다.
>
> 외부 도구로 써도 됩니다(추천: [Notion](https://www.notion.so)). 그 경우 이 파일에는 링크와 한 줄 요약만 남깁니다.

## 1. Git 전략
- 저장소에는 main 보호(PR 필수, 승인은 선택)가 기본으로 걸려 있습니다. 팀에 맞게 바꿔도 됩니다
- 아래는 GitHub Flow를 쓸 때의 예입니다

| 항목 | 정할 것 | 예 |
|---|---|---|
| 브랜치 이름 | 이름 짓는 방식 | `feat/<이슈번호>-<내용>`, `docs/log-case-wording` |
| 커밋 메시지 | [Conventional Commits](https://www.conventionalcommits.org) | `feat: control 명령 API 받기 + 입력 검사 (#35)` |
| PR 크기 | PR 하나에 담을 범위 | 이슈 하나에 PR 하나 |
| 리뷰 | 누가 몇 명 승인하나 | 선택. 예: 남의 서비스를 고치면 그 담당자에게 리뷰 요청 |
| merge 방식 | Squash / Merge / Rebase 중 무엇 | Squash merge |
| 충돌 | 해결하는 방법 | main을 내 브랜치에 먼저 합침, `git pull origin main` |
| prod 배포 | 어떤 버전을 올리나 | dev에서 확인한 `sha-<커밋 7자리>` 이미지만, 사람이 PR로 ([태그 규칙](deploy-tags.md)) |

### 작업 순서 (예)
1. 이슈를 만든다 — [일감 양식](../.github/ISSUE_TEMPLATE/task.yml), 근거 요구사항과 완료 조건을 적음
2. Projects 보드에서 진행 중으로 옮긴다
3. 브랜치를 만든다 — `feat/<이슈번호>-<내용>`
4. PR을 연다 — 본문에 `Closes #<이슈번호>`
5. CI 통과 후 Squash merge (리뷰는 선택) → 이슈가 자동으로 닫히고 보드에서 완료로 이동

## 2. 코드 · 서비스 공통
| 항목 | 규칙 |
|---|---|
| 기술 스택 | [기술 스택](tech-stack.md) |
| 폴더 구조 | `services/<서비스>/` 아래 `src` · `test` · `Dockerfile` |
| 공통 API | `/healthz`(살아 있는지) · `/readyz`(요청 받을 준비) · `/metrics`, 포트 3000 (Node 서비스 5개 공통. 연습용 sample은 `/health`) |
| 환경변수 이름 | 5개 서비스 공통: `DB_HOST` · `DB_PORT` · `DB_USER` · `DB_PASSWORD` · `DB_NAME` · `DB_SCHEMA`(dev / prod) · `DB_POOL_MAX` · `MQTT_URL` · `MQTT_USERNAME` · `MQTT_PASSWORD` · `PORT` · `LOG_LEVEL`. 서비스별 값(auth의 `JWT_*`, control · telemetry의 `DEVICE_SERVICE_URL` 등)은 `deploy/` 의 서비스별 설정 참고 |
| 에러 · 로그 형식 | [API 명세 공통 규약](api-spec.md#2-공통-규약), [관측 설계](observability.md#3-로그-형식-모든-서비스-같게) |
| 작업 범위 | 내 서비스 폴더만 고침. 새 패키지는 PR에 이유 |

## 3. 비밀값 · 환경
- 비밀번호 · 토큰 · 키는 Git에 넣지 않습니다. 형식만 [.env.example](../.env.example)에
- 실제 값은 Kubernetes Secret으로 넣습니다
- 자원(requests/limits)은 서비스별 `deploy/base/<서비스>/` 의 배포 파일에 적습니다
