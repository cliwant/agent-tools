/**
 * @grindworks/mcp-memory-tiers
 *
 * Public entry point. The package exports two surfaces:
 *
 *   1. A ready-to-run MCP server (`./bin/mcp-memory-tiers.mjs`) that
 *      speaks the official Model Context Protocol over stdio. Claude
 *      Code, Codex, Gemini CLI, and any other MCP-aware host can wire
 *      it up via their `mcpServers` config.
 *
 *   2. The `MemoryTiersServer` class for callers that want to embed
 *      the memory tiers in their own MCP server (e.g. a domain-
 *      specific agent that already exposes other tools).
 *
 * The architecture is provider-agnostic on three axes:
 *   - LLM:        we never call an LLM directly; the host's model
 *                 decides what to store / retrieve via tool calls.
 *   - Embedding:  pluggable EmbeddingProvider interface; the default
 *                 is a no-op that falls back to keyword search, so the
 *                 server runs zero-config out of the box.
 *   - Storage:    pluggable Store interface; ships with a SQLite-
 *                 backed default (~/.grindworks/memory.db) and a
 *                 first-class Postgres+pgvector adapter for teams
 *                 graduating from the local default.
 */

export { MemoryTiersServer } from "./server.js";
export type { ServerConfig } from "./server.js";
export type {
  MemoryStore,
  MemoryEntry,
  MemoryTier,
  RetrievalQuery,
  RetrievalHit,
  WorkingSetSnapshot,
  DigestSnapshot,
} from "./store/types.js";
export type { EmbeddingProvider } from "./embedding/types.js";
export { SqliteStore } from "./store/sqlite.js";
export { PostgresStore } from "./store/postgres.js";
export { OpenAIEmbeddingProvider } from "./embedding/openai.js";
export { NullEmbeddingProvider } from "./embedding/null.js";
