/**
 * Postgres + pgvector backend. Recommended once a single host runs
 * past ~10K entries per topic or wants multi-process write
 * concurrency.
 *
 * Schema lives in its own `cliwant_memory` schema so it can sit
 * alongside an existing app DB without name collisions:
 *
 *   CREATE EXTENSION IF NOT EXISTS vector;
 *   CREATE SCHEMA IF NOT EXISTS cliwant_memory;
 *   CREATE TABLE cliwant_memory.entries (
 *     id           UUID PRIMARY KEY,
 *     topic        TEXT NOT NULL,
 *     tier         TEXT NOT NULL,
 *     title        TEXT,
 *     content      TEXT NOT NULL,
 *     tags         TEXT[] NOT NULL DEFAULT '{}',
 *     pinned       BOOLEAN NOT NULL DEFAULT FALSE,
 *     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     embedding    cliwant_memory.vector(1024)
 *   );
 *
 * Vector retrieval uses `<=>` (cosine distance) with an HNSW index.
 * Keyword retrieval uses `to_tsvector('english', title || ' ' ||
 * content)` for hybrid recall.
 *
 * Connection: `pg.Pool` from a `connectionString` (or DATABASE_URL).
 * The `pg` package is an optionalDependency — the host installs it
 * only if they actually wire Postgres up. SqliteStore is the
 * zero-dependency default.
 */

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

export interface PostgresStoreConfig {
  /** Postgres connection string. Falls back to DATABASE_URL env. */
  connectionString?: string;
  /** Schema name. Defaults to `cliwant_memory`. */
  schema?: string;
  /** Embedding dim. Must match the EmbeddingProvider in use.
   *  Defaults to 1024. */
  embeddingDims?: number;
  /** When true, run schema migrations on initialize(). */
  autoMigrate?: boolean;
}

type PoolType = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  end: () => Promise<void>;
};

