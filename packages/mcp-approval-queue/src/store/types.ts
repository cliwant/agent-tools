/**
 * Storage and retrieval contracts for the approval queue.
 *
 * Mental model:
 *
 *   - An *approval item* is something an agent wants to do that should not
 *     happen without a human review (send an email, push a commit, file a
 *     tax return, charge a card). The agent enqueues the action with
 *     enough payload (`content`) for the human to evaluate it; the human
 *     approves / rejects / modifies; the agent picks up the verdict.
 *
 *   - Every item is partitioned by `topic` — the same isolation primitive
 *     used by `@cliwant/mcp-memory-tiers`. A topic is the agent's notion
 *     of scope: a user id, a client id, a workflow id, a session id —
 *     whatever stays stable across turns. Cross-topic reads are
 *     impossible by API construction.
 *
 *   - State transitions are append-only in the audit trail. The current
 *     status of an item is a projection over its events, so a regulator
 *     can replay every step (queued → approved / rejected / modified)
 *     with timestamps.
 *
 * The data model is intentionally narrow: an item has a stable id, the
 * payload (`content`), some metadata for prioritisation (`severity`,
 * `caller_weight`, `deadline`), and a current status. Everything else
 * is up to the host application.
 */

/** Lifecycle states an approval item can be in. */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "modified";

/** Discriminator for the kind of action being approved. The set is open —
 *  callers pick whatever taxonomy fits their app. We just persist the
 *  string. */
export type ApprovalKind = string;

export interface ApprovalItem {
  /** Stable id assigned by the store. */
  id: string;
  /** Caller-supplied scope key. Required. Topic is the isolation
   *  boundary; cross-topic queries are impossible by construction. */
  topic: string;
  /** Free-form caller-supplied label like "email_send", "commit_push",
   *  "tax_filing". Used for filtering in `get_pending` and `list_history`. */
  kind: ApprovalKind;
  /** Short human-readable label for the item. Surfaced in dashboards. */
  title: string;
  /** Arbitrary JSON payload — the actual deliverable / draft / proposed
   *  action. The reviewer sees this, can modify it, and the agent picks
   *  up the (possibly modified) version once a verdict is recorded. */
  content: Record<string, unknown>;
  /** Optional metadata used by the priority scorer (severity,
   *  caller_weight, etc.) and the host's UI. */
  metadata: Record<string, unknown>;
  /** 0..100 priority. Either passed in by the caller or computed from
   *  `metadata` + `deadline` at enqueue time. */
  priority: number;
  /** ISO 8601 deadline. When non-null, contributes to the priority
   *  score and surfaces as a sort key in `get_pending`. */
  deadline: string | null;
  /** Current status. Updated by approve / reject / modify. */
  status: ApprovalStatus;
  /** When the human acted on this item. */
  reviewedAt: string | null;
  /** Optional free-text from the reviewer (rationale, follow-up notes). */
  reviewerNote: string | null;
  /** True if the reviewer applied an inline patch via `modify`. */
  wasModified: boolean;
  /** ISO 8601 — server-set on enqueue. */
  createdAt: string;
  /** ISO 8601 — server-set on every mutation. */
  updatedAt: string;
}

/** Audit log row appended on every state transition. The full sequence
 *  for a given item is recoverable by filtering on `itemId` and
 *  ordering by `at`. */
export interface ApprovalEvent {
  id: string;
  itemId: string;
  topic: string;
  /** What changed: "queued" (creation) | "approved" | "rejected" |
   *  "modified". The string is open in case the host wants to extend
   *  it; the server only emits the four built-in values. */
  type: string;
  /** ISO 8601 timestamp of the transition. */
  at: string;
  /** Optional reviewer note carried over from approve / reject /
   *  modify so the audit row stands alone. */
  reviewerNote: string | null;
  /** For `modified`, the patch object that was merged into `content`.
   *  Null otherwise. */
  patch: Record<string, unknown> | null;
}

export interface QueueInput {
  topic: string;
  kind: ApprovalKind;
  title: string;
  content: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  /** When omitted, the priority is computed from metadata + deadline.
   *  When provided, it is clamped to [0, 100] and used as-is. */
  priority?: number;
  /** ISO 8601 deadline. Optional. */
  deadline?: string | null;
}

export interface PendingQuery {
  topic: string;
  /** Cap. Defaults to 32. */
  limit?: number;
  /** Optional kind whitelist. */
  kindFilter?: ApprovalKind[];
}

export interface HistoryQuery {
  topic: string;
  /** Optional status whitelist. When omitted, every settled state is
   *  returned (approved + rejected + modified). Use ["pending"] only if
   *  you want to mix in still-open items. */
  statusFilter?: ApprovalStatus[];
  /** ISO 8601 lower bound on `updatedAt`. */
  since?: string;
  /** Cap. Defaults to 100. */
  limit?: number;
  /** Pagination — skip the first N rows after applying `since`. */
  offset?: number;
}

export interface ApprovalStore {
  /** One-shot setup. Idempotent. Creates schema if missing. */
  initialize(): Promise<void>;

  /** Insert a new pending item. Computes priority if not provided.
   *  Appends a `queued` event in the same transaction. */
  queue(input: QueueInput): Promise<ApprovalItem>;

  /** Read the most-prioritised pending items in a topic. Sort order:
   *  priority desc, deadline asc (null deadlines sort last), createdAt
   *  asc. */
  getPending(query: PendingQuery): Promise<ApprovalItem[]>;

  /** Read a single item by id. Topic-isolated: returns null if the item
   *  exists but lives in a different topic. */
  getById(topic: string, id: string): Promise<ApprovalItem | null>;

  /** Mark an item approved. No-op if it's already settled — returns the
   *  current row unchanged. Appends an `approved` event. */
  approve(topic: string, id: string, reviewerNote?: string): Promise<ApprovalItem | null>;

  /** Mark an item rejected. Same idempotency contract as `approve`. */
  reject(topic: string, id: string, reviewerNote?: string): Promise<ApprovalItem | null>;

  /** Approve + apply an inline patch to `content`. The patch is shallow-
   *  merged: keys present in `patch` overwrite keys in `content`. The
   *  item moves to `approved` with `wasModified=true` and a `modified`
   *  event records the patch verbatim. */
  modify(
    topic: string,
    id: string,
    patch: Record<string, unknown>,
    reviewerNote?: string,
  ): Promise<ApprovalItem | null>;

  /** Long-poll for a decision. Returns the current row when status
   *  changes from `pending`, or once the timeout elapses. The fact that
   *  the timeout was hit is signalled to the caller via the second
   *  tuple value (`timedOut`). The store is responsible for releasing
   *  any underlying listener / interval; it must not leak resources. */
  waitForDecision(
    topic: string,
    id: string,
    timeoutMs: number,
  ): Promise<{ item: ApprovalItem | null; timedOut: boolean }>;

  /** Paginated read of the per-topic audit history, joined with the
   *  current item state for convenience. */
  listHistory(query: HistoryQuery): Promise<{
    items: ApprovalItem[];
    /** Total count matching the filter, before `offset` / `limit`.
     *  Useful for the host's pagination UI. */
    total: number;
  }>;

  /** Read raw events for an item — useful for the regulator-replay
   *  workflow. Ordered by `at` ascending. */
  listEvents(topic: string, id: string): Promise<ApprovalEvent[]>;

  /** Close any underlying handles. */
  close(): Promise<void>;
}
