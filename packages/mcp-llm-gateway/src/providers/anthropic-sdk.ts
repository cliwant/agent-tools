/**
 * Anthropic SDK provider — direct REST calls to api.anthropic.com.
 *
 * Also doubles as the OpenRouter shim: OpenRouter exposes an Anthropic-
 * compatible /v1/messages endpoint, so the same SDK class works when
 * given a baseURL override + the OpenRouter API key. See
 * `makeOpenRouterChatProvider` in providers/openrouter.ts.
 *
 * Features ported from the production-tested provider in
 * fractional-ai-command-center:
 *   - Structured output via tool_use (outputSchema → tool_choice forced)
 *   - Prompt caching on system prompt + tools array (ephemeral)
 *   - Streaming with delta + tool_use + done event shape
 *   - Attribution headers (HTTP-Referer / X-Title) for OpenRouter
 */

import Anthropic from "@anthropic-ai/sdk";
import type {
  ChatProvider,
  CompleteRequest,
  CompleteResponse,
  ProviderName,
  StreamEvent,
  ToolDefinition,
} from "../types.js";
import { estimateChatCostCents } from "../models.js";

export interface AnthropicSdkProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModel: string;
  /**
   * Logical name surfaced on the provider. "anthropic" for first-party
   * routing, "openrouter" when the same SDK class is pointed at the
   * OpenRouter shim.
   */
  name: ProviderName & ("anthropic" | "openrouter");
  /**
   * Extra HTTP headers — OpenRouter expects HTTP-Referer and X-Title
   * for attribution. Passed straight through to the SDK's
   * `defaultHeaders`.
   */
  defaultHeaders?: Record<string, string>;
}

// ─── Prompt caching helpers ────────────────────────────────────────────
//
// Anthropic charges ~10x less for cache-hit input tokens. The system
// prompt for a given agent session is stable across many turns, so
// marking it ephemeral-cacheable cuts billable input cost by 75-90% on
// every cache hit. Tradeoff: cache misses cost 1.25x normal.
//
// We cache the full system prompt and the tools array (rarely changes
// between requests). We DON'T cache messages — they change every turn.

interface CacheableSystemBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

function makeCacheableSystem(
  system: string | unknown[],
): CacheableSystemBlock[] {
  if (typeof system === "string") {
    if (system.length === 0) return [];
    return [
      {
        type: "text",
        text: system,
        cache_control: { type: "ephemeral" },
      },
    ];
  }
  if (Array.isArray(system) && system.length > 0) {
    const blocks = system as CacheableSystemBlock[];
    const last = blocks[blocks.length - 1];
    return [
      ...blocks.slice(0, -1),
      { ...last, cache_control: { type: "ephemeral" } },
    ];
  }
  return [];
}

/**
 * Mark the LAST tool in the array as cacheable — Anthropic treats
 * everything before a cache_control marker as a stable prefix, so this
 * caches the entire tools registry.
 */
function makeCacheableTools<T extends { name: string }>(
  tools: T[] | undefined,
): T[] | undefined {
  if (!tools || tools.length === 0) return tools;
  const last = tools[tools.length - 1];
  return [
    ...tools.slice(0, -1),
    { ...last, cache_control: { type: "ephemeral" } } as T,
  ];
}

