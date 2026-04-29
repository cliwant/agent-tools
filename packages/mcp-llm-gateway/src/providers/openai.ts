/**
 * OpenAI provider — REST calls to api.openai.com.
 *
 * Two surfaces:
 *   - Chat: translates Anthropic-shaped CompleteRequest into OpenAI's
 *     /v1/chat/completions payload, runs it, and translates the
 *     response back into our shared CompleteResponse shape. Tool use
 *     and streaming both pass through; structured output uses OpenAI's
 *     `response_format: { type: "json_schema" }` when an outputSchema
 *     is set.
 *   - Embeddings: /v1/embeddings, batches automatically.
 *
 * The OpenAI SDK is intentionally avoided here — we use plain fetch so
 * the package's hard dependency stays at @anthropic-ai/sdk only and
 * adding OpenAI doesn't pull in a second large client. The OpenAI REST
 * surface is small enough that this is a clean trade.
 */

import type {
  ChatMessage,
  ChatProvider,
  CompleteRequest,
  CompleteResponse,
  EmbedRequest,
  EmbedResponse,
  EmbeddingProvider,
  StreamEvent,
  ToolDefinition,
} from "../types.js";
import {
  DEFAULT_OPENAI_CHAT_MODEL,
  DEFAULT_OPENAI_EMBED_MODEL,
  OPENAI_BASE_URL,
  estimateChatCostCents,
  estimateEmbedCostCents,
} from "../models.js";

export interface OpenAIChatProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModel?: string;
}

export interface OpenAIEmbeddingProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModel?: string;
  /** Output dimensionality. text-embedding-3-small supports 1-1536. */
  dims?: number;
}

interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

/**
 * Translate Anthropic-shaped messages + system prompt to OpenAI format.
 * Tool blocks become tool_calls / tool messages; tool_result blocks
 * collapse to role:"tool" turns.
 */
function toOpenAIMessages(
  system: string,
  messages: ChatMessage[],
): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  if (system && system.length > 0) {
    out.push({ role: "system", content: system });
  }
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    // Content blocks. Collect text and tool_use; emit tool_result as
    // separate role:"tool" messages.
    const textParts: string[] = [];
    const toolCalls: NonNullable<OpenAIChatMessage["tool_calls"]> = [];
    const trailingToolResults: OpenAIChatMessage[] = [];
    for (const b of m.content) {
      if (b.type === "text") {
        textParts.push(b.text);
      } else if (b.type === "tool_use") {
        toolCalls.push({
          id: b.id,
          type: "function",
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input),
          },
        });
      } else if (b.type === "tool_result") {
        trailingToolResults.push({
          role: "tool",
          tool_call_id: b.tool_use_id,
          content: b.content,
        });
      }
    }
    const merged: OpenAIChatMessage = {
      role: m.role,
      content: textParts.length > 0 ? textParts.join("") : null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    out.push(merged);
    out.push(...trailingToolResults);
  }
  return out;
}

function toOpenAITools(
  tools: ToolDefinition[] | undefined,
): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

