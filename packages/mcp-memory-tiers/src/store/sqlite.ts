/**
 * SQLite-backed `MemoryStore`. Default storage when the host doesn't
 * configure anything — gives a working server with zero ops effort.
 *
 * Design notes:
 *   - The DB file lives at `~/.cliwant/memory.db` by default. The
 *     host can override via `SqliteStore({ filePath: ... })` or the
 *     env var `CLIWANT_MEMORY_DB`.
 *   - We use better-sqlite3 (synchronous, single-process). MCP servers
 *     are stdio-based one-process-per-host so the sync API is fine
 *     and avoids the open-file/race headaches `sqlite` (async) brings.
 *   - Vector search is implemented as a JSON-stored embedding column
 *     plus an in-process cosine-similarity scan. SQLite does not have
 *     a native vector index. For corpus sizes below ~10K entries per
 *     topic this is effectively instant; above that, swap in
 *     PostgresStore (pgvector + HNSW).
 *   - Keyword search uses FTS5 on (title, content). When the search
 *     query is empty we return the most recent pinned + recent items
 *     so the server still has a reasonable answer.
 */

import Database, { type Database as SqliteDb } from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type {
  DigestSnapshot,
  MemoryEntry,
  MemoryStore,
  MemoryTier,
  RetrievalHit,
  RetrievalQuery,
  WorkingSetSnapshot,
} from "./types.js";

const DEFAULT_DB_PATH = join(homedir(), ".cliwant", "memory.db");

export interface SqliteStoreConfig {
  /** Path to the .db file. Defaults to `~/.cliwant/memory.db`. */
  filePath?: string;
  /** When true, ALTER TABLE migrations run on initialize(). Default
   *  true — turn off only if the host wants to manage schema itself
   *  (e.g. embedded inside another product's DB). */
  autoMigrate?: boolean;
}

export class SqliteStore implements MemoryStore {
  private db: SqliteDb;
  private readonly filePath: string;
  private readonly autoMigrate: boolean;
  private initialized = false;

  constructor(config: SqliteStoreConfig = {}) {
    this.filePath =
      config.filePath ??
      process.env.CLIWANT_MEMORY_DB?.trim() ??
      DEFAULT_DB_PATH;
    this.autoMigrate = config.autoMigrate ?? true;
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(this.filePath);
    // PRAGMAs that buy concurrency-friendliness without correctness
    // surprises. WAL lets readers proceed during a write; busy_timeout
    // makes the rare lock conflict back off automatically.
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
      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('digest', 'working_set', 'long_term')),
        title TEXT,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_topic_tier_updated
        ON memory_entries (topic, tier, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_topic_pinned
        ON memory_entries (topic, pinned, updated_at DESC);
    `);

    // FTS5 virtual table for keyword retrieval. Mirrors the title +
    // content columns. Stays in sync via triggers below.
    const ftsExists = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='memory_fts'",
      )
      .get();
    if (!ftsExists) {
      this.db.exec(`
        CREATE VIRTUAL TABLE memory_fts USING fts5(
          title, content,
          content='memory_entries',
          content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory_entries BEGIN
          INSERT INTO memory_fts (rowid, title, content)
          VALUES (new.rowid, IFNULL(new.title, ''), new.content);
        END;
        CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory_entries BEGIN
          INSERT INTO memory_fts (memory_fts, rowid, title, content)
          VALUES ('delete', old.rowid, IFNULL(old.title, ''), old.content);
        END;
        CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory_entries BEGIN
          INSERT INTO memory_fts (memory_fts, rowid, title, content)
          VALUES ('delete', old.rowid, IFNULL(old.title, ''), old.content);
          INSERT INTO memory_fts (rowid, title, content)
          VALUES (new.rowid, IFNULL(new.title, ''), new.content);
        END;
      `);
    }
  }

  async insert(
    input: Omit<MemoryEntry, "id" | "createdAt" | "updatedAt">,
  ): Promise<MemoryEntry> {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_entries
         (id, topic, tier, title, content, tags_json, pinned, created_at, updated_at, embedding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.topic,
        input.tier,
        input.title ?? null,
        input.content,
        JSON.stringify(input.tags ?? []),
        input.pinned ? 1 : 0,
        now,
        now,
        input.embedding ? JSON.stringify(input.embedding) : null,
      );
    return {
      id,
      topic: input.topic,
      tier: input.tier,
      title: input.title,
      content: input.content,
      tags: input.tags ?? [],
      pinned: !!input.pinned,
      createdAt: now,
      updatedAt: now,
      embedding: input.embedding ?? null,
    };
  }

  async update(
    id: string,
    patch: Partial<Omit<MemoryEntry, "id" | "createdAt" | "topic">>,
  ): Promise<MemoryEntry | null> {
    const current = await this.get(id);
    if (!current) return null;
    const merged: MemoryEntry = {
      ...current,
      ...patch,
      tags: patch.tags ?? current.tags,
      embedding: patch.embedding === undefined ? current.embedding : patch.embedding,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE memory_entries
         SET tier = ?, title = ?, content = ?, tags_json = ?, pinned = ?,
             updated_at = ?, embedding_json = ?
         WHERE id = ?`,
      )
      .run(
        merged.tier,
        merged.title ?? null,
        merged.content,
        JSON.stringify(merged.tags),
        merged.pinned ? 1 : 0,
        merged.updatedAt,
        merged.embedding ? JSON.stringify(merged.embedding) : null,
        id,
      );
    return merged;
  }

