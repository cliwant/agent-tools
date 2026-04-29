/**
 * ApprovalQueueServer — a Model Context Protocol server that exposes
 * a human-in-the-loop approval queue as a stable tool surface usable
 * from any MCP host (Claude Desktop / Code, Codex CLI, Gemini CLI,
 * Cursor, Cline).
 *
 * Tool surface (all input/output validated by zod):
 *
 *   queue_for_approval   — agent enqueues an action for human review
 *   get_pending          — reviewer lists pending items, sorted by
 *                          priority + deadline
 *   get_decision         — read the current state of an item
 *   approve              — reviewer marks approved
 *   reject               — reviewer marks rejected
 *   modify               — reviewer approves with an inline patch
 *                          (the patch is shallow-merged into content)
 *   wait_for_decision    — agent long-polls (default 30s, max 120s)
 *                          for a decision; returns immediately if
 *                          already settled, with `timed_out=true` on
 *                          timeout
 *   list_history         — paginated audit trail of decisions
 *
 * The server is instantiated by the bin script with an
 * `ApprovalStore`, then transported over stdio (the MCP standard).
 * Hosts that already run their own MCP server can import
 * `ApprovalQueueServer` directly and connect their own transport.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type {
  ApprovalItem,
  ApprovalStatus,
  ApprovalStore,
} from "./store/types.js";

export interface ServerConfig {
  store: ApprovalStore;
  /** Server name advertised to MCP hosts. Defaults to
   *  "cliwant-approval-queue". */
  name?: string;
  version?: string;
}

const STATUS_ENUM = z.enum(["pending", "approved", "rejected", "modified"]);

const QueueInputSchema = z.object({
  topic: z.string().min(1).describe(
    "Scope key — every item is partitioned by topic. Use a stable identifier (user id, client id, project id, workflow id) so reviewers only see their own queue.",
  ),
  kind: z.string().min(1).describe(
    "Free-form taxonomy label (e.g. 'email_send', 'commit_push', 'tax_filing'). Used for filtering in get_pending and list_history.",
  ),
  title: z.string().min(1).max(200).describe(
    "Short human-readable label surfaced in dashboards.",
  ),
  content: z.record(z.unknown()).describe(
    "Arbitrary JSON payload — the actual deliverable / draft / proposed action the reviewer needs to evaluate.",
  ),
  metadata: z.record(z.unknown()).optional().describe(
    "Optional priority hints. Recognized keys: severity ('high'|'medium'|'low' or 0..100), caller_weight (0..100). Anything else is opaque.",
  ),
  priority: z.number().min(0).max(100).optional().describe(
    "When provided, overrides the metadata-derived score and is used as-is (clamped to 0..100).",
  ),
  deadline: z.string().datetime().optional().describe(
    "ISO 8601 deadline. Contributes to priority and surfaces as a sort key in get_pending.",
  ),
});

const PendingInputSchema = z.object({
  topic: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(32),
  kind_filter: z.array(z.string()).optional(),
});

const TopicIdInputSchema = z.object({
  topic: z.string().min(1),
  id: z.string().min(1),
});

const VerdictInputSchema = z.object({
  topic: z.string().min(1),
  id: z.string().min(1),
  reviewer_note: z.string().max(4000).optional(),
});

const ModifyInputSchema = z.object({
  topic: z.string().min(1),
  id: z.string().min(1),
  patch: z.record(z.unknown()).describe(
    "Object shallow-merged into the item's content. Keys present in patch overwrite keys in content; other keys are preserved.",
  ),
  reviewer_note: z.string().max(4000).optional(),
});

const WaitInputSchema = z.object({
  topic: z.string().min(1),
  id: z.string().min(1),
  timeout_seconds: z.number().int().min(1).max(120).default(30).describe(
    "Maximum wait in seconds. Capped at 120 (two minutes) to keep stdio JSON-RPC requests sane. Returns immediately if the item is already settled.",
  ),
});

const HistoryInputSchema = z.object({
  topic: z.string().min(1),
  status_filter: z.array(STATUS_ENUM).optional(),
  since: z.string().datetime().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
});

type ToolInputSchema = Tool["inputSchema"];
function asInputSchema(s: Record<string, unknown>): ToolInputSchema {
  return s as unknown as ToolInputSchema;
}