export class PostgresStore implements MemoryStore {
  private pool: PoolType | null = null;
  private readonly schema: string;
  private readonly embeddingDims: number;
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
    this.schema = config.schema ?? "cliwant_memory";
    this.embeddingDims = config.embeddingDims ?? 1024;
    this.autoMigrate = config.autoMigrate ?? true;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    // Lazy-load `pg` only here so SqliteStore-only deployments don't
    // need it installed.
    const pg = await loadPg();
    this.pool = new pg.Pool({ connectionString: this.connectionString });
    if (this.autoMigrate) {
      await this.migrate();
    }
    this.initialized = true;
  }

  private async migrate(): Promise<void> {
    if (!this.pool) throw new Error("not initialized");
    const dims = this.embeddingDims;
    await this.pool.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${ident(this.schema)}`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${ident(this.schema)}.entries (
        id UUID PRIMARY KEY,
        topic TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('digest','working_set','long_term')),
        title TEXT,
        content TEXT NOT NULL,
        tags TEXT[] NOT NULL DEFAULT '{}',
        pinned BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        embedding vector(${dims})
      )
    `);
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_entries_topic_tier_updated
         ON ${ident(this.schema)}.entries (topic, tier, updated_at DESC)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS idx_entries_topic_pinned
         ON ${ident(this.schema)}.entries (topic, pinned, updated_at DESC)`,
    );
    // HNSW index for cosine. Best-effort — older pgvector versions
    // (< 0.5.0) lack HNSW; in that case fall back to ivfflat.
    try {
      await this.pool.query(
        `CREATE INDEX IF NOT EXISTS idx_entries_embedding_hnsw
           ON ${ident(this.schema)}.entries USING hnsw (embedding vector_cosine_ops)`,
      );
    } catch {
      try {
        await this.pool.query(
          `CREATE INDEX IF NOT EXISTS idx_entries_embedding_ivf
             ON ${ident(this.schema)}.entries USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100)`,
        );
      } catch {
        // No vector index — exact search will work, just slower at
        // large scale.
      }
    }
  }

  async insert(
    input: Omit<MemoryEntry, "id" | "createdAt" | "updatedAt">,
  ): Promise<MemoryEntry> {
    if (!this.pool) throw new Error("not initialized");
    const id = randomUUID();
    const r = await this.pool.query(
      `INSERT INTO ${ident(this.schema)}.entries
        (id, topic, tier, title, content, tags, pinned, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        id,
        input.topic,
        input.tier,
        input.title ?? null,
        input.content,
        input.tags ?? [],
        !!input.pinned,
        input.embedding ? toVectorLiteral(input.embedding) : null,
      ],
    );
    return rowToEntry(r.rows[0]);
  }

  async update(
    id: string,
    patch: Partial<Omit<MemoryEntry, "id" | "createdAt" | "topic">>,
  ): Promise<MemoryEntry | null> {
    if (!this.pool) throw new Error("not initialized");
    const sets: string[] = [];
    const vals: unknown[] = [];
    const push = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (patch.tier !== undefined) push("tier", patch.tier);
    if (patch.title !== undefined) push("title", patch.title);
    if (patch.content !== undefined) push("content", patch.content);
    if (patch.tags !== undefined) push("tags", patch.tags);
    if (patch.pinned !== undefined) push("pinned", patch.pinned);
    if (patch.embedding !== undefined) {
      push(
        "embedding",
        patch.embedding ? toVectorLiteral(patch.embedding) : null,
      );
    }
    if (sets.length === 0) return this.get(id);
    sets.push(`updated_at = NOW()`);
    vals.push(id);
    const r = await this.pool.query(
      `UPDATE ${ident(this.schema)}.entries SET ${sets.join(", ")}
       WHERE id = $${vals.length} RETURNING *`,
      vals,
    );
    return r.rows[0] ? rowToEntry(r.rows[0]) : null;
  }

  async delete(id: string): Promise<boolean> {
    if (!this.pool) throw new Error("not initialized");
    const r = await this.pool.query(
      `DELETE FROM ${ident(this.schema)}.entries WHERE id = $1`,
      [id],
    );
    return ((r as unknown as { rowCount: number }).rowCount ?? 0) > 0;
  }

  async get(id: string): Promise<MemoryEntry | null> {
    if (!this.pool) throw new Error("not initialized");
    const r = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.entries WHERE id = $1`,
      [id],
    );
    return r.rows[0] ? rowToEntry(r.rows[0]) : null;
  }

  async retrieve(query: RetrievalQuery): Promise<RetrievalHit[]> {
    if (!this.pool) throw new Error("not initialized");
    const limit = query.limit ?? 8;
    const tiers = (query.tiers ?? ["working_set", "long_term"]) as MemoryTier[];

    // Pinned-first.
    const pinnedRes = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.entries
       WHERE topic = $1 AND pinned = TRUE AND tier = ANY($2)
       ORDER BY updated_at DESC LIMIT 5`,
      [query.topic, tiers],
    );
    const pinnedHits: RetrievalHit[] = pinnedRes.rows.map((row) => ({
      entry: rowToEntry(row),
      score: 1.0,
      source: "pinned",
    }));

    // Keyword (full-text) — server-side. Always runs since the
    // EmbeddingProvider lives in the server layer; this method is the
    // BM25-equivalent path. The server adds vector hits separately.
    const keywordHits: RetrievalHit[] = [];
    const trimmed = query.query.trim();
    if (trimmed.length > 0) {
      const r = await this.pool.query(
        `SELECT *,
                ts_rank_cd(
                  to_tsvector('english', COALESCE(title, '') || ' ' || content),
                  plainto_tsquery('english', $2)
                ) AS rank
         FROM ${ident(this.schema)}.entries
         WHERE topic = $1
           AND tier = ANY($3)
           AND to_tsvector('english', COALESCE(title, '') || ' ' || content)
               @@ plainto_tsquery('english', $2)
         ORDER BY rank DESC
         LIMIT $4`,
        [query.topic, trimmed, tiers, limit],
      );
      for (const row of r.rows) {
        keywordHits.push({
          entry: rowToEntry(row),
          score: Number(row.rank ?? 0),
          source: "keyword",
        });
      }
    } else {
      const r = await this.pool.query(
        `SELECT * FROM ${ident(this.schema)}.entries
         WHERE topic = $1 AND tier = ANY($2)
         ORDER BY updated_at DESC LIMIT $3`,
        [query.topic, tiers, limit],
      );
      for (const row of r.rows) {
        keywordHits.push({
          entry: rowToEntry(row),
          score: 0.5,
          source: "keyword",
        });
      }
    }

    const seen = new Map<string, RetrievalHit>();
    for (const h of [...pinnedHits, ...keywordHits]) {
      if (!seen.has(h.entry.id)) seen.set(h.entry.id, h);
    }
    const merged = [...seen.values()];
    const filtered = query.anyTags?.length
      ? merged.filter((h) =>
          query.anyTags!.some((t) => h.entry.tags.includes(t)),
        )
      : merged;
    return filtered.slice(0, limit);
  }

  async retrieveByVector(query: {
    topic: string;
    embedding: number[];
    limit?: number;
    tiers?: MemoryTier[];
    anyTags?: string[];
  }): Promise<RetrievalHit[]> {
    if (!this.pool) throw new Error("not initialized");
    const limit = query.limit ?? 8;
    const tiers = (query.tiers ?? ["working_set", "long_term"]) as MemoryTier[];
    const literal = toVectorLiteral(query.embedding);

    // pgvector's <=> is cosine *distance* (0 = identical, 2 = opposite).
    // We invert to similarity (1 - distance) for caller-friendly scoring
    // — higher = better, matching SqliteStore's score scale.
    const r = await this.pool.query(
      `SELECT *,
              1 - (embedding <=> $1::vector) AS similarity
       FROM ${ident(this.schema)}.entries
       WHERE topic = $2
         AND tier = ANY($3)
         AND embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector
       LIMIT $4`,
      [literal, query.topic, tiers, limit * 2],
    );

    const hits: RetrievalHit[] = r.rows.map((row) => ({
      entry: rowToEntry(row),
      score: Number(row.similarity ?? 0),
      source: "vector" as const,
    }));

    const tagFiltered = query.anyTags?.length
      ? hits.filter((h) =>
          query.anyTags!.some((t) => h.entry.tags.includes(t)),
        )
      : hits;

    return tagFiltered.slice(0, limit);
  }

  async getDigest(topic: string): Promise<DigestSnapshot> {
    if (!this.pool) throw new Error("not initialized");
    const active = await this.pool.query(
      `SELECT * FROM ${ident(this.schema)}.entries
       WHERE topic = $1 AND tier = 'digest'
       ORDER BY updated_at DESC LIMIT 1`,
      [topic],
    );
    const archived = await this.pool.query(
      `SELECT COUNT(*)::int AS c FROM ${ident(this.schema)}.entries
       WHERE topic = $1 AND tier = 'long_term' AND 'archived' = ANY(tags)`,
      [topic],
    );
    return {
      topic,
      digest: active.rows[0] ? rowToEntry(active.rows[0]) : null,
      archivedCount: Number(archived.rows[0]?.c ?? 0),
    };
  }

  async getWorkingSet(opts: {
    topic: string;
    limit?: number;
    since?: string;
  }): Promise<WorkingSetSnapshot> {
    if (!this.pool) throw new Error("not initialized");
    const limit = opts.limit ?? 16;
    const r = opts.since
      ? await this.pool.query(
          `SELECT * FROM ${ident(this.schema)}.entries
           WHERE topic = $1 AND tier = 'working_set' AND created_at >= $2
           ORDER BY created_at ASC LIMIT $3`,
          [opts.topic, opts.since, limit],
        )
      : await this.pool.query(
          `SELECT * FROM ${ident(this.schema)}.entries
           WHERE topic = $1 AND tier = 'working_set'
           ORDER BY created_at DESC LIMIT $2`,
          [opts.topic, limit],
        );
    const entries = r.rows.map(rowToEntry);
    if (!opts.since) entries.reverse();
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
    if (!this.pool) throw new Error("not initialized");
    const id = randomUUID();
    const tags = input.tags ?? ["digest", "rolling"];
    // Single transaction: archive existing, insert new.
    const r = await this.pool.query(
      `WITH archived AS (
         UPDATE ${ident(this.schema)}.entries
         SET tier = 'long_term',
             tags = (
               CASE WHEN 'archived' = ANY(tags) THEN tags
                    ELSE array_append(tags, 'archived')
               END
             ),
             updated_at = NOW()
         WHERE topic = $1 AND tier = 'digest'
         RETURNING id
       )
       INSERT INTO ${ident(this.schema)}.entries
         (id, topic, tier, title, content, tags, pinned, embedding)
       VALUES ($2, $1, 'digest', $3, $4, $5, FALSE, $6)
       RETURNING *`,
      [
        input.topic,
        id,
        input.title,
        input.content,
        tags,
        input.embedding ? toVectorLiteral(input.embedding) : null,
      ],
    );
    return rowToEntry(r.rows[0]);
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }
}

