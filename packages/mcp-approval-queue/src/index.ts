/**
 * @cliwant/mcp-approval-queue
 *
 * Public entry point. The package exports two surfaces:
 *
 *   1. A ready-to-run MCP server (`./bin/mcp-approval-queue.mjs`) that
 *      speaks the official Model Context Protocol over stdio. Claude
 *      Code, Codex, Gemini CLI, and any other MCP-aware host can wire
 *      it up via their `mcpServers` config.
 *
 *   2. The `ApprovalQueueServer` class for callers that want to embed
 *      the approval queue in their own MCP server (e.g. a domain-
 *      specific agent that already exposes other tools).
 *
 * The architecture is provider-agnostic on two axes:
 *
 *   - LLM:     we never call an LLM directly; the host's model
 *              decides what to enqueue / when to wait via tool calls.
 *   - Storage: pluggable Store interface; ships with a SQLite-backed
 *              default (~/.cliwant/approvals.db) and a first-class
 *              Postgres adapter for teams graduating from the local
 *              default.
 */

export { ApprovalQueueServer } from "./server.js";
export type { ServerConfig } from "./server.js";
export type {
  ApprovalEvent,
  ApprovalItem,
  ApprovalKind,
  ApprovalStatus,
  ApprovalStore,
  HistoryQuery,
  PendingQuery,
  QueueInput,
} from "./store/types.js";
export { SqliteStore } from "./store/sqlite.js";
export type { SqliteStoreConfig } from "./store/sqlite.js";
export { PostgresStore } from "./store/postgres.js";
export type { PostgresStoreConfig } from "./store/postgres.js";
export { computePriority, clampPriority } from "./priority.js";
export type { PriorityInputs } from "./priority.js";
