/**
 * SQLite-backed `ApprovalStore`. Default storage when the host doesn't
 * configure anything — gives a working server with zero ops effort.
 *
 * Design notes:
 *   - DB file lives at `~/.cliwant/approvals.db` by default. Override
 *     via the `filePath` config option or `CLIWANT_APPROVAL_DB`.
 *   - We use better-sqlite3 (synchronous, single-process). MCP servers
 *     are stdio-based one-process-per-host so the sync API is fine and
 *     dodges async-sqlite race headaches.
 *   - Two tables: `approval_items` (current state) and
 *     `approval_events` (append-only audit trail). Every state
 *     transition appends to `approval_events` in the same SQLite
 *     transaction as the item update, so the trail can never get out
 *     of sync with the current row.
 *   - Topic isolation is enforced at the query level — every API
 *     method that takes an `id` also takes a `topic` and joins on both,
 *     so an item from topic A cannot be read / mutated through a query
 *     scoped to topic B.
 *   - `waitForDecision` short-polls every 200ms with a final flush
 *     after the timeout. The interval handle is cleared on every exit
 *     path (decision, timeout, error) so we never leak intervals.
 */

import Database, { type Database as SqliteDb } from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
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

const DEFAULT_DB_PATH = join(homedir(), ".cliwant", "approvals.db");
const POLL_INTERVAL_MS = 200;

export interface SqliteStoreConfig {
  /** Path to the .db file. Defaults to `~/.cliwant/approvals.db`. */
  filePath?: string;
  /** When true, ALTER TABLE migrations run on initialize(). Default
   *  true — turn off only if the host wants to manage schema itself
   *  (e.g. embedded inside another product's DB). */
  autoMigrate?: boolean;
}

export class SqliteStore implements ApprovalStore {
  private db: SqliteDb;
  private readonly filePath: string;
  private readonly autoMigrate: boolean;
  private initialized = false;

  constructor(config: SqliteStoreConfig = {}) {
    this.filePath =
      config.filePath ??
      process.env.CLIWANT_APPROVAL_DB?.trim() ??
      DEFAULT_DB_PATH;
    this.autoMigrate = config.autoMigrate ?? true;
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(this.filePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.autoMigrate) this.migrate();
    this.initialized = true;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approval_items (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content_json TEXT NOT NULL DEFAULT '{}',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        priority INTEGER NOT NULL DEFAULT 0,
        deadline TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','rejected','modified')),
        reviewed_at TEXT,
        reviewer_note TEXT,
        was_modified INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_items_topic_status_priority
        ON approval_items (topic, status, priority DESC, deadline ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_items_topic_updated
        ON approval_items (topic, updated_at DESC);

      CREATE TABLE IF NOT EXISTS approval_events (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        type TEXT NOT NULL,
        at TEXT NOT NULL,
        reviewer_note TEXT,
        patch_json TEXT,
        FOREIGN KEY (item_id) REFERENCES approval_items(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_item_at
        ON approval_events (item_id, at ASC);
      CREATE INDEX IF NOT EXISTS idx_events_topic_at
        ON approval_events (topic, at DESC);
    `);
  }

  async queue(input: QueueInput): Promise<ApprovalItem> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const metadata = input.metadata ?? {};
    const priority =
      input.priority !== undefined
        ? clampPriority(input.priority)
        : computePriority({ metadata, deadline: input.deadline });

    const item: ApprovalItem = {
      id,
      topic: input.topic,
      kind: input.kind,
      title: input.title,
      content: input.content,
      metadata,
      priority,
      deadline: input.deadline ?? null,
      status: "pending",
      reviewedAt: null,
      reviewerNote: null,
      wasModified: false,
      createdAt: now,
      updatedAt: now,
    };

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO approval_items
           (id, topic, kind, title, content_json, metadata_json,
            priority, deadline, status, reviewed_at, reviewer_note,
            was_modified, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, ?, ?)`,
        )
        .run(
          item.id,
          item.topic,
          item.kind,
          item.title,
          JSON.stringify(item.content),
          JSON.stringify(item.metadata),
          item.priority,
          item.deadline,
          item.createdAt,
          item.updatedAt,
        );
      this.appendEvent(item.id, item.topic, "queued", item.createdAt, null, null);
    });
    tx();

    return item;
  }

  async getPending(query: PendingQuery): Promise<ApprovalItem[]> {
    const limit = query.limit ?? 32;
    const kindFilter = query.kindFilter && query.kindFilter.length > 0
      ? query.kindFilter
      : null;
    const params: unknown[] = [query.topic];
    let kindClause = "";
    if (kindFilter) {
      const placeholders = kindFilter.map(() => "?").join(",");
      kindClause = ` AND kind IN (${placeholders})`;
      params.push(...kindFilter);
    }
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM approval_items
         WHERE topic = ? AND status = 'pending'${kindClause}
         ORDER BY priority DESC,
                  CASE WHEN deadline IS NULL THEN 1 ELSE 0 END ASC,
                  deadline ASC,
                  created_at ASC
         LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];

    return rows.map(rowToItem);
  }

