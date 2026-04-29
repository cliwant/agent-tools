# @grindworks/mcp-memory-tiers

> 모든 LLM 에이전트를 위한 3-tier 영구 메모리 (digest / working-set / long-term vector) — **Model Context Protocol** 서버 형태로 노출. Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline 등 MCP를 지원하는 모든 호스트와 즉시 호환.

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![日本語で読む](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## 왜 만들었나

모든 코딩 / 채팅 / 에이전트 어시스턴트는 같은 회상 문제를 가집니다:

- 모델은 지난주에 결정한 것을 잊습니다.
- "API 키 명명 규칙이 뭐였더라?" — 매주 월요일마다 반복.
- 새 채팅 세션이 시작될 때마다 매번 처음부터 — 몇 시간 동안 컨벤션을 가르쳤어도.

`@grindworks/mcp-memory-tiers`는 MCP를 지원하는 모든 호스트에 안정적인 3-tier 영구 메모리를 제공합니다. 모델은 도구 호출로 사실을 저장하고, 필요할 때 다시 읽습니다 — 앱별 글루 코드가 필요 없습니다.

```
┌─────────────────────────────────────────────────────────┐
│  T1 digest        — 토픽별 단일 롤링 요약               │
│                     ("어디서 멈췄지?")                   │
├─────────────────────────────────────────────────────────┤
│  T2 working_set   — 최근 K개의 턴 / 분                  │
│                     ("방금 무슨 일이 있었지?")           │
├─────────────────────────────────────────────────────────┤
│  T3 long_term     — 전체 아카이브, 하이브리드 검색      │
│                     ("두 달 전에 X에 대해 얘기했어")    │
└─────────────────────────────────────────────────────────┘
```

## 제공 기능

- **Stdio 바이너리 1개** (`mcp-memory-tiers`) — 모든 MCP 호스트가 실행 가능.
- **8개 도구**: `store_context`, `retrieve_relevant`, `get_digest`, `set_active_digest`, `get_working_set`, `update_context`, `delete_context`, `get_context`.
- **2개 스토리지 백엔드**: SQLite (zero-config 기본값 — `~/.grindworks/memory.db`) 와 Postgres + pgvector (토픽당 ~10K 행 이상에서 권장).
- **임베딩 플러그**: 기본 no-op (키워드 전용 검색) + OpenAI 호환 프로바이더 (`text-embedding-3-small`).
- **엄격한 토픽 격리**: 모든 항목이 `topic` (사용자 ID, 클라이언트 ID, 프로젝트 ID, 세션 ID — 자유롭게)으로 분리. API 구조상 토픽 간 누설이 불가능.

## 설치

```bash
# 글로벌 설치 (Windows + macOS + Linux, Node 20 이상 필요)
npm install -g @grindworks/mcp-memory-tiers

# 또는 설치 없이 실행:
npx @grindworks/mcp-memory-tiers
```

그런 다음 MCP 호스트에 연결합니다. 예시:

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) 또는 `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "memory-tiers": {
      "command": "npx",
      "args": ["-y", "@grindworks/mcp-memory-tiers"],
      "env": {
        "GRINDWORKS_EMBEDDING": "openai",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.memory-tiers]
command = "npx"
args = ["-y", "@grindworks/mcp-memory-tiers"]
env = { GRINDWORKS_EMBEDDING = "openai", OPENAI_API_KEY = "sk-..." }
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "memory-tiers": {
      "command": "npx",
      "args": ["-y", "@grindworks/mcp-memory-tiers"]
    }
  }
}
```

## 도구 목록

| 도구 | 설명 |
|------|-------------|
| `store_context` | 사실 / 결정 / 선호도를 tier에 저장. |
| `retrieve_relevant` | 하이브리드 검색 (pinned → vector → keyword). |
| `get_digest` | 활성 롤링 요약 항목 조회. |
| `set_active_digest` | 다이제스트를 원자적으로 교체 (이전 것은 아카이브). |
| `get_working_set` | 최근 working_set 항목을 시간순으로 조회. |
| `update_context` | 기존 항목의 태그 / pinned / content 패치. |
| `delete_context` | ID로 항목 하드 삭제. |
| `get_context` | ID로 단일 항목 조회. |

전체 스키마는 서버가 `tools/list`로 노출 — 호스트가 자동으로 표시.

## 환경 변수

| 변수 | 기본값 | 설명 |
|------|---------|-------------|
| `GRINDWORKS_STORE` | `sqlite` | `sqlite` 또는 `postgres`. |
| `GRINDWORKS_MEMORY_DB` | `~/.grindworks/memory.db` | SQLite 파일 경로. |
| `DATABASE_URL` | — | Postgres 연결 문자열. |
| `GRINDWORKS_SCHEMA` | `grindworks_memory` | Postgres 스키마 이름. |
| `GRINDWORKS_EMBEDDING` | `null` | `null` (키워드만) 또는 `openai`. |
| `OPENAI_API_KEY` | — | embedding=`openai`일 때 필수. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenRouter / Together / self-hosted 오버라이드. |
| `GRINDWORKS_EMBED_DIMS` | `1024` | 임베딩 차원 (스토어 컬럼과 일치 필요). |

## 라이선스

MIT — [LICENSE](LICENSE) 참조.

## 만든 곳

[grindworks](https://github.com/grindworks-org) — AI-Native 애플리케이션을 위한 오픈소스 프리미티브.
