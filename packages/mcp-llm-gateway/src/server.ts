/**
 * LLMGatewayServer — a Model Context Protocol server that exposes a
 * vendor-agnostic LLM surface (chat / embed / list_models /
 * get_health) over stdio.
 *
 * Tool surface (all input/output validated by zod):
 *
 *   chat               — one-shot chat completion with provider fallback
 *   chat_stream        — same as chat but emits delta events (host
 *                        support for streamed tool responses varies;
 *                        most hosts call this exactly like `chat` and
 *                        receive the final text)
 *   embed              — embedding generation with provider fallback
 *   list_models        — return the configured catalog
 *   get_health         — per-provider liveness probe
 *
 * The server is instantiated by the bin script with a resolved set of
 * providers, then transported over stdio. Hosts that already run their
 * own MCP server can import `LLMGatewayServer` directly and register
 * it onto their existing transport.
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
  ChatMessage,
  ChatProvider,
  CompleteRequest,
  EmbeddingProvider,
  HealthResult,
  ProviderName,
  ToolDefinition,
} from "./types.js";
import { MODEL_CATALOG } from "./models.js";

export interface ServerConfig {
  chat: ChatProvider;
  embedding?: EmbeddingProvider | null;
  /**
   * Providers whose configuration was detected, used by `get_health`
   * to know which backends to probe. Keys for which configured=false
   * are skipped and reported as "not configured".
   */
  configured?: Partial<Record<ProviderName, boolean>>;
  name?: string;
  version?: string;
}

// ─── Zod schemas ──────────────────────────────────────────────────────

const ContentBlockSchema: z.ZodType<unknown> = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.unknown()),
  }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.string(),
    is_error: z.boolean().optional(),
  }),
]);

const MessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(ContentBlockSchema)]),
});

const ToolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.object({
    type: z.literal("object"),
    properties: z.record(z.unknown()),
    required: z.array(z.string()).optional(),
  }),
});

const OutputSchemaSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  schema: z.object({
    type: z.literal("object"),
    properties: z.record(z.unknown()),
    required: z.array(z.string()).optional(),
  }),
});

const ChatInputSchema = z.object({
  messages: z
    .array(MessageSchema)
    .min(1)
    .describe(
      "Anthropic-shaped conversation. First entry should be role:user; alternate roles thereafter.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      "Optional model id. Naming follows the chosen provider — Anthropic uses bare ids, OpenRouter uses vendor-prefixed (anthropic/...).",
    ),
  max_tokens: z
    .number()
    .int()
    .min(1)
    .max(8192)
    .default(1024)
    .describe("Maximum output tokens. Defaults to 1024."),
  system: z
    .string()
    .default("")
    .describe(
      "System prompt. Cached as ephemeral on the Anthropic-compatible providers (system prompts cached at ~90% off after the first call).",
    ),
  tools: z
    .array(ToolDefinitionSchema)
    .optional()
    .describe(
      "Optional tool definitions. The model decides whether to call them; the host is responsible for executing the call and replying with tool_result.",
    ),
  output_schema: OutputSchemaSchema.optional().describe(
    "When set, forces the model to return a tool_use block matching this schema. The response text becomes JSON-stringified input — caller can JSON.parse safely.",
  ),
});

const EmbedInputSchema = z.object({
  text: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .describe(
      "Single string or array of strings to embed. Arrays are batched in one provider call.",
    ),
  model: z.string().optional().describe("Optional embedding model id."),
});

const HealthInputSchema = z.object({});

const ListModelsInputSchema = z.object({});

// ─── Helper: Zod → JSON Schema (minimal) ─────────────────────────────

type ToolInputSchema = Tool["inputSchema"];

function asInputSchema(s: Record<string, unknown>): ToolInputSchema {
  return s as unknown as ToolInputSchema;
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
  if (s instanceof z.ZodUnion) {
    // Best-effort — unions reduce to oneOf on JSON Schema.
    const opts = (s as z.ZodUnion<[z.ZodTypeAny, ...z.ZodTypeAny[]]>).options;
    return { oneOf: opts.map((o) => zToJson(o)) };
  }
  if (s instanceof z.ZodRecord) {
    return { type: "object" };
  }
  return {};
}

