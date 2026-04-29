#!/usr/bin/env node
/**
 * Stdio MCP server entry. Built artifacts live in ../dist (produced
 * by `npm run build`); this thin shim selects the storage backend
 * from env, wires it up, and connects to stdio.
 *
 * Env knobs:
 *   CLIWANT_STORE         "sqlite" (default) | "postgres"
 *   CLIWANT_APPROVAL_DB   SQLite file path (sqlite store only)
 *   DATABASE_URL          Postgres connection string (postgres store)
 *   CLIWANT_APPROVAL_SCHEMA   Postgres schema name
 *                              (default: cliwant_approvals)
 */

import {
  ApprovalQueueServer,
  SqliteStore,
  PostgresStore,
} from "../dist/index.js";

const store = (() => {
  const kind = (process.env.CLIWANT_STORE ?? "sqlite").toLowerCase();
  if (kind === "postgres") {
    const schema = process.env.CLIWANT_APPROVAL_SCHEMA?.trim() || undefined;
    return new PostgresStore({ schema });
  }
  return new SqliteStore({});
})();

const server = new ApprovalQueueServer({ store });

server.connectStdio().catch((err) => {
  // MCP hosts route stderr to their log surface; we never write
  // diagnostic noise to stdout because that's the JSON-RPC channel.
  console.error(
    `[cliwant-approval-queue] startup failed: ${err?.message ?? err}`,
  );
  process.exit(1);
});

const shutdown = () => {
  store.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