  async delete(id: string): Promise<boolean> {
    const r = this.db.prepare(`DELETE FROM memory_entries WHERE id = ?`).run(id);
    return r.changes > 0;
  }

  async get(id: string): Promise<MemoryEntry | null> {
    const row = this.db
      .prepare(`SELECT * FROM memory_entries WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToEntry(row) : null;
  }

  async retrieve(query: RetrievalQuery): Promise<RetrievalHit[]> {
    const limit = query.limit ?? 8;
    const tierFilter = (query.tiers ?? ["working_set", "long_term"]) as MemoryTier[];
    const placeholders = tierFilter.map(() => "?").join(",");

    // 1. Pinned-first — every retrieval prepends pinned rows so the
    //    "always-on" facts never fall off the bottom of recall.
    const pinnedRows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE topic = ? AND pinned = 1 AND tier IN (${placeholders})
         ORDER BY updated_at DESC
         LIMIT 5`,
      )
      .all(query.topic, ...tierFilter) as Record<string, unknown>[];

    const pinnedHits: RetrievalHit[] = pinnedRows.map((row) => ({
      entry: this.rowToEntry(row),
      score: 1.0,
      source: "pinned",
    }));

    // 2. Vector hits — only when both the corpus has embeddings AND
    //    the query carries a precomputed query embedding. The MCP
    //    `retrieve_relevant` tool computes the query embedding via
    //    the configured EmbeddingProvider before calling here; we
    //    don't recompute it inside the store.
    const vectorHits: RetrievalHit[] = [];
    // (Vector path implemented in the server layer where the
    // EmbeddingProvider lives — this method is the BM25 path.)

    // 3. Keyword (FTS5) — when query is non-empty.
    const keywordHits: RetrievalHit[] = [];
    const trimmed = query.query.trim();
    if (trimmed.length > 0) {
      const ftsQuery = this.toFtsExpression(trimmed);
      const rows = this.db
        .prepare(
          `SELECT m.*, bm25(memory_fts) AS score
           FROM memory_fts
           JOIN memory_entries m ON m.rowid = memory_fts.rowid
           WHERE memory_fts MATCH ?
             AND m.topic = ?
             AND m.tier IN (${placeholders})
           ORDER BY score
           LIMIT ?`,
        )
        .all(ftsQuery, query.topic, ...tierFilter, limit) as Record<
        string,
        unknown
      >[];
      for (const row of rows) {
        keywordHits.push({
          entry: this.rowToEntry(row),
          // bm25 returns lower-is-better; flip so callers see
          // higher-is-better consistently.
          score: 1.0 / (1.0 + Number(row.score ?? 0)),
          source: "keyword",
        });
      }
    } else {
      // Empty query → recency fallback.
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE topic = ? AND tier IN (${placeholders})
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(query.topic, ...tierFilter, limit) as Record<string, unknown>[];
      for (const row of rows) {
        keywordHits.push({
          entry: this.rowToEntry(row),
          score: 0.5,
          source: "keyword",
        });
      }
    }

    // Merge + dedupe (id-keyed, prefer the highest source priority:
    // pinned > vector > keyword).
    const seen = new Map<string, RetrievalHit>();
    for (const h of [...pinnedHits, ...vectorHits, ...keywordHits]) {
      const cur = seen.get(h.entry.id);
      if (!cur) seen.set(h.entry.id, h);
    }
    const merged = [...seen.values()];

    // Tag filter (any-match). Applied post-merge so the query plan
    // stays simple; for our target sizes this is cheap.
    const tagFiltered = query.anyTags?.length
      ? merged.filter((h) =>
          query.anyTags!.some((t) => h.entry.tags.includes(t)),
        )
      : merged;

    return tagFiltered.slice(0, limit);
  }

