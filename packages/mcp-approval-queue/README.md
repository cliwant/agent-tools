# @cliwant/mcp-approval-queue

> Human-in-the-loop approval queue for tool-using agents — exposed as a **Model Context Protocol** server. Drop-in compatible with Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline, and any other MCP-aware host.

[![Read in 한국어](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)
[![Read in 日本語](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## Why this exists

Every agent that touches the real world (sends an email, pushes a commit, files a tax return, charges a card) hits the same problem: some actions shouldn't go through without human review. Today every team rolls their own approval flow — a Slack-bot here, a Notion table there, an internal dashboard on top of Postgres.

`@cliwant/mcp-approval-queue` extracts that flow into a single MCP-native primitive. Agents enqueue actions; humans review them; agents pick up the verdict on the next turn — all over the same stdio JSON-RPC channel the host already speaks.

```
agent ─┬→ queue_for_approval({ kind, content, metadata, deadline })
       │       (returns an approval id)
       │
human ─┼─ get_pending() → review → approve(id) / reject(id) / modify(id, patch)
       │
agent ─┴→ wait_for_decision(id, 30) / get_decision(id)
            (long-polls or returns immediately if already settled)
```

The queue is per-topic (the same isolation primitive as `@cliwant/mcp-memory-tiers`) so a single host can serve multiple users / clients / projects without crossover.

## What you get

- **One stdio binary** (`mcp-approval-queue`) that any MCP host can launch.
- **Eight tools**: `queue_for_approval`, `get_pending`, `get_decision`, `approve`, `reject`, `modify`, `wait_for_decision`, `list_history`.
- **Two storage backends**: SQLite (zero-config default — `~/.cliwant/approvals.db`) and Postgres (recommended past ~10K items per topic, optional `pg` dependency).
- **Production-tested priority blend**: `deadline_proximity * 0.4 + severity * 0.35 + caller_weight * 0.25`. Caller can override by passing an explicit `priority`.
- **Strict topic isolation**: every API call requires a `topic`. Cross-topic reads are impossible by API construction.
- **Append-only audit trail**: every state transition (queued → approved / rejected / modified) is recorded in a per-topic `events` table with timestamps so a regulator can replay the full review history.

## Install

```bash
# Global install (Windows + macOS + Linux, Node 20+ required)
npm install -g @cliwant/mcp-approval-queue

# Or run with no install:
npx -y @cliwant/mcp-approval-queue
```

Then wire it into your MCP host. Examples below.

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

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

Each host has its own `mcpServers` block in their respective config. The `command` + `args` shape is identical.

## Tools

| Tool | Description |
|------|-------------|
| `queue_for_approval` | Agent enqueues an action with content + metadata. Returns the approval id and computed priority. |
| `get_pending` | Reviewer lists pending items in a topic, sorted by priority + deadline. |
| `get_decision` | Read the current state of an item by id. |
| `approve` | Mark an item approved. Optional reviewer note. Idempotent. |
| `reject` | Mark an item rejected. Optional reviewer note. Idempotent. |
| `modify` | Approve with an inline patch — the patch is shallow-merged into `content` and the item moves to `approved` with `was_modified: true`. |
| `wait_for_decision` | Long-poll up to N seconds for a decision (default 30, max 120). Returns immediately if already settled, with `timed_out: true` on timeout. |
| `list_history` | Paginated audit trail of decisions, optionally filtered by status / `since`. |

Full input schemas are advertised by the server via `tools/list` — your host renders them automatically.

### Tool input schemas

```jsonc
// queue_for_approval
{
  "topic":     "string",                        // required, scope key
  "kind":      "string",                        // required, e.g. "email_send"
  "title":     "string",                        // required, short label
  "content":   { /* arbitrary JSON */ },        // required
  "metadata":  { "severity": "high|medium|low", "caller_weight": 0..100 },
  "priority":  0..100,                          // optional override
  "deadline":  "2026-04-30T17:00:00Z"           // optional ISO 8601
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

## Workflow patterns

### Pattern 1 — agent-side wait-for-decision

The simplest flow. The agent enqueues an action, then blocks on the verdict via long-poll (so it doesn't have to schedule its own retry timer).

```
1. agent → queue_for_approval({
     topic:    "client/acme",
     kind:     "email_send",
     title:    "March close summary to Acme ops",
     content:  { to: "...", subject: "...", body: "..." },
     metadata: { severity: "medium", caller_weight: 70 },
     deadline: "2026-04-30T17:00:00Z"
   })
   ← { item: { id: "<uuid>", priority: 64, status: "pending", ... } }

2. agent → wait_for_decision({ topic: "client/acme", id: "<uuid>", timeout_seconds: 30 })
   ← (blocks up to 30 s)
   ← { item: { status: "approved" | "rejected" | "modified", ... }, timed_out: false }
```

If the human takes longer than the timeout, the call returns with `timed_out: true` and the original `pending` row — the agent can re-queue, escalate, or fall back to a default action.

### Pattern 2 — reviewer dashboard

The reviewer-side host (an inbox view, a Slack bot, a CLI like `/pending`) calls `get_pending` and renders verdicts.

```
1. reviewer → get_pending({ topic: "client/acme", limit: 32 })
   ← { items: [{ id, title, priority, deadline, content, ... }, ...] }

2. for each item the reviewer reads `content`, decides, and calls one of:
     approve({ topic, id, reviewer_note? })
     reject({ topic, id, reviewer_note? })
     modify({ topic, id, patch, reviewer_note? })  // approve + inline edit

3. The change wakes any agent currently blocked in wait_for_decision.
```

### Pattern 3 — modify (approve with edits)

The reviewer fixes a small thing and approves in one step. The agent picks up the modified content.

```
modify({
  topic: "client/acme",
  id:    "<uuid>",
  patch: { subject: "Reviewed: March close summary", priority: "high" },
  reviewer_note: "Tighter subject; flagged high so ops opens it first."
})
```

The patch is shallow-merged into `content` (top-level keys in `patch` overwrite top-level keys in `content`; nested objects are replaced wholesale, not deep-merged). The audit event records the patch verbatim, so a regulator can see exactly what the reviewer changed.

### Pattern 4 — auditing / replay

```
list_history({ topic: "client/acme", status_filter: ["approved","modified"], since: "2026-01-01" })
```

Returns the rows as-of right now. For the full transition log of a single item, call `get_decision` followed by inspecting the linked `events` (any host that embeds the server can call `store.listEvents(topic, id)` directly).

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `CLIWANT_STORE` | `sqlite` | `sqlite` or `postgres`. |
| `CLIWANT_APPROVAL_DB` | `~/.cliwant/approvals.db` | SQLite file path. |
| `DATABASE_URL` | — | Postgres connection string (postgres store only). |
| `CLIWANT_APPROVAL_SCHEMA` | `cliwant_approvals` | Postgres schema name. |

## Postgres setup

When you graduate from the SQLite default:

```bash
# Install the optional pg peer dependency in your host
npm install pg

CLIWANT_STORE=postgres \
DATABASE_URL=postgresql://user:pw@host:5432/db \
mcp-approval-queue
```

The schema is created automatically on startup (`autoMigrate=true` is the default). The server uses transactional `SELECT ... FOR UPDATE` on every state transition so concurrent reviewers can't double-approve the same item.

## Priority computation

Default blend (port of the production scoring used in [practiq.dev](https://practiq.dev)'s approval queue):

```
priority = clamp(0..100,
    deadline_proximity * 0.4
  + severity            * 0.35
  + caller_weight       * 0.25
)
```

- `deadline_proximity` — derived from `deadline` if present. Today / past-due = 100, two weeks out = 0. Linear interpolation between.
- `severity` — from metadata. Accepts `"high"` (80), `"medium"` (40), `"low"` (20), or a raw 0..100 number. Default 20 when omitted.
- `caller_weight` — from metadata. Raw 0..100. Default 50.

Pass an explicit `priority` to skip the computation entirely (e.g. when the host already has its own scorer). The value is clamped to `[0, 100]` and used as-is.

The same scorer is exported as `computePriority({ metadata, deadline })` for hosts that want to render priority hints in their UI without re-implementing the formula.

## Multi-language workflow phrases

The MCP server itself is language-agnostic — the tools accept any UTF-8 string. The companion skill (`cliwant-approval-queue` in the [grindworks skills](https://github.com/cliwant/agent-tools) repo) recognises the same trigger phrases in three languages:

| English | Korean | Japanese |
|---------|--------|----------|
| "queue this for review" | "이거 검토 큐에 올려줘" | "これを承認待ちにして" |
| "approve" | "승인" | "承認" |
| "reject" | "반려" | "却下" |
| "approve with edits" | "수정해서 승인" | "編集して承認" |
| "show pending" | "대기 항목 보여줘" | "保留中の項目を見せて" |
| "wait for the human" | "사람 결정 기다려" | "人間の判断を待つ" |

## Programmatic embedding (for custom hosts)

```ts
import {
  ApprovalQueueServer,
  SqliteStore,
} from "@cliwant/mcp-approval-queue";

const store = new SqliteStore({ filePath: "./local.db" });
const server = new ApprovalQueueServer({ store });
await server.connectStdio();
```

You can also import the store directly and skip MCP entirely if you just want the tested approval semantics inside your own backend.

## Verifying your install

```bash
# 1. Confirm the binary is on PATH
mcp-approval-queue --version  # prints the package version (Node prints it via npm)

# 2. Send a tools/list JSON-RPC over stdio
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | mcp-approval-queue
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

[cliwant](https://github.com/cliwant) — open-source primitives for AI-native applications.
