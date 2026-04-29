/**
 * MemoryTiersServer — a Model Context Protocol server that exposes
 * the three memory tiers as a stable tool surface usable from any
 * MCP host (Claude Desktop / Code, Cursor, Cline, Codex CLI, the
 * Gemini CLI, etc.).
 *
 * Tool surface (all input/output validated by zod):
 *
 *   store_context         — insert a single entry into a tier
 *   update_context        — patch an existing entry by id
 *   delete_context        — hard-delete by id
 *   get_context           — read by id
 *   retrieve_relevant     — hybrid vector + keyword retrieval
 *   get_digest            — read the active rolling digest
 *   set_active_digest     — replace the digest atomically (archives
 *                           the previous one)
 *   get_working_set       — read recent working_set entries
 *
 * The server is instantiated by the bin script with a Store and an
 * EmbeddingProvider, then transported over stdio (the MCP standard).
 * Hosts that already run their own MCP server can import
 * `MemoryTiersServer` directly and `register(...)` it onto their
 * existing transport.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { EmbeddingProvider } from "./embedding/types.js";
import { NullEmbeddingProvider } from "./embedding/null.js";
import type { MemoryStore, MemoryTier } from "./store/types.js";

export interface ServerConfig {
  store: MemoryStore;
  embedding?: EmbeddingProvider;
  /** Server name advertised to MCP hosts. Defaults to
   *  "cliwant-memory-tiers". */
  name?: string;
  version?: string;
}

const TIER_ENUM = z.enum(["digest", "working_set", "long_term"]);

const StoreInputSchema = z.object({
  topic: z.string().min(1).describe(
    "Scope key — every entry is partitioned by topic. Use a stable identifier (user id, client id, project id, session id) so retrieval stays scoped.",
  ),
  tier: TIER_ENUM.describe(
    "digest = single rolling summary; working_set = recent raw entries; long_term = the searchable archive.",
  ),
  title: z.string().max(200).optional().describe(
    "One-line label that helps the host render search results without re-rendering the full content.",
  ),
  content: z.string().min(1).describe("The fact / decision / quote to remember."),
  tags: z.array(z.string()).default([]).describe(
    "Optional category tags. Useful filters: 'preference', 'decision', 'meeting', 'metric'.",
  ),
  pinned: z.boolean().default(false).describe(
    "When true, this entry is always returned first in retrieval (e.g. operator preferences that should never fall off recall).",
  ),
});

const RetrieveInputSchema = z.object({
  topic: z.string().min(1),
  query: z.string().describe(
    "Free-text retrieval query. Empty string returns the most recent / pinned items (recency fallback).",
  ),
  limit: z.number().int().min(1).max(50).default(8),
  tiers: z.array(TIER_ENUM).optional(),
  any_tags: z.array(z.string()).optional(),
});

const SetDigestInputSchema = z.object({
  topic: z.string().min(1),
  title: z.string().min(1).max(200),
  content: z.string().min(1),
  tags: z.array(z.string()).optional(),
});

const GetDigestInputSchema = z.object({ topic: z.string().min(1) });

const GetWorkingSetInputSchema = z.object({
  topic: z.string().min(1),
  limit: z.number().int().min(1).max(64).default(16),
  since: z.string().datetime().optional(),
});

const UpdateInputSchema = z.object({
  id: z.string().min(1),
  tier: TIER_ENUM.optional(),
  title: z.string().max(200).optional(),
  content: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  pinned: z.boolean().optional(),
});

const IdInputSchema = z.object({ id: z.string().min(1) });

// MCP `Tool.inputSchema` requires a literal `{ type: "object", ... }`
// shape. We build the JSON via zToJson (which always returns
// `type: "object"` for ZodObject inputs) and narrow with this helper.
type ToolInputSchema = Tool["inputSchema"];
function asInputSchema(s: Record<string, unknown>): ToolInputSchema {
  return s as unknown as ToolInputSchema;
}

