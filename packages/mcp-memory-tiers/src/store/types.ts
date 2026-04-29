/**
 * Storage and retrieval contracts for the three memory tiers.
 *
 * The tiers map to a stable mental model that any LLM agent benefits
 * from regardless of vendor:
 *
 *   - T1 "digest"        : a single rolling N-day summary of the
 *                          session/topic. Cheap to load on every turn.
 *                          Ideal answer to "where did we leave off?".
 *
 *   - T2 "working_set"   : recent raw entries — last K turns or last K
 *                          minutes — in chronological order. Loaded on
 *                          every turn alongside the digest.
 *
 *   - T3 "long_term"     : the full archive, retrieved on demand via
 *                          semantic + keyword hybrid search.
 *
 * The data model is intentionally narrow: an entry has a `tier`, a
 * `topic` (the agent's notion of "scope" — could be a user id, a
 * client id, a task id, anything), `content`, optional `tags`, and an
 * `embedding`. Everything else is up to the host application.
 */

export type MemoryTier = "digest" | "working_set" | "long_term";

export interface MemoryEntry {
  /** Stable id assigned by the store. */
  id: string;
  /** Caller-supplied scope key. Required. Memory is always
   *  partitioned per topic; cross-topic retrieval is a deliberate
   *  caller decision via a separate API. */
  topic: string;
  tier: MemoryTier;
  /** Free-text title / one-line label. Optional, helps the host
   *  render search results without re-rendering the full content. */
  title?: string;
  content: string;
  tags: string[];
  /** Whether this entry should be pinned into the always-on prompt
   *  even when the tier rotation would otherwise drop it. Operators
   *  use this for client-specific preferences ("CEO is data-driven")
   *  that should survive every digest rebuild. */
  pinned: boolean;
  /** ISO 8601 — server-set on insert / update. */
  createdAt: string;
  updatedAt: string;
  /** Optional 1024-dim embedding (or whatever dimension the host
   *  EmbeddingProvider produced). null means "not yet embedded —
   *  retrieval falls back to keyword match." */
  embedding: number[] | null;
}

export interface RetrievalQuery {
  topic: string;
  /** Free-text query the host wants matched. Empty string means
   *  "give me the most recent / most pinned items" (recency fallback). */
  query: string;
  /** Cap on results. Defaults to 8. */
  limit?: number;
  /** Optional category restriction by tier. By default we search
   *  across long_term + working_set; rarely useful to scope tighter. */
  tiers?: MemoryTier[];
  /** Optional tag include filter (any-match). */
  anyTags?: string[];
}

export interface RetrievalHit {
  entry: MemoryEntry;
  /** Raw similarity score from the underlying retriever. Cosine for
   *  vector hits, BM25 / trigram for keyword hits. Hosts that want a
   *  unified ranking should pass a `rerank` callback to the server. */
  score: number;
  /** Which retrieval path produced this hit. Useful for debugging
   *  / diagnostics — never affects ranking. */
  source: "vector" | "keyword" | "pinned";
}

export interface WorkingSetSnapshot {
  topic: string;
  entries: MemoryEntry[];
  /** Total tokens (approx) the snapshot would inject into a prompt.
   *  Estimated as ceil(content.length / 4) per entry — the same
   *  ratio the OpenAI tokenizer typically lands on for English. */
  approxTokens: number;
}

export interface DigestSnapshot {
  topic: string;
  /** The single most recent digest entry, or null if none has been
   *  authored yet. */
  digest: MemoryEntry | null;
  /** Number of older `digest` rows that were archived (kept around
   *  for audit but no longer surfaced). */
  archivedCount: number;
}

export interface MemoryStore {
  /** One-shot setup. Idempotent — safe to call on every server
   *  start. Creates schema if missing. */
  initialize(): Promise<void>;

  /** Insert a single entry. Returns the assigned id + timestamps. */
  insert(
    input: Omit<MemoryEntry, "id" | "createdAt" | "updatedAt">,
  ): Promise<MemoryEntry>;

  /** Update content / tags / embedding on an existing entry. */
  update(
    id: string,
    patch: Partial<Omit<MemoryEntry, "id" | "createdAt" | "topic">>,
  ): Promise<MemoryEntry | null>;

  /** Hard delete. Returns true if a row was removed. */
  delete(id: string): Promise<boolean>;

  /** Read by id. */
  get(id: string): Promise<MemoryEntry | null>;

  /** Hybrid retrieval — vector top-K (when an embedding column
   *  exists) + keyword fallback, deduplicated. */
  retrieve(query: RetrievalQuery): Promise<RetrievalHit[]>;

  /**
   * Vector-only retrieval. Called by `MemoryTiersServer.retrieve_relevant`
   * AFTER it computed a query embedding via the configured
   * `EmbeddingProvider`. Cosine-similarity ranked, scoped to topic +
   * tier filter. Returns at most `limit` rows; an empty array is the
   * correct response when the corpus has no embeddings.
   *
   * Implementations:
   *   - SqliteStore: in-process scan of NOT NULL embedding rows + cosine
   *     dot product. Indexed by topic so the scan is bounded.
   *   - PostgresStore: native pgvector cosine `<=>` operator with HNSW
   *     index when available, ivfflat otherwise.
   *
   * The keyword/BM25 path stays in `retrieve()`; this method exists so
   * the server can fan out (vector + keyword + pinned) and merge with
   * a stable score scale.
   */
  retrieveByVector(query: {
    topic: string;
    embedding: number[];
    limit?: number;
    tiers?: MemoryTier[];
    anyTags?: string[];
  }): Promise<RetrievalHit[]>;

  /** Read the most recent digest entry for the topic. */
  getDigest(topic: string): Promise<DigestSnapshot>;

  /** Read recent working_set entries in chronological order. The
   *  optional `since` filters by createdAt; without it we return up
   *  to `limit` (default 16) most-recent rows. */
  getWorkingSet(opts: {
    topic: string;
    limit?: number;
    since?: string;
  }): Promise<WorkingSetSnapshot>;

  /** Replace the active digest with a new one and archive the
   *  previous active digest in a single transaction. The host (or
   *  the server's `compact_digest` tool) is responsible for the
   *  summarization step itself; this method just persists the
   *  result atomically so retrievers never see zero digests. */
  setActiveDigest(input: {
    topic: string;
    title: string;
    content: string;
    tags?: string[];
    embedding?: number[] | null;
  }): Promise<MemoryEntry>;

  /** Close any underlying handles. SQLite returns immediately;
   *  Postgres ends the pool. */
  close(): Promise<void>;
}
