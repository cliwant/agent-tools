# Changelog

All notable changes to `@cliwant/mcp-approval-queue` are documented here.

## 0.1.0 — 2026-04-29

Initial public release.

- Eight MCP tools: `queue_for_approval`, `get_pending`, `get_decision`,
  `approve`, `reject`, `modify`, `wait_for_decision`, `list_history`.
- Two storage backends: SQLite (zero-config default at `~/.cliwant/approvals.db`)
  and Postgres (optional, via `pg` peer dependency, schema `cliwant_approvals`).
- Strict topic isolation — every API call requires a `topic` and cross-topic
  reads are impossible by construction.
- Priority computation blends deadline proximity, severity, and caller weight
  (port of the production scoring used in practiq.dev). Caller can override
  by passing an explicit `priority`.
- `wait_for_decision` long-polls up to 120 seconds for a settled state and
  returns the current pending row with `timed_out: true` if no decision was
  recorded in time. SQLite uses 200 ms short-poll loops; Postgres uses
  `LISTEN/NOTIFY` on the `cliwant_approvals` channel and falls back to
  short-poll if the listener fails to attach.
- Audit trail: every state transition (`queued`, `approved`, `rejected`,
  `modified`) is appended to a per-topic `events` table with timestamps so a
  regulator can replay the full review history.
- TypeScript strict mode, no `any`, ESM, Node 20+.
