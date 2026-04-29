# @cliwant/mcp-approval-queue

> 도구를 사용하는 에이전트를 위한 휴먼-인-더-루프 승인 큐 — **Model Context Protocol** 서버 형태로 노출. Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline 등 MCP를 지원하는 모든 호스트와 즉시 호환.

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![日本語で読む](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## 왜 만들었나

실제 세상에 영향을 주는 모든 에이전트(이메일 발송, 커밋 푸시, 세금 신고, 카드 결제)는 같은 문제를 마주합니다 — 어떤 행동들은 사람의 검토 없이 진행되어선 안 됩니다. 오늘날 모든 팀이 자신만의 승인 흐름을 직접 만들고 있습니다 — 여기는 Slack 봇, 저기는 Notion 표, 그리고 Postgres 위에 올린 내부 대시보드.

`@cliwant/mcp-approval-queue`는 그 흐름을 단일 MCP-네이티브 프리미티브로 추출합니다. 에이전트가 행동을 큐에 넣고, 사람이 검토하고, 에이전트가 다음 턴에 결과를 가져갑니다 — 모두 호스트가 이미 사용 중인 stdio JSON-RPC 채널을 통해.

```
agent ─┬→ queue_for_approval({ kind, content, metadata, deadline })
       │       (승인 ID 반환)
       │
human ─┼─ get_pending() → 검토 → approve(id) / reject(id) / modify(id, patch)
       │
agent ─┴→ wait_for_decision(id, 30) / get_decision(id)
            (long-poll 또는 이미 결정 났으면 즉시 반환)
```

큐는 토픽별로 격리되어 있어서 (`@cliwant/mcp-memory-tiers`와 같은 격리 프리미티브) 단일 호스트가 여러 사용자 / 클라이언트 / 프로젝트에 교차 없이 서비스 가능.

## 제공 기능

- **Stdio 바이너리 1개** (`mcp-approval-queue`) — 모든 MCP 호스트가 실행 가능.
- **8개 도구**: `queue_for_approval`, `get_pending`, `get_decision`, `approve`, `reject`, `modify`, `wait_for_decision`, `list_history`.
- **2개 스토리지 백엔드**: SQLite (zero-config 기본값 — `~/.cliwant/approvals.db`)와 Postgres (토픽당 ~10K 항목 이상에서 권장, optional `pg` dependency).
- **프로덕션 검증된 우선순위 블렌드**: `deadline_proximity * 0.4 + severity * 0.35 + caller_weight * 0.25`. 호출자가 명시적 `priority`를 전달하면 컴퓨테이션이 스킵.
- **엄격한 토픽 격리**: 모든 API 호출에 `topic` 필수. API 구조상 토픽 간 누설 불가능.
- **Append-only 감사 추적**: 모든 상태 전이(queued → approved / rejected / modified)가 토픽별 `events` 테이블에 타임스탬프와 함께 기록되어 규제 당국이 전체 검토 이력을 재생할 수 있음.

## 설치

```bash
# 글로벌 설치 (Windows + macOS + Linux, Node 20 이상 필요)
npm install -g @cliwant/mcp-approval-queue

# 또는 설치 없이 실행:
npx -y @cliwant/mcp-approval-queue
```

그런 다음 MCP 호스트에 연결합니다. 예시:

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) 또는 `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "approval-queue": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-approval-queue"]
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.approval-queue]
command = "npx"
args = ["-y", "@cliwant/mcp-approval-queue"]
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "approval-queue": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-approval-queue"]
    }
  }
}
```

### Cursor / Cline / Continue

각 호스트는 자체 `mcpServers` 블록을 가집니다. `command` + `args` 형태는 동일.

## 도구 목록

| 도구 | 설명 |
|------|-------------|
| `queue_for_approval` | 에이전트가 content + metadata와 함께 행동을 큐에 등록. 승인 ID와 계산된 우선순위 반환. |
| `get_pending` | 검토자가 토픽 내 대기 항목을 우선순위 + 마감일로 정렬해서 조회. |
| `get_decision` | ID로 항목의 현재 상태 조회. |
| `approve` | 항목을 승인 상태로 표시. 검토 노트 옵션. 멱등. |
| `reject` | 항목을 반려 상태로 표시. 검토 노트 옵션. 멱등. |
| `modify` | 인라인 패치와 함께 승인 — 패치가 `content`에 shallow-merge되고 항목이 `was_modified: true`로 `approved` 이동. |
| `wait_for_decision` | N초 동안 결정 대기 (기본 30초, 최대 120초). 이미 결정 났으면 즉시 반환, 타임아웃 시 `timed_out: true`. |
| `list_history` | 결정의 페이지네이션된 감사 추적, status / `since` 필터 가능. |

