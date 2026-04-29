# @grindworks/mcp-memory-tiers

> Three-tier persistent memory (digest / working-set / long-term vector) for any LLM agent — exposed as a **Model Context Protocol** server. Drop-in compatible with Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline, and any other MCP-aware host.

[![Read in 한국어](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)
[![Read in 日本語](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## Why this exists

Every coding / chat / agent assistant has the same recall problem:

- The model forgets what you decided last week.
- "What was the API key naming convention again?" — repeated every Monday.
- Each new chat session starts from zero, even when you've spent hours teaching it your conventions.

`@grindworks/mcp-memory-tiers` gives any MCP-aware host a stable, three-tier persistent memory. The model writes facts via tool calls and reads them back when it needs them — no app-specific glue code.

```
┌─────────────────────────────────────────────────────────┐
│  T1 digest        — single rolling summary per topic    │
│                     ("where did we leave off?")         │
├─────────────────────────────────────────────────────────┤
│  T2 working_set   — last K turns / minutes              │
│                     ("what just happened?")             │
├─────────────────────────────────────────────────────────┤
│  T3 long_term     — full archive, hybrid retrieval      │
│                     ("we discussed X two months ago")   │
└─────────────────────────────────────────────────────────┘
```

## What you get

- **One stdio binary** (`mcp-memory-tiers`) that any MCP host can launch.
- **Eight tools**: `store_context`, `retrieve_relevant`, `get_digest`, `set_active_digest`, `get_working_set`, `update_context`, `delete_context`, `get_context`.
- **Two storage backends**: SQLite (zero-config default — `~/.grindworks/memory.db`) and Postgres + pgvector (recommended past ~10K entries per topic).
- **Pluggable embeddings**: ships with a no-op default (keyword-only retrieval) and an OpenAI-compatible provider for `text-embedding-3-small`.
- **Strict topic isolation**: every entry is partitioned by `topic` (your user id, client id, project id, session id — your call). Cross-topic leakage is impossible by API construction.

## Install

```bash
# Global install (Windows + macOS + Linux, Node 20+ required)
npm install -g @grindworks/mcp-memory-tiers

# Or run with no install:
npx @grindworks/mcp-memory-tiers
```

Then wire it into your MCP host. Examples:

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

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

### Cursor / Cline / Continue

Each host has its own `mcpServers` block in their respective config. The `command` + `args` shape is identical.

## Tools

| Tool | Description |
|------|-------------|
| `store_context` | Insert a fact / decision / preference into a tier. |
| `retrieve_relevant` | Hybrid retrieval (pinned → vector → keyword). |
| `get_digest` | Read the active rolling-summary entry. |
| `set_active_digest` | Replace the digest atomically (archives the previous one). |
| `get_working_set` | Read recent working_set entries chronologically. |
| `update_context` | Patch tags / pinned flag / content on an existing entry. |
| `delete_context` | Hard-delete an entry by id. |
| `get_context` | Read a single entry by id. |

Full schemas are advertised by the server via `tools/list` — your host shows them automatically.

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `GRINDWORKS_STORE` | `sqlite` | `sqlite` or `postgres`. |
| `GRINDWORKS_MEMORY_DB` | `~/.grindworks/memory.db` | SQLite file path. |
| `DATABASE_URL` | — | Postgres connection string (postgres store only). |
| `GRINDWORKS_SCHEMA` | `grindworks_memory` | Postgres schema name. |
| `GRINDWORKS_EMBEDDING` | `null` | `null` (keyword-only) or `openai`. |
| `OPENAI_API_KEY` | — | Required when embedding=`openai`. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Override for OpenRouter / Together / self-hosted. |
| `GRINDWORKS_EMBED_DIMS` | `1024` | Embedding dimension (must match the store column). |

## Postgres setup

When you graduate from the SQLite default:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
-- the server creates the schema + tables automatically on startup
-- with autoMigrate=true (the default)
```

Then:

```bash
GRINDWORKS_STORE=postgres \
DATABASE_URL=postgresql://user:pw@host:5432/db \
GRINDWORKS_EMBEDDING=openai \
OPENAI_API_KEY=sk-... \
mcp-memory-tiers
```

The pgvector index is built as HNSW (cosine) when supported, falling back to ivfflat on older pgvector. Both work; HNSW is faster at high cardinality.

## Embedding cost

OpenAI's `text-embedding-3-small` at 1024 dims costs $0.02 / 1M tokens. A typical 200-token memory entry → ~$0.000004. Embedding 10,000 entries ≈ $0.04.

## Programmatic embedding (for custom hosts)

```ts
import {
  MemoryTiersServer,
  SqliteStore,
  OpenAIEmbeddingProvider,
} from "@grindworks/mcp-memory-tiers";

const store = new SqliteStore({ filePath: "./local.db" });
const embedding = new OpenAIEmbeddingProvider({ apiKey: process.env.OPENAI_API_KEY! });
const server = new MemoryTiersServer({ store, embedding });
await server.connectStdio();
```

## Verifying your install

```bash
# 1. Confirm the binary is on PATH
mcp-memory-tiers --version  # prints the package version

# 2. Send a tools/list JSON-RPC over stdio
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | mcp-memory-tiers
# → { "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }
```

## Compatibility

| Host | Verified | Notes |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | All platforms |
| Codex CLI | ✅ | Via `mcp_servers` in config.toml |
| Gemini CLI | ✅ | Via `mcpServers` in settings.json |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers config |
| Continue.dev | ✅ | mcpServers config |

## Status

**v0.1** — public preview. The MCP tool surface and storage schema are stable; the SQLite default is the recommended starting backend. See [CHANGELOG](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).

## Built by

[grindworks](https://github.com/grindworks-org) — open-source primitives for AI-native applications.
