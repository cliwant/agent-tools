#!/usr/bin/env node
/**
 * Stdio MCP server entry. Built artifacts live in ../dist (produced
 * by `npm run build`); this thin shim selects the store + embedding
 * provider from env, wires them up, and connects to stdio.
 *
 * Env knobs:
 *   GRINDWORKS_STORE         "sqlite" (default) | "postgres"
 *   GRINDWORKS_MEMORY_DB     SQLite file path (sqlite store only)
 *   DATABASE_URL             Postgres connection string (postgres store)
 *   GRINDWORKS_SCHEMA        Postgres schema name (default grindworks_memory)
 *   GRINDWORKS_EMBEDDING     "null" (default) | "openai"
 *   OPENAI_API_KEY           Required when GRINDWORKS_EMBEDDING=openai
 *   OPENAI_BASE_URL          OpenAI-compatible base URL (defaults to api.openai.com)
 *   GRINDWORKS_EMBED_DIMS    Embedding dim (default 1024)
 */

import {
  MemoryTiersServer,
  SqliteStore,
  PostgresStore,
  NullEmbeddingProvider,
  OpenAIEmbeddingProvider,
} from "../dist/index.js";

const store = (() => {
  const kind = (process.env.GRINDWORKS_STORE ?? "sqlite").toLowerCase();
  if (kind === "postgres") return new PostgresStore({});
  return new SqliteStore({});
})();

const embedding = (() => {
  const kind = (process.env.GRINDWORKS_EMBEDDING ?? "null").toLowerCase();
  if (kind === "openai") {
    const dims = Number(process.env.GRINDWORKS_EMBED_DIMS ?? "1024");
    return new OpenAIEmbeddingProvider({ dims });
  }
  return new NullEmbeddingProvider();
})();

const server = new MemoryTiersServer({ store, embedding });

server.connectStdio().catch((err) => {
  // MCP hosts route stderr to their log surface; we never write
  // diagnostic noise to stdout because that's the JSON-RPC channel.
  console.error(`[grindworks-memory-tiers] startup failed: ${err?.message ?? err}`);
  process.exit(1);
});

const shutdown = () => {
  store.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