export function makeAnthropicSdkChatProvider(
  config: AnthropicSdkProviderConfig,
): ChatProvider {
  const client = new Anthropic({
    apiKey: config.apiKey,
    ...(config.baseURL ? { baseURL: config.baseURL } : {}),
    ...(config.defaultHeaders
      ? { defaultHeaders: config.defaultHeaders }
      : {}),
  });
  const providerName = config.name;
  const providerDefaultModel = config.defaultModel;

  return {
    name: providerName,
    defaultModel: providerDefaultModel,

    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      const sdkMessages = req.messages as unknown as Parameters<
        typeof client.messages.create
      >[0]["messages"];

      // Structured output via tool_use. When outputSchema is set,
      // synthesize a tool that wraps it and force the model to call it.
      const wantsStructuredOutput = !!req.outputSchema;
      let mergedTools: ToolDefinition[] | undefined = req.tools;
      let toolChoice:
        | { type: "auto" }
        | { type: "tool"; name: string }
        | undefined;
      if (wantsStructuredOutput) {
        const sch = req.outputSchema!;
        const syntheticTool: ToolDefinition = {
          name: sch.name,
          description:
            sch.description ??
            "Return the agent's final structured output. Call this tool exactly once with the requested fields.",
          input_schema: sch.schema,
        };
        mergedTools = [...(req.tools ?? []), syntheticTool];
        toolChoice = { type: "tool", name: sch.name };
      }

      const sdkTools = mergedTools as unknown as Parameters<
        typeof client.messages.create
      >[0]["tools"];

      const modelId = req.model ?? providerDefaultModel;
      const res = await client.messages.create({
        model: modelId,
        max_tokens: req.maxTokens,
        system: makeCacheableSystem(req.system) as unknown as Parameters<
          typeof client.messages.create
        >[0]["system"],
        messages: sdkMessages,
        ...(mergedTools && mergedTools.length > 0
          ? { tools: makeCacheableTools(sdkTools) }
          : {}),
        ...(toolChoice
          ? {
              tool_choice: toolChoice as unknown as Parameters<
                typeof client.messages.create
              >[0]["tool_choice"],
            }
          : {}),
      });

      // Structured-output path: pull the forced tool_use block's input
      // (already JSON-validated by Anthropic against the schema) and
      // return it as JSON-stringified text.
      if (wantsStructuredOutput) {
        const sch = req.outputSchema!;
        const tu = res.content.find(
          (b): b is Extract<typeof b, { type: "tool_use" }> =>
            b.type === "tool_use" && b.name === sch.name,
        );
        if (!tu) {
          throw new Error(
            `[provider:${providerName}] structured output: schema mismatch — model did not return tool_use ${sch.name}. Got: ${JSON.stringify(
              res.content.map((b) => b.type),
            )}`,
          );
        }
        return {
          text: JSON.stringify(tu.input),
          modelUsed: modelId,
          providerUsed: providerName,
          inputTokens: res.usage?.input_tokens,
          outputTokens: res.usage?.output_tokens,
          stopReason: "tool_use",
          usageCents: estimateChatCostCents(
            modelId,
            res.usage?.input_tokens,
            res.usage?.output_tokens,
          ),
        };
      }

      const text = res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      return {
        text,
        modelUsed: modelId,
        providerUsed: providerName,
        inputTokens: res.usage?.input_tokens,
        outputTokens: res.usage?.output_tokens,
        stopReason: res.stop_reason ?? undefined,
        usageCents: estimateChatCostCents(
          modelId,
          res.usage?.input_tokens,
          res.usage?.output_tokens,
        ),
      };
    },

    async *stream(req: CompleteRequest): AsyncIterable<StreamEvent> {
      let fullText = "";
      const modelId = req.model ?? providerDefaultModel;
      try {
        const sdkMessages = req.messages as unknown as Parameters<
          typeof client.messages.stream
        >[0]["messages"];
        const sdkTools = req.tools as unknown as Parameters<
          typeof client.messages.stream
        >[0]["tools"];
        const s = client.messages.stream({
          model: modelId,
          max_tokens: req.maxTokens,
          system: makeCacheableSystem(req.system) as unknown as Parameters<
            typeof client.messages.stream
          >[0]["system"],
          messages: sdkMessages,
          ...(req.tools && req.tools.length > 0
            ? { tools: makeCacheableTools(sdkTools) }
            : {}),
        });
        for await (const ev of s) {
          if (
            ev.type === "content_block_delta" &&
            ev.delta.type === "text_delta"
          ) {
            fullText += ev.delta.text;
            yield { type: "delta", text: ev.delta.text };
          }
        }
        const finalMsg = await s.finalMessage();
        for (const block of finalMsg.content) {
          if (block.type === "tool_use") {
            yield {
              type: "tool_use",
              id: block.id,
              name: block.name,
              input: (block.input ?? {}) as Record<string, unknown>,
            };
          }
        }
        yield {
          type: "done",
          text: fullText,
          modelUsed: modelId,
          providerUsed: providerName,
          stopReason: finalMsg.stop_reason ?? undefined,
          usage:
            finalMsg.usage && typeof finalMsg.usage.input_tokens === "number"
              ? {
                  input: finalMsg.usage.input_tokens,
                  output: finalMsg.usage.output_tokens ?? 0,
                }
              : undefined,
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