// ─── Tools ────────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "chat",
    description:
      "Send a chat completion. The gateway routes through the configured primary provider and falls back to alternates on transient errors (5xx / 429 / network / Anthropic credit-balance). Supports tool_use, prompt caching, and structured output via output_schema.",
    inputSchema: asInputSchema(zToJson(ChatInputSchema)),
  },
  {
    name: "chat_stream",
    description:
      "Like `chat` but streams the response. Most MCP hosts buffer the result and return the final text — the streaming benefit is mainly for transports that surface intermediate deltas. Behaviour is otherwise identical to `chat`.",
    inputSchema: asInputSchema(zToJson(ChatInputSchema)),
  },
  {
    name: "embed",
    description:
      "Generate an embedding for a string or array of strings. Falls back across configured embedding providers (OpenAI → Voyage). Errors cleanly when no embedding key is configured.",
    inputSchema: asInputSchema(zToJson(EmbedInputSchema)),
  },
  {
    name: "list_models",
    description:
      "Return the gateway's static model catalog with capabilities, context windows, and per-token pricing. Use this to populate a model picker.",
    inputSchema: asInputSchema(zToJson(ListModelsInputSchema)),
  },
  {
    name: "get_health",
    description:
      "Probe each configured provider with a tiny request and return a per-provider liveness summary (ok, latency_ms, last_error). Use as a smoke check before routing critical traffic.",
    inputSchema: asInputSchema(zToJson(HealthInputSchema)),
  },
];

// ─── Server ───────────────────────────────────────────────────────────

export class LLMGatewayServer {
  private readonly chat: ChatProvider;
  private readonly embedding: EmbeddingProvider | null;
  private readonly server: Server;
  private readonly configured: Partial<Record<ProviderName, boolean>>;