interface OpenAIChatResponse {
  id: string;
  model: string;
  choices: Array<{
    message: {
      content: string | null;
      tool_calls?: Array<{
        id: string;
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

interface OpenAIErrorBody {
  error?: { message?: string; type?: string; code?: string };
}

async function openaiFetch(
  url: string,
  apiKey: string,
  body: unknown,
): Promise<Response> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let errMsg = `OpenAI ${res.status}`;
    try {
      const j = (await res.json()) as OpenAIErrorBody;
      if (j.error?.message) errMsg = `${res.status} ${j.error.message}`;
    } catch {
      // ignore — keep status-only message
    }
    throw new Error(errMsg);
  }
  return res;
}

export function makeOpenAIChatProvider(
  config: OpenAIChatProviderConfig,
): ChatProvider {
  const baseURL = config.baseURL ?? OPENAI_BASE_URL;
  const defaultModel = config.defaultModel ?? DEFAULT_OPENAI_CHAT_MODEL;

  return {
    name: "openai",
    defaultModel,

    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      const modelId = req.model ?? defaultModel;
      const wantsStructured = !!req.outputSchema;

      const body: Record<string, unknown> = {
        model: modelId,
        max_tokens: req.maxTokens,
        messages: toOpenAIMessages(req.system, req.messages),
      };

      if (req.tools && req.tools.length > 0) {
        body.tools = toOpenAITools(req.tools);
      }

      if (wantsStructured) {
        const sch = req.outputSchema!;
        // OpenAI structured output via response_format / json_schema.
        body.response_format = {
          type: "json_schema",
          json_schema: {
            name: sch.name,
            description: sch.description,
            schema: sch.schema,
            strict: true,
          },
        };
      }

      const res = await openaiFetch(
        `${baseURL}/chat/completions`,
        config.apiKey,
        body,
      );
      const j = (await res.json()) as OpenAIChatResponse;
      const choice = j.choices[0];
      const text = choice?.message?.content ?? "";
      return {
        text,
        modelUsed: j.model || modelId,
        providerUsed: "openai",
        inputTokens: j.usage?.prompt_tokens,
        outputTokens: j.usage?.completion_tokens,
        stopReason: choice?.finish_reason,
        usageCents: estimateChatCostCents(
          modelId,
          j.usage?.prompt_tokens,
          j.usage?.completion_tokens,
        ),
      };
    },

    async *stream(req: CompleteRequest): AsyncIterable<StreamEvent> {
      const modelId = req.model ?? defaultModel;
      const body: Record<string, unknown> = {
        model: modelId,
        max_tokens: req.maxTokens,
        messages: toOpenAIMessages(req.system, req.messages),
        stream: true,
      };
      if (req.tools && req.tools.length > 0) {
        body.tools = toOpenAITools(req.tools);
      }

      let fullText = "";
      try {
        const res = await openaiFetch(
          `${baseURL}/chat/completions`,
          config.apiKey,
          body,
        );
        if (!res.body) throw new Error("OpenAI stream returned no body");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const raw of lines) {
            const line = raw.trim();
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload) as {
                choices?: Array<{
                  delta?: { content?: string };
                  finish_reason?: string;
                }>;
              };
              const delta = parsed.choices?.[0]?.delta?.content;
              if (typeof delta === "string" && delta.length > 0) {
                fullText += delta;
                yield { type: "delta", text: delta };
              }
            } catch {
              // ignore malformed SSE chunks — stream may carry pings
            }
          }
        }
        yield {
          type: "done",
          text: fullText,
          modelUsed: modelId,
          providerUsed: "openai",
        };
      } catch (err) {
        yield {
          type: "error",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

interface OpenAIEmbedResponse {
  model: string;
  data: Array<{ embedding: number[]; index: number }>;
  usage?: { prompt_tokens: number; total_tokens: number };
}

export function makeOpenAIEmbeddingProvider(
  config: OpenAIEmbeddingProviderConfig,
): EmbeddingProvider {
  const baseURL = config.baseURL ?? OPENAI_BASE_URL;
  const defaultModel = config.defaultModel ?? DEFAULT_OPENAI_EMBED_MODEL;
  const dims = config.dims ?? 1536;

  return {
    name: "openai",
    defaultModel,
    dims,

    async embed(req: EmbedRequest): Promise<EmbedResponse> {
      const modelId = req.model ?? defaultModel;
      const inputs = Array.isArray(req.input) ? req.input : [req.input];
      const body: Record<string, unknown> = {
        model: modelId,
        input: inputs,
        ...(modelId.startsWith("text-embedding-3")
          ? { dimensions: dims }
          : {}),
      };
      const res = await openaiFetch(
        `${baseURL}/embeddings`,
        config.apiKey,
        body,
      );
      const j = (await res.json()) as OpenAIEmbedResponse;
      const sorted = [...j.data].sort((a, b) => a.index - b.index);
      return {
        embeddings: sorted.map((d) => d.embedding),
        modelUsed: j.model || modelId,
        providerUsed: "openai",
        inputTokens: j.usage?.prompt_tokens,
        usageCents: estimateEmbedCostCents(modelId, j.usage?.prompt_tokens),
      };
    },
  };
}
