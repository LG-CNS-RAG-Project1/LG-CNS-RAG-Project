# Notion MCP 독립 PR 비교 파이프라인

기존 `PR Analysis`는 REST로 계속 운영한다. `PR Analysis MCP Pilot`는 공식 Notion 원격 MCP를 사용하는 별도 실행이며, 전용 DB·상태·자격증명만 사용한다. 운영 활성화는 기본으로 꺼져 있다.

## 무과금으로 결과 보기

```bash
make review-mcp-test
make review-mcp-demo
```

Node.js 24가 필요하며 별도 npm 패키지는 설치하지 않는다. 데모는 로컬 `HEAD`와 첫 부모 커밋의 실제 파일 변경을 읽고, 동일한 프로젝트 분석·렌더링 코드를 REST 저장기와 MCP 저장기로 각각 실행한다. GitHub 이벤트·CI 정보·Notion 응답은 합성 데이터이고 모델 호출은 0회다. 충돌과 CI는 미확인으로 표시한다. 코드에서 외부 `fetch`를 차단하고 실제 호출 횟수가 0인지 확인한다. git 이력이 얕아 부모가 없으면 로컬에 부모 커밋이 준비된 저장소에서 실행한다.

결과는 Git 제외 경로에 생성된다.

- `reports/mcp-demo/report.md`: 사람이 읽을 결과와 생성 보고서.
- `reports/mcp-demo/evidence.json`: 기준 커밋, 대상 파일, 보고서 지문, 보존·복구 검증 결과.

성과 기준은 동일한 입력에서 같은 보고서 생성, 10회 갱신 뒤 PR 페이지 1개 유지, 최초 그림·사람 메모·체크 속성 보존, 쓰기 응답 유실 후 재조회 복구다. 이 결과는 **오프라인 저장 계약 검증**이며, 공식 서버 접속 성공·실제 AI 품질·운영 성능 개선의 근거로 사용하지 않는다. 반복 실행 시간은 모의 서버 시간이므로 REST/MCP 네트워크 성능 비교에도 사용하지 않는다.

무과금 데모는 아래 클라우드 설정을 요구하지 않는다. 운영 준비는 별도 선택 작업이며, 클라우드 리소스·유료 Notion 기능·외부 모델의 무료 사용을 보장하지 않는다.

## 구성과 호출 계약

```text
기존: PR → scripts/review/analyze_pr.mjs → REST → 기존 Notion 영역
신설: PR → scripts/review_mcp/run.mjs → 공식 MCP → MCP 전용 영역
                                     └→ 기존 runPr/분석기/렌더러 재사용
```

`run.mjs`는 분석 모델과 MCP를 연결하는 오케스트레이터다. 모델은 도구를 호출하지 않고 정제한 PR 문맥으로 구조화 결과만 반환한다. Codex를 사용하는 경우에도 기존 도구 격리 정책과 자식 환경변수 허용 목록을 유지한다. 신설 실행의 모델 로그인은 `pr-analysis-mcp` 환경에 따로 등록해야 하며 기존 `pr-analysis`와 같은 회전 토큰을 복사하지 않는다.

| 기존 업무 계약 | MCP 도구·처리 |
|---|---|
| PR·카드·상태 행 조회 | `notion-query-data-sources`, rows 모드, 저장소·업무 키 필터 |
| 원문·속성·상위 경로 확인 | `notion-fetch` |
| 새 PR·상태·카드 기록 | `notion-create-pages`, 단일 페이지 생성 후 재조회 |
| 보고서·상태 변경 | `notion-update-page`, `update_content`의 단일 구간 교체 |
| 상태·카드 속성 변경 | `notion-update-page`, `update_properties` 후 재조회 |
| 비동기 기록 완료 확인 | `notion-get-async-task` |
| 연결 워크스페이스 확인 | `notion-get-self` |

프로토콜은 공식 문서의 `2026-07-28` 자체 완결 요청 형식을 사용한다. POST마다 프로토콜·메서드·도구명 헤더와 메타데이터를 보낸다. JSON/SSE 응답을 지원하며 목록은 커서를 끝까지 읽는다. 운영 REST URL이나 REST 토큰을 MCP 저장기에서 사용하지 않는다.

`inspect`는 필요한 도구의 입력·출력 스키마와 annotations 지문을 생성한다. 운영자는 실제 `tool-contract.json`과 위 매핑을 검토해야 한다. 현재 테스트의 도구 목록·응답은 합성 계약이며 공식 서버에서 수집된 스키마가 아니다. 실제 입력 필드·결과 형태가 구현과 다르면 `smoke`를 통과시키지 말고 해당 매핑과 테스트를 먼저 수정한다. 지원하지 않는 `x-mcp-header` 매핑은 중단한다.