  async retrieveByVector(query: {
    topic: string;
    embedding: number[];
    limit?: number;
    tiers?: MemoryTier[];
    anyTags?: string[];
  }): Promise<RetrievalHit[]> {
    const limit = query.limit ?? 8;
    const tierFilter = (query.tiers ?? ["working_set", "long_term"]) as MemoryTier[];
    const placeholders = tierFilter.map(() => "?").join(",");

    // Scoped scan of all embedded rows for the topic. Cosine
    // similarity computed in-process — fine for the ~10K-rows-per-
    // topic ceiling we recommend for SQLite. Above that, the host
    // should swap in PostgresStore which has a real vector index.
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE topic = ?
           AND tier IN (${placeholders})
           AND embedding_json IS NOT NULL
         ORDER BY updated_at DESC`,
      )
      .all(query.topic, ...tierFilter) as Record<string, unknown>[];

    if (rows.length === 0) return [];

    const queryNorm = vectorNorm(query.embedding);
    if (queryNorm === 0) return [];

    type Scored = { entry: MemoryEntry; score: number };
    const scored: Scored[] = [];
    for (const row of rows) {
      const entry = this.rowToEntry(row);
      if (!entry.embedding || entry.embedding.length === 0) continue;
      const docNorm = vectorNorm(entry.embedding);
      if (docNorm === 0) continue;
      // Skip dim-mismatched rows defensively rather than producing a
      // misleading similarity. Happens if the host swapped embedding
      // models without re-backfilling.
      if (entry.embedding.length !== query.embedding.length) continue;
      const dot = vectorDot(entry.embedding, query.embedding);
      const cos = dot / (docNorm * queryNorm);
      if (Number.isFinite(cos)) scored.push({ entry, score: cos });
    }

    scored.sort((a, b) => b.score - a.score);

    const tagFiltered = query.anyTags?.length
      ? scored.filter((s) => query.anyTags!.some((t) => s.entry.tags.includes(t)))
      : scored;

    return tagFiltered.slice(0, limit).map(({ entry, score }) => ({
      entry,
      score,
      source: "vector" as const,
    }));
  }

  async getDigest(topic: string): Promise<DigestSnapshot> {
    const active = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE topic = ? AND tier = 'digest'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(topic) as Record<string, unknown> | undefined;
    // Archived digests live in long_term with the 'archived' tag —
    // setActiveDigest demotes the previous active row when it
    // installs a new one. We count those so callers can show the
    // audit history without a separate query.
    const archivedCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM memory_entries
           WHERE topic = ? AND tier = 'long_term' AND tags_json LIKE '%"archived"%'`,
        )
        .get(topic) as { c: number }
    ).c;
    return {
      topic,
      digest: active ? this.rowToEntry(active) : null,
      archivedCount,
    };
  }

  async getWorkingSet(opts: {
    topic: string;
    limit?: number;
    since?: string;
  }): Promise<WorkingSetSnapshot> {
    const limit = opts.limit ?? 16;
    const rows = opts.since
      ? (this.db
          .prepare(
            `SELECT * FROM memory_entries
             WHERE topic = ? AND tier = 'working_set' AND created_at >= ?
             ORDER BY created_at ASC
             LIMIT ?`,
          )
          .all(opts.topic, opts.since, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM memory_entries
             WHERE topic = ? AND tier = 'working_set'
             ORDER BY created_at DESC
             LIMIT ?`,
          )
          .all(opts.topic, limit) as Record<string, unknown>[]);
    const entries = rows.map((row) => this.rowToEntry(row));
    if (!opts.since) entries.reverse(); // chronological for callers
    const approxTokens = entries.reduce(
      (sum, e) => sum + Math.ceil(e.content.length / 4),
      0,
    );
    return { topic: opts.topic, entries, approxTokens };
  }

  async setActiveDigest(input: {
    topic: string;
    title: string;
    content: string;
    tags?: string[];
    embedding?: number[] | null;
  }): Promise<MemoryEntry> {
    const tx = this.db.transaction(() => {
      // Archive any existing active digest by appending the
      // "archived" tag (preserves the row + the audit trail).
      const existing = this.db
        .prepare(
          `SELECT id, tags_json FROM memory_entries
           WHERE topic = ? AND tier = 'digest'`,
        )
        .all(input.topic) as Array<{ id: string; tags_json: string }>;
      for (const row of existing) {
        const tags: string[] = JSON.parse(row.tags_json);
        if (!tags.includes("archived")) tags.push("archived");
        this.db
          .prepare(
            `UPDATE memory_entries
             SET tier = 'long_term', tags_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(JSON.stringify(tags), new Date().toISOString(), row.id);
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      const tags = input.tags ?? ["digest", "rolling"];
      this.db
        .prepare(
          `INSERT INTO memory_entries
           (id, topic, tier, title, content, tags_json, pinned, created_at, updated_at, embedding_json)
           VALUES (?, ?, 'digest', ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          id,
          input.topic,
          input.title,
          input.content,
          JSON.stringify(tags),
          now,
          now,
          input.embedding ? JSON.stringify(input.embedding) : null,
        );
      return id;
    });
    const newId = tx();
    const fresh = await this.get(newId);
    if (!fresh) throw new Error("setActiveDigest insert failed unexpectedly");
    return fresh;
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private rowToEntry(row: Record<string, unknown>): MemoryEntry {
    return {
      id: String(row.id),
      topic: String(row.topic),
      tier: row.tier as MemoryTier,
      title: row.title === null ? undefined : String(row.title),
      content: String(row.content),
      tags: JSON.parse(String(row.tags_json ?? "[]")),
      pinned: Number(row.pinned) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      embedding:
        row.embedding_json === null
          ? null
          : (JSON.parse(String(row.embedding_json)) as number[]),
    };
  }

  /**
   * FTS5 prepends the special characters `*?"` and treats raw bare
   * terms as prefix queries. We sanitize the user query into a
   * conservative AND-of-quoted-terms so an apostrophe / colon /
   * unbalanced quote can't crash the parser.
   */
  private toFtsExpression(raw: string): string {
    const tokens = raw
      .split(/\s+/)
      .map((t) => t.replace(/["]/g, ""))
      .filter((t) => t.length > 0);
    if (tokens.length === 0) return '""';
    return tokens.map((t) => `"${t}"`).join(" ");
  }
}

// ─── Vector helpers (module-local, no deps) ───────────────────────────
//
// SQLite has no native vector index — we score in-process. These helpers
// stay module-private so the public Store API surface stays narrow. The
// PostgresStore uses pgvector's native operators instead and never needs
// them. Performance: n=10K rows × 1024-dim ≈ 5-10ms per topic on a
// modern laptop, fine for the recommended SQLite ceiling.

function vectorNorm(v: number[]): number {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}

function vectorDot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