전체 input 스키마는 서버가 `tools/list`로 노출 — 호스트가 자동으로 표시.

### 도구 입력 스키마

```jsonc
// queue_for_approval
{
  "topic":     "string",                        // 필수, scope key
  "kind":      "string",                        // 필수, 예: "email_send"
  "title":     "string",                        // 필수, 짧은 라벨
  "content":   { /* 임의 JSON */ },             // 필수
  "metadata":  { "severity": "high|medium|low", "caller_weight": 0..100 },
  "priority":  0..100,                          // 선택, 오버라이드
  "deadline":  "2026-04-30T17:00:00Z"           // 선택, ISO 8601
}

// get_pending
{ "topic": "string", "limit": 1..200, "kind_filter": ["string"] }

// get_decision / approve / reject
{ "topic": "string", "id": "string", "reviewer_note": "string" }

// modify
{ "topic": "string", "id": "string", "patch": { /* JSON */ }, "reviewer_note": "string" }

// wait_for_decision
{ "topic": "string", "id": "string", "timeout_seconds": 1..120 }

// list_history
{
  "topic": "string",
  "status_filter": ["pending"|"approved"|"rejected"|"modified"],
  "since":  "2026-04-01T00:00:00Z",
  "limit":  1..500,
  "offset": 0+
}
```

## 워크플로우 패턴

### 패턴 1 — 에이전트 측 wait-for-decision

가장 단순한 흐름. 에이전트가 행동을 큐에 등록하고, long-poll로 결과를 기다림 (자체 재시도 타이머 필요 없음).

```
1. agent → queue_for_approval({
     topic:    "client/acme",
     kind:     "email_send",
     title:    "Acme ops에 3월 마감 요약",
     content:  { to: "...", subject: "...", body: "..." },
     metadata: { severity: "medium", caller_weight: 70 },
     deadline: "2026-04-30T17:00:00Z"
   })
   ← { item: { id: "<uuid>", priority: 64, status: "pending", ... } }

2. agent → wait_for_decision({ topic: "client/acme", id: "<uuid>", timeout_seconds: 30 })
   ← (최대 30초 블록)
   ← { item: { status: "approved" | "rejected" | "modified", ... }, timed_out: false }
```

사람이 타임아웃보다 오래 걸리면, 호출은 `timed_out: true`와 원래 `pending` 행을 반환 — 에이전트는 재큐, 에스컬레이션, 또는 기본 액션으로 폴백 가능.

### 패턴 2 — 검토자 대시보드

검토자 측 호스트(인박스 뷰, Slack 봇, `/pending` 같은 CLI)가 `get_pending`을 호출하고 결정을 렌더링.

```
1. reviewer → get_pending({ topic: "client/acme", limit: 32 })
   ← { items: [{ id, title, priority, deadline, content, ... }, ...] }

2. 각 항목에서 검토자가 `content`를 읽고 결정 후 다음 중 하나를 호출:
     approve({ topic, id, reviewer_note? })
     reject({ topic, id, reviewer_note? })
     modify({ topic, id, patch, reviewer_note? })  // 인라인 수정 + 승인

3. 변경이 wait_for_decision으로 블록된 에이전트를 깨움.
```

### 패턴 3 — modify (수정과 함께 승인)

검토자가 작은 부분을 고치고 한 번에 승인. 에이전트가 수정된 content를 픽업.

```
modify({
  topic: "client/acme",
  id:    "<uuid>",
  patch: { subject: "검토 완료: 3월 마감 요약", priority: "high" },
  reviewer_note: "제목을 더 긴급하게; ops가 먼저 열도록 high 플래그."
})
```

패치는 `content`에 shallow-merge (top-level 키가 덮어쓰기; nested 객체는 깊이 머지가 아니라 통째 교체). 감사 이벤트가 패치를 그대로 기록 — 검토자가 정확히 무엇을 변경했는지 규제 당국이 확인 가능.

### 패턴 4 — 감사 / 재생

```
list_history({ topic: "client/acme", status_filter: ["approved","modified"], since: "2026-01-01" })
```

지금 시점의 행을 반환합니다. 단일 항목의 전체 전이 로그는 `get_decision` 후 연결된 `events`를 검사 (서버를 임베드한 호스트는 `store.listEvents(topic, id)`를 직접 호출 가능).