const TOOLS: Tool[] = [
  {
    name: "store_context",
    description:
      "Persist a single fact / decision / preference into the memory store. Pick the tier that matches the content's lifetime: 'working_set' for recent turns, 'long_term' for facts you want to find later, 'digest' for the rolling summary (use set_active_digest for that — store_context for digest is rare).",
    inputSchema: asInputSchema(zodToJsonSchema(StoreInputSchema)),
  },
  {
    name: "retrieve_relevant",
    description:
      "Hybrid retrieval (pinned-first → vector top-K when an embedding provider is configured → keyword/BM25). Returns up to `limit` entries scoped to the topic. Use empty `query` to get the most recent + pinned entries.",
    inputSchema: asInputSchema(zodToJsonSchema(RetrieveInputSchema)),
  },
  {
    name: "get_digest",
    description:
      "Return the currently active rolling-summary entry for a topic, or null if none has been authored yet.",
    inputSchema: asInputSchema(zodToJsonSchema(GetDigestInputSchema)),
  },
  {
    name: "set_active_digest",
    description:
      "Atomically replace the active digest with a new summary. Previous digest entries are archived (kept in long_term, tagged 'archived') so retrieval only ever sees the freshest one but auditors can replay history.",
    inputSchema: asInputSchema(zodToJsonSchema(SetDigestInputSchema)),
  },
  {
    name: "get_working_set",
    description:
      "Return recent working_set entries in chronological order. Used at the start of a turn to load 'what just happened' alongside the digest.",
    inputSchema: asInputSchema(zodToJsonSchema(GetWorkingSetInputSchema)),
  },
  {
    name: "update_context",
    description: "Patch an existing entry by id. Useful for correcting a memory or changing pinned status.",
    inputSchema: asInputSchema(zodToJsonSchema(UpdateInputSchema)),
  },
  {
    name: "delete_context",
    description: "Hard-delete an entry by id. Returns ok:true if a row was removed.",
    inputSchema: asInputSchema(zodToJsonSchema(IdInputSchema)),
  },
  {
    name: "get_context",
    description: "Read a single entry by id.",
    inputSchema: asInputSchema(zodToJsonSchema(IdInputSchema)),
  },
];

export class MemoryTiersServer {
  private readonly store: MemoryStore;
  private readonly embedding: EmbeddingProvider;
  private readonly server: Server;

