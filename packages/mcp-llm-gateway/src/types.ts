/**
 * Core type definitions for the LLM gateway.
 *
 * The shape mirrors Anthropic's Messages API because both first-party
 * Anthropic and OpenRouter speak that contract verbatim. OpenAI calls
 * are translated at the provider boundary (see providers/openai.ts).
 */

/**
 * One block in a multi-modal message — Anthropic's content-block API
 * shape, narrowed to the three kinds we use:
 *   - text         : a plain text segment
 *   - tool_use     : the model's decision to invoke a tool (assistant role)
 *   - tool_result  : the tool's output going back to the model (user role)
 */
export type ContentBlock =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

export interface ChatMessage {
  role: "user" | "assistant";
  /**
   * Either a plain string (vast majority of chat turns) or an array of
   * content blocks for multi-modal turns. Tool-use rounds use blocks:
   *   assistant: [text, tool_use]
   *   user:      [tool_result]
   */
  content: string | ContentBlock[];
}

/**
 * Tool definition matching Anthropic's `Tool` shape so we can pass
 * straight through to `messages.create({ tools })`.
 */
export interface ToolDefinition {
  name: string;
  description?: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface CompleteRequest {
  /** System prompt (shared across all providers). */
  system: string;
  messages: ChatMessage[];
  maxTokens: number;
  /** Optional explicit model id (provider-specific naming). */
  model?: string;
  /** Optional tool definitions. */
  tools?: ToolDefinition[];
  /**
   * Structured output via Anthropic tool_use.
   *
   * When set, the SDK / OpenRouter providers force the model to
   * respond with a `tool_use` block matching this schema, and return
   * the parsed input as JSON-stringified text in `text`. Eliminates
   * `Agent output parse failed` errors — the model literally cannot
   * return malformed JSON because the API enforces the schema.
   */
  outputSchema?: {
    /** Synthetic tool name. */
    name: string;
    /** Optional description sent to the model. */
    description?: string;
    /** JSON Schema for the tool's input. */
    schema: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

export interface CompleteResponse {
  /**
   * For free-text completions: the concatenated assistant text.
   * For structured output (outputSchema set): JSON-stringified input
   * of the forced tool_use block.
   */
  text: string;
  /** Model id reported by the provider. */
  modelUsed: string;
  /** Which provider implementation served the request. */
  providerUsed: ProviderName;
  inputTokens?: number;
  outputTokens?: number;
  stopReason?: "end_turn" | "tool_use" | "max_tokens" | string;
  /**
   * Optional cost estimate in USD cents. Populated when the provider
   * exposes per-call pricing info; otherwise omitted.
   */
  usageCents?: number;
}

export type StreamEvent =
  | { type: "delta"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "done";
      text: string;
      modelUsed: string;
      providerUsed: ProviderName;
      stopReason?: "end_turn" | "tool_use" | "max_tokens" | string;
      usage?: { input: number; output: number };
    }
  | { type: "error"; error: string };

export interface EmbedRequest {
  /** Single string or array — providers handle batching internally. */
  input: string | string[];
  /** Optional explicit model id. */
  model?: string;
}

export interface EmbedResponse {
  embeddings: number[][];
  modelUsed: string;
  providerUsed: ProviderName;
  inputTokens?: number;
  usageCents?: number;
}

export interface ModelInfo {
  /** Provider-prefixed model id (e.g. "anthropic/claude-sonnet-4.5"). */
  id: string;
  /** Display name. */
  name: string;
  /** Provider that hosts this model. */
  provider: ProviderName;
  /** Capability flags. */
  supportsTools: boolean;
  supportsStreaming: boolean;
  supportsEmbedding: boolean;
  /** Context window in tokens. */
  contextWindow?: number;
  /** Approximate per-1M-token costs in USD cents (input / output). */
  inputPriceCentsPerMTok?: number;
  outputPriceCentsPerMTok?: number;
}

export interface HealthResult {
  provider: ProviderName;
  ok: boolean;
  latencyMs?: number;
  lastError?: string;
}

export type ProviderName =
  | "anthropic"
  | "openrouter"
  | "openai"
  | "cli"
  | "voyage";

/**
 * A provider's chat surface. Streaming is async-iterable so the MCP
 * server can yield events back to its caller as separate response
 * chunks (subject to the host's transport — see README for details).
 */
export interface ChatProvider {
  readonly name: ProviderName;
  /** Default model id when CompleteRequest doesn't specify one. */
  readonly defaultModel: string;
  complete(req: CompleteRequest): Promise<CompleteResponse>;
  stream(req: CompleteRequest): AsyncIterable<StreamEvent>;
}

export interface EmbeddingProvider {
  readonly name: ProviderName;
  readonly defaultModel: string;
  /** Output dimensionality of embeddings produced by this provider. */
  readonly dims: number;
  embed(req: EmbedRequest): Promise<EmbedResponse>;
}