const TOOLS: Tool[] = [
  {
    name: "queue_for_approval",
    description:
      "Agent enqueues an action that should not happen without human review (send email, push commit, file return, charge card). The agent supplies enough payload in `content` for the reviewer to evaluate. Returns the assigned approval id and computed priority.",
    inputSchema: asInputSchema(zodToJsonSchema(QueueInputSchema)),
  },
  {
    name: "get_pending",
    description:
      "Reviewer reads the most-prioritised pending items in a topic. Sort: priority desc, deadline asc (null deadlines last), createdAt asc. Use kind_filter to scope to one type of action.",
    inputSchema: asInputSchema(zodToJsonSchema(PendingInputSchema)),
  },
  {
    name: "get_decision",
    description:
      "Read the current state of an item by id. Topic-isolated: returns null if the item exists in a different topic.",
    inputSchema: asInputSchema(zodToJsonSchema(TopicIdInputSchema)),
  },
  {
    name: "approve",
    description:
      "Mark an item approved. Idempotent — calling on an already-settled item returns the existing row unchanged. Optional reviewer_note is stored on the item and on the audit event.",
    inputSchema: asInputSchema(zodToJsonSchema(VerdictInputSchema)),
  },
  {
    name: "reject",
    description:
      "Mark an item rejected. Same idempotency contract as approve. Reviewer notes are stored verbatim for the audit trail.",
    inputSchema: asInputSchema(zodToJsonSchema(VerdictInputSchema)),
  },
  {
    name: "modify",
    description:
      "Approve with an inline patch. The patch object is shallow-merged into the item's content (patch keys win). The item moves to 'approved' with was_modified=true and a 'modified' event records the patch verbatim.",
    inputSchema: asInputSchema(zodToJsonSchema(ModifyInputSchema)),
  },
  {
    name: "wait_for_decision",
    description:
      "Long-poll for a decision. Returns immediately if the item is already settled. Otherwise waits up to timeout_seconds (default 30, max 120). On timeout returns the current pending row with timed_out=true so the caller can re-queue / escalate / fall back.",
    inputSchema: asInputSchema(zodToJsonSchema(WaitInputSchema)),
  },
  {
    name: "list_history",
    description:
      "Paginated audit trail of decisions in a topic. By default returns settled states (approved + rejected + modified) ordered by updated_at desc. The total count of matching rows is returned alongside the page so the host can render pagination.",
    inputSchema: asInputSchema(zodToJsonSchema(HistoryInputSchema)),
  },
];

export class ApprovalQueueServer {
  private readonly store: ApprovalStore;
  private readonly server: Server;

  constructor(config: ServerConfig) {
    this.store = config.store;
    this.server = new Server(
      {
        name: config.name ?? "cliwant-approval-queue",
        version: config.version ?? "0.1.0",
      },
      { capabilities: { tools: {} } },
    );
    this.registerHandlers();
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS,
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: rawArgs } = req.params;
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      try {
        switch (name) {
          case "queue_for_approval": {
            const input = QueueInputSchema.parse(args);
            const item = await this.store.queue({
              topic: input.topic,
              kind: input.kind,
              title: input.title,
              content: input.content,
              metadata: input.metadata,
              priority: input.priority,
              deadline: input.deadline ?? null,
            });
            return ok({ item: serializeItem(item) });
          }
          case "get_pending": {
            const input = PendingInputSchema.parse(args);
            const items = await this.store.getPending({
              topic: input.topic,
              limit: input.limit,
              kindFilter: input.kind_filter,
            });
            return ok({ items: items.map(serializeItem) });
          }
          case "get_decision": {
            const input = TopicIdInputSchema.parse(args);
            const item = await this.store.getById(input.topic, input.id);
            return ok({ item: item ? serializeItem(item) : null });
          }
          case "approve": {
            const input = VerdictInputSchema.parse(args);
            const item = await this.store.approve(
              input.topic,
              input.id,
              input.reviewer_note,
            );
            return ok({ item: item ? serializeItem(item) : null });
          }
          case "reject": {
            const input = VerdictInputSchema.parse(args);
            const item = await this.store.reject(
              input.topic,
              input.id,
              input.reviewer_note,
            );
            return ok({ item: item ? serializeItem(item) : null });
          }
          case "modify": {
            const input = ModifyInputSchema.parse(args);
            const item = await this.store.modify(
              input.topic,
              input.id,
              input.patch,
              input.reviewer_note,
            );
            return ok({ item: item ? serializeItem(item) : null });
          }
          case "wait_for_decision": {
            const input = WaitInputSchema.parse(args);
            const { item, timedOut } = await this.store.waitForDecision(
              input.topic,
              input.id,
              input.timeout_seconds * 1000,
            );
            return ok({
              item: item ? serializeItem(item) : null,
              timed_out: timedOut,
            });
          }
          case "list_history": {
            const input = HistoryInputSchema.parse(args);
            const { items, total } = await this.store.listHistory({
              topic: input.topic,
              statusFilter: input.status_filter as ApprovalStatus[] | undefined,
              since: input.since,
              limit: input.limit,
              offset: input.offset,
            });
            return ok({
              items: items.map(serializeItem),
              total,
              limit: input.limit,
              offset: input.offset,
            });
          }
          default:
            return err(`unknown tool: ${name}`);
        }
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    });
  }

  /**
   * Connect the server to a stdio transport. Used by the bin entry
   * script. Hosts that embed the server in their own process can
   * skip this and connect a custom transport.
   */
  async connectStdio(): Promise<void> {
    await this.store.initialize();
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }

  /** Internal accessor for tests / advanced hosts. */
  get rawServer(): Server {
    return this.server;
  }
}