  constructor(config: ServerConfig) {
    this.chat = config.chat;
    this.embedding = config.embedding ?? null;
    this.configured = config.configured ?? {};
    this.server = new Server(
      {
        name: config.name ?? "cliwant-llm-gateway",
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
          case "chat":
            return ok(await this.handleChat(args, false));
          case "chat_stream":
            return ok(await this.handleChat(args, true));
          case "embed":
            return ok(await this.handleEmbed(args));
          case "list_models":
            return ok({ models: MODEL_CATALOG });
          case "get_health":
            return ok({ providers: await this.handleHealth() });
          default:
            return err(`unknown tool: ${name}`);
        }
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    });
  }

  private buildCompleteRequest(
    args: Record<string, unknown>,
  ): CompleteRequest {
    const input = ChatInputSchema.parse(args);
    return {
      system: input.system,
      messages: input.messages as unknown as ChatMessage[],
      maxTokens: input.max_tokens,
      ...(input.model ? { model: input.model } : {}),
      ...(input.tools ? { tools: input.tools as ToolDefinition[] } : {}),
      ...(input.output_schema
        ? { outputSchema: input.output_schema }
        : {}),
    };
  }

  private async handleChat(
    args: Record<string, unknown>,
    stream: boolean,
  ): Promise<unknown> {
    const req = this.buildCompleteRequest(args);
    if (!stream) {
      const r = await this.chat.complete(req);
      return {
        text: r.text,
        model_used: r.modelUsed,
        provider_used: r.providerUsed,
        input_tokens: r.inputTokens,
        output_tokens: r.outputTokens,
        stop_reason: r.stopReason,
        usage_cents: r.usageCents,
      };
    }
    // Streaming: collect events and return them all. The MCP host that
    // the agent is calling through may surface intermediate deltas if
    // its transport supports it; otherwise the consumer just sees the
    // final text and the events array.
    const deltas: string[] = [];
    const toolCalls: Array<{
      id: string;
      name: string;
      input: Record<string, unknown>;
    }> = [];
    let finalText = "";
    let modelUsed = req.model ?? this.chat.defaultModel;
    let providerUsed: ProviderName = this.chat.name;
    let stopReason: string | undefined;
    let usage: { input: number; output: number } | undefined;
    for await (const ev of this.chat.stream(req)) {
      if (ev.type === "delta") {
        deltas.push(ev.text);
        finalText += ev.text;
      } else if (ev.type === "tool_use") {
        toolCalls.push({ id: ev.id, name: ev.name, input: ev.input });
      } else if (ev.type === "done") {
        finalText = ev.text || finalText;
        modelUsed = ev.modelUsed;
        providerUsed = ev.providerUsed;
        stopReason = ev.stopReason;
        usage = ev.usage;
      } else if (ev.type === "error") {
        throw new Error(ev.error);
      }
    }
    return {
      text: finalText,
      deltas,
      tool_calls: toolCalls,
      model_used: modelUsed,
      provider_used: providerUsed,
      stop_reason: stopReason,
      input_tokens: usage?.input,
      output_tokens: usage?.output,
    };
  }

  private async handleEmbed(args: Record<string, unknown>): Promise<unknown> {
    if (!this.embedding) {
      throw new Error(
        "Embedding provider not configured. Set OPENAI_API_KEY (preferred) or VOYAGE_API_KEY.",
      );
    }
    const input = EmbedInputSchema.parse(args);
    const r = await this.embedding.embed({
      input: input.text,
      ...(input.model ? { model: input.model } : {}),
    });
    return {
      embeddings: r.embeddings,
      model_used: r.modelUsed,
      provider_used: r.providerUsed,
      input_tokens: r.inputTokens,
      usage_cents: r.usageCents,
      dims: r.embeddings[0]?.length ?? 0,
    };
  }

  private async handleHealth(): Promise<HealthResult[]> {
    // Probe the chat provider with a 1-token sanity check. We use a
    // short max_tokens so the call costs almost nothing.
    const probe = async (
      provider: ProviderName,
      run: () => Promise<unknown>,
    ): Promise<HealthResult> => {
      const start = Date.now();
      try {
        await run();
        return { provider, ok: true, latencyMs: Date.now() - start };
      } catch (e) {
        return {
          provider,
          ok: false,
          latencyMs: Date.now() - start,
          lastError: e instanceof Error ? e.message : String(e),
        };
      }
    };

    const results: HealthResult[] = [];
    // Chat provider — the active routing chain.
    results.push(
      await probe(this.chat.name, () =>
        this.chat.complete({
          system: "You return a single token.",
          messages: [{ role: "user", content: "ok" }],
          maxTokens: 1,
        }),
      ),
    );
    // Embedding provider, if configured.
    if (this.embedding) {
      results.push(
        await probe(this.embedding.name, () =>
          this.embedding!.embed({ input: "ok" }),
        ),
      );
    }
    // Surface non-configured providers as ok:false with a clear marker.
    for (const [p, configured] of Object.entries(this.configured) as Array<
      [ProviderName, boolean]
    >) {
      if (!configured && !results.some((r) => r.provider === p)) {
        results.push({
          provider: p,
          ok: false,
          lastError: "not configured",
        });
      }
    }
    return results;
  }

  /**
   * Connect the server to a stdio transport. Used by the bin entry
   * script. Hosts that embed the server in their own process can
   * skip this and connect a custom transport.
   */
  async connectStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }

  /** Internal accessor for tests / advanced hosts. */
  get rawServer(): Server {
    return this.server;
  }
}

// ─── Helpers: MCP content wrappers ───────────────────────────────────

function ok(payload: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { ok: true, ...toJsonObject(payload) },
          null,
          2,
        ),
      },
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
  if (typeof v === "object" && !Array.isArray(v))
    return v as Record<string, unknown>;
  return { result: v };
}