  constructor(config: ServerConfig) {
    this.store = config.store;
    this.embedding = config.embedding ?? new NullEmbeddingProvider();
    this.server = new Server(
      {
        name: config.name ?? "cliwant-memory-tiers",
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
          case "store_context": {
            const input = StoreInputSchema.parse(args);
            const embedding =
              input.content && this.embedding.dims > 0
                ? await this.embedding.embed(input.content)
                : null;
            const entry = await this.store.insert({
              topic: input.topic,
              tier: input.tier,
              title: input.title,
              content: input.content,
              tags: input.tags,
              pinned: input.pinned,
              embedding,
            });
            return ok({ entry });
          }
          case "retrieve_relevant": {
            const input = RetrieveInputSchema.parse(args);
            const queryEmbedding =
              input.query && this.embedding.dims > 0
                ? await this.embedding.embed(input.query)
                : null;

            // Hybrid retrieval — vector + keyword + pinned, deduped
            // and merged with stable score scaling.
            //
            //   - keyword/BM25 + pinned come from `store.retrieve()`
            //   - vector hits come from `store.retrieveByVector()`,
            //     only when we successfully computed a query
            //     embedding (otherwise we fall through to keyword-
            //     only, which is the zero-config default).
            //
            // Merge policy: prefer the highest-priority source per
            // entry id (pinned > vector > keyword). Final ranking is
            // by score, with pinned scores normalized to 1.0 so they
            // always lead.
            const [keywordAndPinned, vectorHits] = await Promise.all([
              this.store.retrieve({
                topic: input.topic,
                query: input.query,
                limit: input.limit,
                tiers: input.tiers as MemoryTier[] | undefined,
                anyTags: input.any_tags,
              }),
              queryEmbedding
                ? this.store.retrieveByVector({
                    topic: input.topic,
                    embedding: queryEmbedding,
                    limit: input.limit,
                    tiers: input.tiers as MemoryTier[] | undefined,
                    anyTags: input.any_tags,
                  })
                : Promise.resolve([] as Awaited<
                    ReturnType<typeof this.store.retrieveByVector>
                  >),
            ]);

            const seen = new Map<string, (typeof keywordAndPinned)[number]>();
            // Pinned wins always; the keyword-and-pinned array
            // already prepends pinned hits, so iterate it first.
            for (const h of keywordAndPinned) {
              if (!seen.has(h.entry.id)) seen.set(h.entry.id, h);
            }
            // Vector hits fill in semantically-relevant entries that
            // BM25 missed (the whole point of having an embedding
            // provider).
            for (const h of vectorHits) {
              if (!seen.has(h.entry.id)) seen.set(h.entry.id, h);
            }
            const merged = [...seen.values()];
            // Sort: pinned first (score 1.0), then by score desc.
            merged.sort((a, b) => {
              if (a.source === "pinned" && b.source !== "pinned") return -1;
              if (b.source === "pinned" && a.source !== "pinned") return 1;
              return b.score - a.score;
            });
            const hits = merged.slice(0, input.limit);

            return ok({
              hits,
              embedding_provider: this.embedding.name,
              vector_path_active: queryEmbedding !== null,
              limit: input.limit,
            });
          }
          case "get_digest": {
            const input = GetDigestInputSchema.parse(args);
            const snap = await this.store.getDigest(input.topic);
            return ok(snap);
          }
          case "set_active_digest": {
            const input = SetDigestInputSchema.parse(args);
            const embedding =
              this.embedding.dims > 0
                ? await this.embedding.embed(input.content)
                : null;
            const entry = await this.store.setActiveDigest({
              ...input,
              embedding,
            });
            return ok({ entry });
          }
          case "get_working_set": {
            const input = GetWorkingSetInputSchema.parse(args);
            const snap = await this.store.getWorkingSet(input);
            return ok(snap);
          }
          case "update_context": {
            const input = UpdateInputSchema.parse(args);
            const { id, ...patch } = input;
            const entry = await this.store.update(id, patch);
            return ok({ entry });
          }
          case "delete_context": {
            const input = IdInputSchema.parse(args);
            const removed = await this.store.delete(input.id);
            return ok({ removed });
          }
          case "get_context": {
            const input = IdInputSchema.parse(args);
            const entry = await this.store.get(input.id);
            return ok({ entry });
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

/** Helper: convert a result payload into MCP `content` shape. */
function ok(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [
      { type: "text", text: JSON.stringify({ ok: true, ...toJsonObject(payload) }, null, 2) },
    ],
  };
}

function err(message: string): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
} {
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
    isError: true,
  };
}

function toJsonObject(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return {};
  if (typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return { result: v };
}

/**
 * Lightweight zod → JSON Schema converter. The MCP SDK accepts a
 * generic `inputSchema: Record<string, unknown>` so we don't need
 * the full ajv dependency — we just need a valid Draft-2020 object
 * shape covering the input zod we use here.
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
    return { type: "object", properties, ...(required.length ? { required } : {}) };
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
    return { type: "string", enum: (s as z.ZodEnum<[string, ...string[]]>).options };
  }
  if (s instanceof z.ZodArray) {
    return {
      type: "array",
      items: zToJson((s as z.ZodArray<z.ZodTypeAny>).element),
    };
  }
  if (s instanceof z.ZodOptional) {
    return zToJson((s as z.ZodOptional<z.ZodTypeAny>).unwrap());
  }
  if (s instanceof z.ZodDefault) {
    return zToJson((s as z.ZodDefault<z.ZodTypeAny>)._def.innerType);
  }
  return {};
}