## 클라우드 리소스 없이 실제 연결 검증

로컬 터미널에서 `node scripts/review_mcp/verify_connection.mjs <프로젝트_페이지_ID>`를 실행한다. 표시된 Notion OAuth 링크를 브라우저에서 열고 해당 프로젝트의 워크스페이스를 선택한다. 승인 권한은 해당 워크스페이스에서 로그인한 사용자의 Notion 권한을 따른다. 선택한 워크스페이스를 고정하려면 `NOTION_MCP_WORKSPACE_ID`도 지정한다.

스크립트는 공식 MCP로 프로젝트 페이지를 읽고, 별도의 비공개 시험 페이지에 임의 검증 문자열을 기록한다. 최초 기록과 수정된 기록을 각각 다시 읽어 확인하고 통과 시 `reports/mcp/connection.json`을 남긴다. 인증 토큰은 실행 중 메모리에만 둔다. 시험 페이지는 결과 확인용으로 남는다. GitHub Actions의 DB 읽기·쓰기는 아래 환경에서 별도로 검증한다.

## 운영 환경에서 실제 연결을 준비할 때

1. 기존 운영 영역 밖에 MCP 전용 루트 페이지를 만든다. 본문에 `IdeaLens MCP isolated workspace: OWNER/REPOSITORY`를 넣고 실제 저장소 이름으로 바꾼다.
2. 루트 아래 PR DB·카드 DB·메모리 페이지·시험 페이지를 만든다. 메모리 페이지 아래 상태 DB를 만든다. 각 DB는 데이터 소스를 하나만 소유해야 한다. 연결된 보기로 기존 DB를 재사용하지 않는다.
3. 시험 페이지 아래 별도의 PR DB·카드 DB·메모리 페이지를 만들고, 시험 메모리 아래 상태 DB를 만든다. smoke는 이 시험 DB만 사용한다.
4. GCP Secret Manager의 빈 전용 Secret과 GitHub OIDC 서비스 계정을 준비한다. OAuth 등록·토큰을 하나의 JSON 버전으로 저장하며 `mcp_current` 별칭으로 읽는다.
5. `scripts/review_mcp/.env.example`의 구성 식별자를 로컬 `.env`에 병합하고 `node --env-file=.env scripts/review_mcp/login.mjs`를 실행한다. 브라우저에서 Notion 승인을 완료하면 토큰을 Secret Manager에 직접 저장한다. 토큰을 터미널·파일·GitHub 변수에 붙여 넣지 않는다.
6. `inspect` → 계약 검토 → `smoke` 순서로 수행한다. 통과한 계약 해시를 검증 변수에 등록한 뒤 모델을 끈 수동 분석부터 시작한다.
7. 실제 적용은 전용 결과를 확인한 뒤 라벨 PR로 제한한다. 동일 조건의 실운영 연속 10회와 이벤트 시나리오를 확인해야 하며 오프라인 데모 10회로 이 조건을 대체하지 않는다.

현재 코드에는 Notion DB를 자동 생성하거나 기존 스키마를 수정하는 기능이 없다. 도구의 실제 생성 스키마와 권한을 확인하기 전 기존 영역에 쓰지 않기 위해, 운영자가 아래 스키마의 전용 DB를 먼저 준비한다.

### DB 스키마

모든 DB에는 `이름`(title), `MCP 키`(text), `저장소`(text)가 필요하다. 업무 키는 `pr:N`, `state:N`, `card:TAG`다. 상태 N=0은 해당 파이프라인 운영 상태다. 키는 사람이 변경하지 않는다.

- PR DB: 기존 `scripts/review/notion_store.mjs`의 `PR_DB_PROPERTIES`와 같은 이름·타입·select 옵션을 사용하고 `MCP 키`를 추가한다. 사람 관리 체크 속성은 신설 저장기가 덮어쓰지 않는다.
- 카드 DB: `CARD_DB_PROPERTIES`와 같은 속성을 준비하고 공통 title·키·저장소를 추가한다. 카드 속성의 리비전과 적용 기록을 유지한다.
- 상태 DB: 공통 세 속성만 필요하다. JSON은 본문의 여러 JSON 코드 블록으로 분할하고 체크섬으로 검증한다. 상태 원문은 350KB를 넘기면 생략하지 않고 중단한다.
- 시험 DB 세 개도 같은 스키마를 사용한다.

루트·DB·데이터 소스·행의 상위 경로를 조회해 영역을 검증한다. 보호할 기존 ID는 반드시 제공해야 한다. 운영자가 코드가 관리하는 구간의 마커를 지우면 자동으로 전체 페이지를 덮어쓰지 않고 중단한다.

### 설정