## 환경 변수

| 변수 | 기본값 | 설명 |
|---------|---------|-------------|
| `CLIWANT_STORE` | `sqlite` | `sqlite` 또는 `postgres`. |
| `CLIWANT_APPROVAL_DB` | `~/.cliwant/approvals.db` | SQLite 파일 경로. |
| `DATABASE_URL` | — | Postgres 연결 문자열. |
| `CLIWANT_APPROVAL_SCHEMA` | `cliwant_approvals` | Postgres 스키마 이름. |

## Postgres 설정

SQLite 기본값에서 졸업할 때:

```bash
# 호스트에 optional pg peer dependency 설치
npm install pg

CLIWANT_STORE=postgres \
DATABASE_URL=postgresql://user:pw@host:5432/db \
mcp-approval-queue
```

스키마는 시작 시 자동 생성 (`autoMigrate=true`이 기본값). 서버가 모든 상태 전이에서 transactional `SELECT ... FOR UPDATE`를 사용 — 동시 검토자가 같은 항목을 더블 승인할 수 없음.

## 우선순위 계산

기본 블렌드 ([practiq.dev](https://practiq.dev) 승인 큐의 프로덕션 스코어링 포팅):

```
priority = clamp(0..100,
    deadline_proximity * 0.4
  + severity            * 0.35
  + caller_weight       * 0.25
)
```

- `deadline_proximity` — `deadline`이 있을 때 도출. 오늘 / 마감 초과 = 100, 14일 후 = 0. 사이는 선형 보간.
- `severity` — metadata에서. `"high"` (80), `"medium"` (40), `"low"` (20) 또는 raw 0..100 숫자 허용. 생략 시 기본 20.
- `caller_weight` — metadata에서. Raw 0..100. 기본 50.

명시적 `priority`를 전달하면 컴퓨테이션 전체를 스킵 (호스트가 자체 스코어러를 가졌을 때). 값은 `[0, 100]`로 클램프되어 그대로 사용.

같은 스코어러가 `computePriority({ metadata, deadline })`로 export되어 호스트가 UI에서 우선순위 힌트를 렌더링할 때 공식을 다시 구현하지 않아도 됨.

## 다국어 워크플로우 표현

MCP 서버 자체는 언어 agnostic — 도구는 모든 UTF-8 문자열을 받음. 컴패니언 스킬 (`cliwant-approval-queue`, [grindworks skills](https://github.com/cliwant/agent-tools) 레포에 있음)이 같은 트리거 표현을 3개 언어에서 인식:

| English | Korean | Japanese |
|---------|--------|----------|
| "queue this for review" | "이거 검토 큐에 올려줘" | "これを承認待ちにして" |
| "approve" | "승인" | "承認" |
| "reject" | "반려" | "却下" |
| "approve with edits" | "수정해서 승인" | "編集して承認" |
| "show pending" | "대기 항목 보여줘" | "保留中の項目を見せて" |
| "wait for the human" | "사람 결정 기다려" | "人間の判断を待つ" |

## 프로그래밍 임베딩 (커스텀 호스트용)

```ts
import {
  ApprovalQueueServer,
  SqliteStore,
} from "@cliwant/mcp-approval-queue";

const store = new SqliteStore({ filePath: "./local.db" });
const server = new ApprovalQueueServer({ store });
await server.connectStdio();
```

스토어를 직접 import해서 MCP를 완전히 스킵하고 자체 백엔드 안에서 검증된 승인 시맨틱만 사용도 가능.

## 설치 검증

```bash
# 1. 바이너리가 PATH에 있는지 확인
mcp-approval-queue --version

# 2. stdio로 tools/list JSON-RPC 전송
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | mcp-approval-queue
```

## 호환성

| 호스트 | 검증 | 비고 |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | All platforms |
| Codex CLI | ✅ | config.toml의 `mcp_servers` |
| Gemini CLI | ✅ | settings.json의 `mcpServers` |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers 설정 |
| Continue.dev | ✅ | mcpServers 설정 |

## 상태

**v0.1** — public preview. MCP 도구 surface와 스토리지 스키마는 안정; SQLite 기본값이 권장 시작 백엔드. [CHANGELOG](CHANGELOG.md) 참조.

## 라이선스

MIT — [LICENSE](LICENSE) 참조.

## 만든 곳

[cliwant](https://github.com/cliwant) — AI-Native 애플리케이션을 위한 오픈소스 프리미티브.