// ─────────────────────────────────────────────────────────────────
// Helpers.

function serializeItem(item: ApprovalItem): Record<string, unknown> {
  // Convert the camelCase TS shape to the snake_case shape the MCP
  // surface advertises so JSON consumers see consistent field names.
  return {
    id: item.id,
    topic: item.topic,
    kind: item.kind,
    title: item.title,
    content: item.content,
    metadata: item.metadata,
    priority: item.priority,
    deadline: item.deadline,
    status: item.status,
    reviewed_at: item.reviewedAt,
    reviewer_note: item.reviewerNote,
    was_modified: item.wasModified,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  };
}

function ok(payload: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: true, ...toJsonObject(payload) }, null, 2),
      },
    ],
  };
}

function err(message: string): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
} {
  return {
    content: [
      { type: "text", text: JSON.stringify({ ok: false, error: message }) },
    ],
    isError: true,
  };
}

function toJsonObject(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return {};
  if (typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return { result: v };
}

/**
 * Lightweight zod → JSON Schema converter. Same shape as the one in
 * `mcp-memory-tiers` — covers the zod constructs we use here without
 * pulling in a full ajv-style dependency.
 */
function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return zToJson(schema);
}

function zToJson(s: z.ZodTypeAny): Record<string, unknown> {
  if (s instanceof z.ZodObject) {
    const shape = (s as z.ZodObject<z.ZodRawShape>).shape;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(shape)) {
      properties[k] = zToJson(v as z.ZodTypeAny);
      if (!(v instanceof z.ZodOptional) && !(v instanceof z.ZodDefault)) {
        required.push(k);
      }
    }
    return {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
    };
  }
  if (s instanceof z.ZodString) {
    const out: Record<string, unknown> = { type: "string" };
    const desc = (s as z.ZodString).description;
    if (desc) out.description = desc;
    return out;
  }
  if (s instanceof z.ZodNumber) {
    const out: Record<string, unknown> = { type: "number" };
    const desc = (s as z.ZodNumber).description;
    if (desc) out.description = desc;
    return out;
  }
  if (s instanceof z.ZodBoolean) {
    const out: Record<string, unknown> = { type: "boolean" };
    const desc = (s as z.ZodBoolean).description;
    if (desc) out.description = desc;
    return out;
  }
  if (s instanceof z.ZodEnum) {
    return {
      type: "string",
      enum: (s as z.ZodEnum<[string, ...string[]]>).options,
    };
  }
  if (s instanceof z.ZodArray) {
    return {
      type: "array",
      items: zToJson((s as z.ZodArray<z.ZodTypeAny>).element),
    };
  }
  if (s instanceof z.ZodRecord) {
    return { type: "object", additionalProperties: true };
  }
  if (s instanceof z.ZodOptional) {
    return zToJson((s as z.ZodOptional<z.ZodTypeAny>).unwrap());
  }
  if (s instanceof z.ZodDefault) {
    return zToJson((s as z.ZodDefault<z.ZodTypeAny>)._def.innerType);
  }
  return {};
}
