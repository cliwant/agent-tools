#!/usr/bin/env node
/**
 * Stdio MCP server entry. Built artifacts live in ../dist (produced
 * by `npm run build`); this thin shim selects the store + embedding
 * provider from env, wires them up, and connects to stdio.
 *
 * Env knobs:
 *   CLIWANT_STORE         "sqlite" (default) | "postgres"
 *   CLIWANT_MEMORY_DB     SQLite file path (sqlite store only)
 *   DATABASE_URL             Postgres connection string (postgres store)
 *   CLIWANT_SCHEMA        Postgres schema name (default cliwant_memory)
 *   CLIWANT_EMBEDDING     "null" (default) | "openai"
 *   OPENAI_API_KEY           Required when CLIWANT_EMBEDDING=openai
 *   OPENAI_BASE_URL          OpenAI-compatible base URL (defaults to api.openai.com)
 *   CLIWANT_EMBED_DIMS    Embedding dim (default 1024)
 */

import {
  MemoryTiersServer,
  SqliteStore,
  PostgresStore,
  NullEmbeddingProvider,
  OpenAIEmbeddingProvider,
} from "../dist/index.js";

const store = (() => {
  const kind = (process.env.CLIWANT_STORE ?? "sqlite").toLowerCase();
  if (kind === "postgres") return new PostgresStore({});
  return new SqliteStore({});
})();

const embedding = (() => {
  const kind = (process.env.CLIWANT_EMBEDDING ?? "null").toLowerCase();
  if (kind === "openai") {
    const dims = Number(process.env.CLIWANT_EMBED_DIMS ?? "1024");
    return new OpenAIEmbeddingProvider({ dims });
  }
  return new NullEmbeddingProvider();
})();

const server = new MemoryTiersServer({ store, embedding });

server.connectStdio().catch((err) => {
  // MCP hosts route stderr to their log surface; we never write
  // diagnostic noise to stdout because that's the JSON-RPC channel.
  console.error(`[cliwant-memory-tiers] startup failed: ${err?.message ?? err}`);
  process.exit(1);
});

const shutdown = () => {
  store.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
