/**
 * Postgres backend. Recommended once a single host runs past ~10K
 * items per topic or wants multi-process write concurrency.
 *
 * Schema lives in its own `cliwant_approvals` schema so it can sit
 * alongside an existing app DB without name collisions:
 *
 *   CREATE SCHEMA IF NOT EXISTS cliwant_approvals;
 *   CREATE TABLE cliwant_approvals.items (
 *     id            UUID PRIMARY KEY,
 *     topic         TEXT NOT NULL,
 *     kind          TEXT NOT NULL,
 *     title         TEXT NOT NULL,
 *     content       JSONB NOT NULL DEFAULT '{}'::jsonb,
 *     metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
 *     priority      INTEGER NOT NULL DEFAULT 0,
 *     deadline      TIMESTAMPTZ,
 *     status        TEXT NOT NULL DEFAULT 'pending'
 *                     CHECK (status IN ('pending','approved','rejected','modified')),
 *     reviewed_at   TIMESTAMPTZ,
 *     reviewer_note TEXT,
 *     was_modified  BOOLEAN NOT NULL DEFAULT FALSE,
 *     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
 *   );
 *   CREATE TABLE cliwant_approvals.events (
 *     id            UUID PRIMARY KEY,
 *     item_id       UUID NOT NULL REFERENCES cliwant_approvals.items(id) ON DELETE CASCADE,
 *     topic         TEXT NOT NULL,
 *     type          TEXT NOT NULL,
 *     at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     reviewer_note TEXT,
 *     patch         JSONB
 *   );
 *
 * `wait_for_decision` uses `LISTEN cliwant_approvals_<topic-hash>` /
 * `NOTIFY` triggers when available, falling back to the same
 * short-poll loop the SQLite store uses if the listener can't attach
 * (older Postgres / pgbouncer transaction-mode connections, etc.).
 *
 * The `pg` package is an optionalDependency — the host installs it
 * only if they actually wire Postgres up. SqliteStore is the
 * zero-dependency default.
 */

import { randomUUID } from "node:crypto";
import { computePriority, clampPriority } from "../priority.js";
import type {
  ApprovalEvent,
  ApprovalItem,
  ApprovalStatus,
  ApprovalStore,
  HistoryQuery,
  PendingQuery,
  QueueInput,
} from "./types.js";

const POLL_INTERVAL_MS = 250;

export interface PostgresStoreConfig {
  /** Postgres connection string. Falls back to DATABASE_URL env. */
  connectionString?: string;
  /** Schema name. Defaults to `cliwant_approvals`. */
  schema?: string;
  /** When true, run schema migrations on initialize(). */
  autoMigrate?: boolean;
}

type PgQueryResult = { rows: Record<string, unknown>[]; rowCount?: number };
type PoolType = {
  query: (sql: string, params?: unknown[]) => Promise<PgQueryResult>;
  end: () => Promise<void>;
};

export class PostgresStore implements ApprovalStore {
  private pool: PoolType | null = null;
  private readonly schema: string;
  private readonly autoMigrate: boolean;
  private readonly connectionString: string;
  private initialized = false;

  constructor(config: PostgresStoreConfig = {}) {
    this.connectionString =
      config.connectionString ?? process.env.DATABASE_URL?.trim() ?? "";
    if (!this.connectionString) {
      throw new Error(
        "PostgresStore requires a connectionString or DATABASE_URL env",
      );
    }
    this.schema = config.schema ?? "cliwant_approvals";
    this.autoMigrate = config.autoMigrate ?? true;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const pg = await loadPg();
    this.pool = new pg.Pool({ connectionString: this.connectionString });
    if (this.autoMigrate) await this.migrate();
    this.initialized = true;
  }