GitHub Environment 이름은 `pr-analysis-mcp`다. 환경의 배포 브랜치는 develop로 제한하고, OIDC Provider는 이 저장소의 숫자 repository/owner ID, 신뢰한 워크플로 경로, develop ref와 해당 environment subject를 제한한다. `pull_request_target`에서도 PR 코드는 checkout하거나 실행하지 않는다. 이 워크플로를 필수 병합 체크로 지정하지 않는다.

| 변수 | 용도 |
|---|---|
| `NOTION_MCP_ENABLED` | `true`일 때만 분석 실행. 기본 비활성 |
| `NOTION_MCP_LLM_ENABLED` | `true`일 때만 외부 분석 모델 호출. 기본 비활성 |
| `NOTION_MCP_WORKSPACE_ID` | 승인할 워크스페이스 UUID |
| `NOTION_MCP_ROOT_PAGE_ID` | 격리 마커를 둔 전용 루트 |
| `NOTION_MCP_PR_DATABASE_ID`, `NOTION_MCP_CARD_DATABASE_ID` | 독립 비교용 DB |
| `NOTION_MCP_MEMORY_PAGE_ID`, `NOTION_MCP_STATE_DATABASE_ID` | 독립 상태 저장 영역 |
| `NOTION_MCP_SANDBOX_PAGE_ID` | 실제 smoke의 상위 페이지 |
| `NOTION_MCP_SMOKE_PR_DATABASE_ID`, `NOTION_MCP_SMOKE_CARD_DATABASE_ID` | 시험용 DB |
| `NOTION_MCP_SMOKE_MEMORY_PAGE_ID`, `NOTION_MCP_SMOKE_STATE_DATABASE_ID` | 시험 상태 영역 |
| `NOTION_MCP_SECRET_RESOURCE` | `projects/PROJECT/secrets/SECRET` |
| `NOTION_MCP_WIF_PROVIDER` | GitHub OIDC Provider 전체 리소스 이름 |
| `NOTION_MCP_SERVICE_ACCOUNT` | 전용 GCP 서비스 계정 이메일 |
| `NOTION_MCP_CONTRACT_SHA256` | 검토한 공식 도구 계약의 해시 |
| `NOTION_MCP_VERIFIED_CONTRACT_SHA256` | 실제 smoke 통과 후 같은 해시를 등록 |
| 기존 `NOTION_*_ID` | 쓰기 금지 영역 확인용. PR·카드·메모리 ID를 포함해 최소 3개 필요 |
| `REVIEW_PROVIDER`, `REVIEW_MODEL`, `REVIEW_EFFORT_*`, `REVIEW_MAX_OUTPUT_TOKENS_*`, `REVIEW_INPUT_BUDGET_BYTES` | 기존과 같은 분석 조건. API 자격증명은 환경별로 별도 관리 |

`inspect`는 `reports/mcp/tool-contract.json`에 스키마를 남기고 로그에 해시를 표시한다. CI는 스키마 전체를 artifact로 올리지 않는다. 로컬 inspect로 검토하거나 신뢰한 환경에서 확인한다. 수동 작업은 develop에서만 실행하며, analyze는 수동 실행도 `mcp-pilot` 라벨과 같은 저장소 PR 조건을 요구한다.

Secret Manager 권한은 전용 Secret에 한정한다: `secretmanager.secrets.get`, `secretmanager.secrets.update`, `secretmanager.versions.access`, `secretmanager.versions.add`. IAM 바인딩은 최소 범위의 커스텀 역할을 사용하고 프로젝트 전체 Secret 관리 권한을 부여하지 않는다. 서비스 계정에 대한 `roles/iam.workloadIdentityUser`는 제한된 OIDC principal만 허용한다. gcloud는 승인된 로컬 계정 또는 workflow의 OIDC 자격증명을 사용한다.

GitHub Secrets는 모델을 사용할 때만 필요하다. API 경로는 `OPENAI_API_KEY`, Codex 경로는 독립 로그인 `CODEX_AUTH_JSON`과 해당 환경의 Secret만 갱신하는 `CODEX_AUTH_WRITE_TOKEN`이다. 클라우드 키 파일이나 Notion REST 토큰은 신설 워크플로에 전달하지 않는다. 모든 실행은 `pr-analysis-mcp` concurrency 그룹으로 직렬화한다.

## 장애·중복·편집 보존