async function loadPg(): Promise<{ Pool: new (cfg: { connectionString: string }) => PoolType }> {
  try {
    // `pg` is an optionalDependency — the host installs it only when
    // they actually configure PostgresStore. Dynamic import + cast
    // keeps SqliteStore-only deployments dependency-free.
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

function rowToEntry(row: Record<string, unknown>): MemoryEntry {
  // Postgres returns embedding as a string like "[0.1,0.2,...]" via
  // pgvector, or a number[] via array_to_json. Normalize both.
  let embedding: number[] | null = null;
  if (row.embedding !== null && row.embedding !== undefined) {
    if (Array.isArray(row.embedding)) embedding = row.embedding as number[];
    else if (typeof row.embedding === "string")
      embedding = JSON.parse(row.embedding.replace(/^\[/, "[").replace(/\]$/, "]"));
  }
  return {
    id: String(row.id),
    topic: String(row.topic),
    tier: row.tier as MemoryTier,
    title: row.title === null ? undefined : String(row.title),
    content: String(row.content),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    pinned: !!row.pinned,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
    embedding,
  };
}

function toVectorLiteral(v: number[]): string {
  return `[${v.map((n) => (Number.isFinite(n) ? n.toFixed(8) : "0")).join(",")}]`;
}

function ident(name: string): string {
  // Whitelist Postgres identifier (letters, digits, underscores).
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}