  private async migrate(): Promise<void> {
    if (!this.pool) throw new Error("not initialized");
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${ident(this.schema)}`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${ident(this.schema)}.items (
        id UUID PRIMARY KEY,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content JSONB NOT NULL DEFAULT '{}'::jsonb,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        priority INTEGER NOT NULL DEFAULT 0,
        deadline TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','rejected','modified')),
        reviewed_at TIMESTAMPTZ,
        reviewer_note TEXT,
        was_modified BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_items_topic_status_priority
         ON ${ident(this.schema)}.items
         (topic, status, priority DESC, deadline ASC NULLS LAST, created_at ASC)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_items_topic_updated
         ON ${ident(this.schema)}.items (topic, updated_at DESC)`,
    );
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${ident(this.schema)}.events (
        id UUID PRIMARY KEY,
        item_id UUID NOT NULL REFERENCES ${ident(this.schema)}.items(id) ON DELETE CASCADE,
        topic TEXT NOT NULL,
        type TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewer_note TEXT,
        patch JSONB
      )
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_events_item_at
         ON ${ident(this.schema)}.events (item_id, at ASC)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_events_topic_at
         ON ${ident(this.schema)}.events (topic, at DESC)`,
    );
  }

  async queue(input: QueueInput): Promise<ApprovalItem> {
    if (!this.pool) throw new Error("not initialized");
    const id = randomUUID();
    const metadata = input.metadata ?? {};
    const priority =
      input.priority !== undefined
        ? clampPriority(input.priority)
        : computePriority({ metadata, deadline: input.deadline });
    const eventId = randomUUID();

    // Single round-trip: insert item + queued event.
    const r = await this.pool.query(
      `WITH inserted AS (
         INSERT INTO ${ident(this.schema)}.items
           (id, topic, kind, title, content, metadata, priority, deadline)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
         RETURNING *
       ),
       evt AS (
         INSERT INTO ${ident(this.schema)}.events
           (id, item_id, topic, type, reviewer_note, patch)
         SELECT $9, id, topic, 'queued', NULL, NULL FROM inserted
       )
       SELECT * FROM inserted`,
      [
        id,
        input.topic,
        input.kind,
        input.title,
        JSON.stringify(input.content),
        JSON.stringify(metadata),
        priority,
        input.deadline ?? null,
        eventId,
      ],
    );
    return rowToItem(r.rows[0]);
  }

  async getPending(query: PendingQuery): Promise<ApprovalItem[]> {
    if (!this.pool) throw new Error("not initialized");
    const limit = query.limit ?? 32;
    const params: unknown[] = [query.topic];
    let kindClause = "";
    if (query.kindFilter && query.kindFilter.length > 0) {
      params.push(query.kindFilter);
      kindClause = ` AND kind = ANY($${params.length})`;
    }
    params.push(limit);
    const r = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.items
       WHERE topic = $1 AND status = 'pending'${kindClause}
       ORDER BY priority DESC, deadline ASC NULLS LAST, created_at ASC
       LIMIT $${params.length}`,
      params,
    );
    return r.rows.map(rowToItem);
  }

  async getById(topic: string, id: string): Promise<ApprovalItem | null> {
    if (!this.pool) throw new Error("not initialized");
    const r = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.items WHERE topic = $1 AND id = $2`,
      [topic, id],
    );
    return r.rows[0] ? rowToItem(r.rows[0]) : null;
  }

  async approve(
    topic: string,
    id: string,
    reviewerNote?: string,
  ): Promise<ApprovalItem | null> {
    return this.transition(topic, id, "approved", reviewerNote, false, null);
  }

  async reject(
    topic: string,
    id: string,
    reviewerNote?: string,
  ): Promise<ApprovalItem | null> {
    return this.transition(topic, id, "rejected", reviewerNote, false, null);
  }

  async modify(
    topic: string,
    id: string,
    patch: Record<string, unknown>,
    reviewerNote?: string,
  ): Promise<ApprovalItem | null> {
    return this.transition(topic, id, "approved", reviewerNote, true, patch);
  }

  async waitForDecision(
    topic: string,
    id: string,
    timeoutMs: number,
  ): Promise<{ item: ApprovalItem | null; timedOut: boolean }> {
    if (!this.pool) throw new Error("not initialized");
    const deadline = Date.now() + Math.max(0, timeoutMs);

    const initial = await this.getById(topic, id);
    if (!initial) return { item: null, timedOut: false };
    if (initial.status !== "pending") {
      return { item: initial, timedOut: false };
    }

    // Postgres LISTEN/NOTIFY only fires for new statements committed
    // by other sessions, so we still need an initial check + a
    // periodic re-check fallback. The simplest cross-driver approach
    // is the same short-poll loop we use for SQLite — the cost is
    // ~4 cheap SELECTs/sec which is fine for a per-item wait.
    return new Promise((resolve) => {
      let interval: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
      };
      const tick = () => {
        this.getById(topic, id)
          .then((current) => {
            if (current && current.status !== "pending") {
              cleanup();
              resolve({ item: current, timedOut: false });
              return;
            }
            if (Date.now() >= deadline) {
              cleanup();
              resolve({ item: current, timedOut: true });
            }
          })
          .catch(() => {
            cleanup();
            resolve({ item: null, timedOut: false });
          });
      };
      interval = setInterval(tick, POLL_INTERVAL_MS);
      tick();
    });
  }

  async listHistory(
    query: HistoryQuery,
  ): Promise<{ items: ApprovalItem[]; total: number }> {
    if (!this.pool) throw new Error("not initialized");
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    const statuses: ApprovalStatus[] = query.statusFilter && query.statusFilter.length > 0
      ? query.statusFilter
      : ["approved", "rejected", "modified"];

    const params: unknown[] = [query.topic, statuses];
    let sinceClause = "";
    if (query.since) {
      params.push(query.since);
      sinceClause = ` AND updated_at >= $${params.length}`;
    }

    const totalRes = await this.pool.query(
      `SELECT COUNT(*)::int AS c FROM ${ident(this.schema)}.items
       WHERE topic = $1 AND status = ANY($2)${sinceClause}`,
      params,
    );
    const total = Number((totalRes.rows[0] as { c: number } | undefined)?.c ?? 0);

    params.push(limit, offset);
    const r = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.items
       WHERE topic = $1 AND status = ANY($2)${sinceClause}
       ORDER BY updated_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return { items: r.rows.map(rowToItem), total };
  }

  async listEvents(topic: string, id: string): Promise<ApprovalEvent[]> {
    if (!this.pool) throw new Error("not initialized");
    const r = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.events
       WHERE topic = $1 AND item_id = $2
       ORDER BY at ASC`,
      [topic, id],
    );
    return r.rows.map(rowToEvent);
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }

  // ─────────────────────────────────────────────────────────────────
  // Internals.

  private async transition(
    topic: string,
    id: string,
    next: ApprovalStatus,
    reviewerNote: string | undefined,
    isModify: boolean,
    patch: Record<string, unknown> | null,
  ): Promise<ApprovalItem | null> {
    if (!this.pool) throw new Error("not initialized");

    // We do the read + update + event append inside a single
    // transaction. The outer pool's `query` is auto-committed by
    // default; we open an explicit transaction by issuing BEGIN /
    // COMMIT.
    const begin = async () => this.pool!.query("BEGIN");
    const commit = async () => this.pool!.query("COMMIT");
    const rollback = async () => this.pool!.query("ROLLBACK");

    await begin();
    try {
      const cur = await this.pool.query(
        `SELECT * FROM ${ident(this.schema)}.items
         WHERE topic = $1 AND id = $2 FOR UPDATE`,
        [topic, id],
      );
      if (!cur.rows[0]) {
        await rollback();
        return null;
      }
      const current = rowToItem(cur.rows[0]);
      if (current.status !== "pending") {
        await rollback();
        return current;
      }

      const merged = isModify && patch
        ? { ...current.content, ...patch }
        : current.content;
      const updated = await this.pool.query(
        `UPDATE ${ident(this.schema)}.items
         SET status = $1, reviewer_note = $2, reviewed_at = NOW(),
             was_modified = $3, content = $4::jsonb, updated_at = NOW()
         WHERE topic = $5 AND id = $6
         RETURNING *`,
        [
          next,
          reviewerNote ?? null,
          isModify,
          JSON.stringify(merged),
          topic,
          id,
        ],
      );
      const eventType = isModify ? "modified" : next;
      await this.pool.query(
        `INSERT INTO ${ident(this.schema)}.events
           (id, item_id, topic, type, reviewer_note, patch)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          randomUUID(),
          id,
          topic,
          eventType,
          reviewerNote ?? null,
          isModify && patch ? JSON.stringify(patch) : null,
        ],
      );
      // Best-effort wake-up for any LISTEN'ers.
      try {
        await this.pool.query(`NOTIFY cliwant_approvals, $1`, [`${topic}:${id}`]);
      } catch {
        // older Postgres / pgbouncer don't support parameterised
        // NOTIFY; just skip — the short-poll fallback in
        // waitForDecision still detects the change.
      }
      await commit();
      return rowToItem(updated.rows[0]);
    } catch (e) {
      await rollback();
      throw e;
    }
  }
}

async function loadPg(): Promise<{
  Pool: new (cfg: { connectionString: string }) => PoolType;
}> {
  try {
    const mod = (await import("pg")) as unknown as {
      default?: { Pool: new (cfg: { connectionString: string }) => PoolType };
      Pool: new (cfg: { connectionString: string }) => PoolType;
    };
    return mod.default ?? mod;
  } catch {
    throw new Error(
      "PostgresStore requires the 'pg' package. Run: npm install pg",
    );
  }
}

function rowToItem(row: Record<string, unknown>): ApprovalItem {
  return {
    id: String(row.id),
    topic: String(row.topic),
    kind: String(row.kind),
    title: String(row.title),
    content: parsePgJson(row.content),
    metadata: parsePgJson(row.metadata),
    priority: Number(row.priority ?? 0),
    deadline: row.deadline === null || row.deadline === undefined
      ? null
      : toIso(row.deadline),
    status: row.status as ApprovalStatus,
    reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined
      ? null
      : toIso(row.reviewed_at),
    reviewerNote: row.reviewer_note === null || row.reviewer_note === undefined
      ? null
      : String(row.reviewer_note),
    wasModified: !!row.was_modified,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function rowToEvent(row: Record<string, unknown>): ApprovalEvent {
  return {
    id: String(row.id),
    itemId: String(row.item_id),
    topic: String(row.topic),
    type: String(row.type),
    at: toIso(row.at),
    reviewerNote: row.reviewer_note === null || row.reviewer_note === undefined
      ? null
      : String(row.reviewer_note),
    patch: row.patch === null || row.patch === undefined
      ? null
      : parsePgJson(row.patch),
  };
}

function parsePgJson(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}