- OAuth: 만료 5분 전에 갱신한다. ETag 조건부 갱신으로 `mcp_pending` 잠금을 얻은 뒤 refresh를 수행한다. 새 버전을 저장하고 `mcp_current` 별칭을 원자적으로 바꾼 뒤 토큰을 사용한다. addVersion만으로 CAS가 보장된다고 가정하지 않는다.
- 쓰기: `mcp_write_pending` 잠금을 Secret 메타데이터에 영속 기록한다. 생성·수정 뒤 재조회 검증까지 끝나야 잠금을 해제한다. 응답이 끊기면 같은 업무 키·관리 구간을 읽어 성공 여부를 확인하며, 미확정이면 다음 실행도 쓰기를 중단한다.
- 조회: 일시적인 네트워크·429·5xx만 최대 2회 재시도한다. 인증·권한·스키마 오류는 반복하지 않는다. 서버 대기 지시가 60초를 넘으면 실행을 중단한다.
- 보고서: `IdeaLens MCP REPORT BEGIN/END` 사이만 교체한다. 최초 그림과 사람 메모, 그 밖의 본문은 변경 전후 일치를 검증한다. 별도 보고서 지문으로 재실행 결과를 확인한다.
- 카드: 쓰기 직전 리비전·내용 재조회를 수행한다. MCP에 원자적 카드 CAS가 없으므로 사람의 동시 편집까지 완전히 차단하지는 못한다. 운영 중 카드 직접 편집은 자동 실행과 시간을 나누고 충돌 시 재검토한다.
- 잘린 결과: rows 모드에는 커서가 없으므로 `has_more=true`를 성공으로 처리하지 않는다. 현재 전체 카드 조회는 100행 이내이며 초과하면 중단한다. 잘린 페이지·알 수 없는 블록·부분 반영 경고도 중단한다.
- 기존 파이프라인이 내부적으로 경고 처리하는 저장 오류도 신설 실행에서는 실패로 집계한다. 조회가 실패한 상태로 모델을 호출하거나 후속 기록을 진행하지 않는다.

`mcp_pending`이 남으면 모든 실행을 중지하고 Secret의 현재 별칭·추가 버전·실행 로그를 확인한다. 이전 refresh 토큰을 반복 사용하지 않는다. 승인이 필요한 경우 운영자가 잠금을 정리한 뒤 로컬 login으로 재승인한다. `mcp_write_pending`은 대상 페이지의 실제 반영 상태와 업무 키 중복을 확인한 후에만 정리한다. 잠금을 시간 경과만으로 해제하지 않는다. 잠금에는 토큰이나 문서 원문이 아닌 임의 식별자만 들어간다.

중단은 신설 workflow 또는 `NOTION_MCP_ENABLED`를 끄면 된다. 기존 REST 실행은 계속 운영한다. MCP 실패를 REST 쓰기로 자동 재시도하지 않는다.

## 비교 결과 해석

`reports/mcp/comparison.json`은 PR·head·분석 설정·실제 모델 요청의 지문, 모델 사용량, MCP 요청·재시도·소요시간과 오류 분류를 담는다. 원문과 OAuth 토큰은 artifact로 내보내지 않는다.

```bash
# 기존 상태를 읽기만 하여 결과 지문을 내보낸다(연결 준비 후 선택 실행).
node --env-file=.env scripts/review_mcp/export_baseline.mjs reports/rest-baseline.json
node scripts/review_mcp/compare.mjs reports/rest-baseline.json reports/mcp/comparison.json
```

기존 REST 기록에는 정확한 모델 입력·전체 설정 지문이 없으므로 이 export만으로 통제된 성능 비교를 주장하지 않는다. `compare`는 입력·설정·head가 다르거나 빠져 있으면 `comparable=false`로 표시한다. 별도 모델 호출 간 출력 차이는 확률적 변동도 포함한다. 동일 입력의 저장 계약 비교는 오프라인 데모와 테스트에서 고정 입력으로 검증한다.

## 검증 및 아직 필요한 운영 증거

`node --test "scripts/**/*.test.mjs"`로 기존 자동화 회귀와 MCP 테스트를 함께 실행한다. MCP 테스트는 합성 JSON/SSE·OAuth·Secret Manager·Notion 서버를 사용한다. 실제 OAuth 승인, 공식 도구 계약 수집, 실제 DB smoke, PR 이벤트 연속 실행은 외부 연결을 준비한 뒤 별도로 수행해야 한다. 이 준비가 끝나기 전 검증 해시나 활성화 변수를 임의로 채우지 않는다.

공식 근거: [MCP 연결·OAuth·프로토콜](https://developers.notion.com/guides/mcp/build-mcp-client), [페이지 도구](https://developers.notion.com/guides/mcp/tools-pages-reference), [DB 도구와 rows 제한](https://developers.notion.com/guides/mcp/tools-databases-reference), [Secret Manager ETag](https://docs.cloud.google.com/secret-manager/docs/etags), [버전 별칭](https://docs.cloud.google.com/secret-manager/docs/assign-alias-to-secret-version).