  async getById(topic: string, id: string): Promise<ApprovalItem | null> {
    const row = this.db
      .prepare(`SELECT * FROM approval_items WHERE topic = ? AND id = ?`)
      .get(topic, id) as Record<string, unknown> | undefined;
    return row ? rowToItem(row) : null;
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
    const deadline = Date.now() + Math.max(0, timeoutMs);

    const initial = await this.getById(topic, id);
    if (!initial) return { item: null, timedOut: false };
    if (initial.status !== "pending") {
      return { item: initial, timedOut: false };
    }

    return new Promise((resolve) => {
      let interval: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
      };

      const tick = () => {
        // The store API is async — but the SQLite implementation is
        // sync under the hood, so the await resolves on this tick.
        // Wrap in try/catch so a transient SQLite error doesn't kill
        // the wait silently.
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
      // Kick once immediately too — covers the case where the timeout
      // is shorter than POLL_INTERVAL_MS.
      tick();
    });
  }

  async listHistory(
    query: HistoryQuery,
  ): Promise<{ items: ApprovalItem[]; total: number }> {
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    const statuses: ApprovalStatus[] = query.statusFilter && query.statusFilter.length > 0
      ? query.statusFilter
      : ["approved", "rejected", "modified"];

    const placeholders = statuses.map(() => "?").join(",");
    const params: unknown[] = [query.topic, ...statuses];
    let sinceClause = "";
    if (query.since) {
      sinceClause = ` AND updated_at >= ?`;
      params.push(query.since);
    }

    const total = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM approval_items
           WHERE topic = ? AND status IN (${placeholders})${sinceClause}`,
        )
        .get(...params) as { c: number }
    ).c;

    const rows = this.db
      .prepare(
        `SELECT * FROM approval_items
         WHERE topic = ? AND status IN (${placeholders})${sinceClause}
         ORDER BY updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    return { items: rows.map(rowToItem), total };
  }

  async listEvents(topic: string, id: string): Promise<ApprovalEvent[]> {
    // Tie-break on `rowid` — when two events land in the same
    // millisecond the insertion order is the only honest answer.
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_events
         WHERE topic = ? AND item_id = ?
         ORDER BY at ASC, rowid ASC`,
      )
      .all(topic, id) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  // ─────────────────────────────────────────────────────────────────
  // Internals.

  private transition(
    topic: string,
    id: string,
    next: ApprovalStatus,
    reviewerNote: string | undefined,
    isModify: boolean,
    patch: Record<string, unknown> | null,
  ): ApprovalItem | null {
    const now = new Date().toISOString();
    let result: ApprovalItem | null = null;

    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT * FROM approval_items WHERE topic = ? AND id = ?`)
        .get(topic, id) as Record<string, unknown> | undefined;
      if (!row) {
        result = null;
        return;
      }
      const current = rowToItem(row);
      // Idempotent — if already settled, return as-is and skip the
      // event append. The reviewer note is preserved from the first
      // transition.
      if (current.status !== "pending") {
        result = current;
        return;
      }

      const mergedContent = isModify && patch
        ? { ...current.content, ...patch }
        : current.content;

      this.db
        .prepare(
          `UPDATE approval_items
           SET status = ?, reviewer_note = ?, reviewed_at = ?,
               was_modified = ?, content_json = ?, updated_at = ?
           WHERE id = ? AND topic = ?`,
        )
        .run(
          next,
          reviewerNote ?? null,
          now,
          isModify ? 1 : 0,
          JSON.stringify(mergedContent),
          now,
          id,
          topic,
        );

      const eventType = isModify ? "modified" : next;
      this.appendEvent(
        id,
        topic,
        eventType,
        now,
        reviewerNote ?? null,
        isModify ? patch : null,
      );

      result = {
        ...current,
        status: next,
        reviewerNote: reviewerNote ?? null,
        reviewedAt: now,
        wasModified: isModify ? true : current.wasModified,
        content: mergedContent,
        updatedAt: now,
      };
    });
    tx();

    return result;
  }

  private appendEvent(
    itemId: string,
    topic: string,
    type: string,
    at: string,
    reviewerNote: string | null,
    patch: Record<string, unknown> | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO approval_events
         (id, item_id, topic, type, at, reviewer_note, patch_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        itemId,
        topic,
        type,
        at,
        reviewerNote,
        patch ? JSON.stringify(patch) : null,
      );
  }
}

// ─────────────────────────────────────────────────────────────────
// Row → object mappers. Exported helpers in case the host wants to
// project rows from a custom query.

function rowToItem(row: Record<string, unknown>): ApprovalItem {
  return {
    id: String(row.id),
    topic: String(row.topic),
    kind: String(row.kind),
    title: String(row.title),
    content: parseJson(row.content_json) as Record<string, unknown>,
    metadata: parseJson(row.metadata_json) as Record<string, unknown>,
    priority: Number(row.priority ?? 0),
    deadline: row.deadline === null || row.deadline === undefined
      ? null
      : String(row.deadline),
    status: row.status as ApprovalStatus,
    reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined
      ? null
      : String(row.reviewed_at),
    reviewerNote: row.reviewer_note === null || row.reviewer_note === undefined
      ? null
      : String(row.reviewer_note),
    wasModified: Number(row.was_modified ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToEvent(row: Record<string, unknown>): ApprovalEvent {
  return {
    id: String(row.id),
    itemId: String(row.item_id),
    topic: String(row.topic),
    type: String(row.type),
    at: String(row.at),
    reviewerNote: row.reviewer_note === null || row.reviewer_note === undefined
      ? null
      : String(row.reviewer_note),
    patch: row.patch_json === null || row.patch_json === undefined
      ? null
      : (parseJson(row.patch_json) as Record<string, unknown>),
  };
}

function parseJson(raw: unknown): unknown {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
