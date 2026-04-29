/**
 * Default model ids and the catalog surfaced by `list_models`.
 *
 * Naming conventions differ per provider:
 *   - Anthropic-direct uses bare ids: "claude-sonnet-4-5-20250929"
 *   - OpenRouter uses vendor-prefixed ids: "anthropic/claude-sonnet-4.5"
 *   - OpenAI uses bare ids: "gpt-4o", "text-embedding-3-small"
 *   - Voyage uses bare ids: "voyage-3"
 *
 * The fallback chain auto-translates between these when failing over.
 */

import type { ModelInfo } from "./types.js";

export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-5-20250929";
export const DEFAULT_OPENROUTER_MODEL = "anthropic/claude-sonnet-4.5";
export const DEFAULT_OPENAI_CHAT_MODEL = "gpt-4o";
export const DEFAULT_OPENAI_EMBED_MODEL = "text-embedding-3-small";
export const DEFAULT_VOYAGE_EMBED_MODEL = "voyage-3";
export const DEFAULT_CLI_MODEL_ALIAS = "sonnet";

/**
 * OpenRouter's Anthropic-compatible base URL. The Anthropic SDK
 * appends `/v1/messages` to this, so we provide the server root.
 */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api";

/** OpenAI's REST root. */
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** Voyage AI's REST root. */
export const VOYAGE_BASE_URL = "https://api.voyageai.com/v1";

/**
 * The catalog returned by `list_models`. Static — small enough to
 * hand-maintain, and pinning model ids here avoids surprises when
 * providers add or rename models. Operators who want a model not in
 * this list pass `model` explicitly to `chat`.
 */
export const MODEL_CATALOG: ModelInfo[] = [
  // ─── Anthropic-direct ─────────────────────────────────────────────
  {
    id: "claude-sonnet-4-5-20250929",
    name: "Claude Sonnet 4.5",
    provider: "anthropic",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 200_000,
    inputPriceCentsPerMTok: 300,
    outputPriceCentsPerMTok: 1500,
  },
  {
    id: "claude-opus-4-20250514",
    name: "Claude Opus 4",
    provider: "anthropic",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 200_000,
    inputPriceCentsPerMTok: 1500,
    outputPriceCentsPerMTok: 7500,
  },
  {
    id: "claude-haiku-4-20250514",
    name: "Claude Haiku 4",
    provider: "anthropic",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 200_000,
    inputPriceCentsPerMTok: 80,
    outputPriceCentsPerMTok: 400,
  },

  // ─── OpenRouter (Anthropic shim + cross-vendor catalog) ──────────
  {
    id: "anthropic/claude-sonnet-4.5",
    name: "Claude Sonnet 4.5 (via OpenRouter)",
    provider: "openrouter",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 200_000,
    inputPriceCentsPerMTok: 300,
    outputPriceCentsPerMTok: 1500,
  },
  {
    id: "anthropic/claude-opus-4",
    name: "Claude Opus 4 (via OpenRouter)",
    provider: "openrouter",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 200_000,
  },
  {
    id: "openai/gpt-4o",
    name: "GPT-4o (via OpenRouter)",
    provider: "openrouter",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 128_000,
    inputPriceCentsPerMTok: 250,
    outputPriceCentsPerMTok: 1000,
  },
  {
    id: "google/gemini-2.5-pro",
    name: "Gemini 2.5 Pro (via OpenRouter)",
    provider: "openrouter",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 1_000_000,
  },

  // ─── OpenAI direct ───────────────────────────────────────────────
  {
    id: "gpt-4o",
    name: "GPT-4o",
    provider: "openai",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 128_000,
    inputPriceCentsPerMTok: 250,
    outputPriceCentsPerMTok: 1000,
  },
  {
    id: "gpt-4o-mini",
    name: "GPT-4o mini",
    provider: "openai",
    supportsTools: true,
    supportsStreaming: true,
    supportsEmbedding: false,
    contextWindow: 128_000,
    inputPriceCentsPerMTok: 15,
    outputPriceCentsPerMTok: 60,
  },
  {
    id: "text-embedding-3-small",
    name: "OpenAI Embeddings (small)",
    provider: "openai",
    supportsTools: false,
    supportsStreaming: false,
    supportsEmbedding: true,
    inputPriceCentsPerMTok: 2,
  },
  {
    id: "text-embedding-3-large",
    name: "OpenAI Embeddings (large)",
    provider: "openai",
    supportsTools: false,
    supportsStreaming: false,
    supportsEmbedding: true,
    inputPriceCentsPerMTok: 13,
  },

  // ─── Voyage AI (embeddings) ──────────────────────────────────────
  {
    id: "voyage-3",
    name: "Voyage 3",
    provider: "voyage",
    supportsTools: false,
    supportsStreaming: false,
    supportsEmbedding: true,
    inputPriceCentsPerMTok: 6,
  },
];

/**
 * Compute a USD-cents cost estimate for a chat call. Returns undefined
 * if pricing is not in the catalog for the given model.
 */
export function estimateChatCostCents(
  modelId: string,
  inputTokens: number | undefined,
  outputTokens: number | undefined,
): number | undefined {
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const m = MODEL_CATALOG.find((x) => x.id === modelId);
  if (!m) return undefined;
  const inCost = m.inputPriceCentsPerMTok
    ? ((inputTokens ?? 0) * m.inputPriceCentsPerMTok) / 1_000_000
    : 0;
  const outCost = m.outputPriceCentsPerMTok
    ? ((outputTokens ?? 0) * m.outputPriceCentsPerMTok) / 1_000_000
    : 0;
  if (inCost === 0 && outCost === 0) return undefined;
  return Math.round((inCost + outCost) * 1000) / 1000;
}

/**
 * Cost estimate for an embedding call. Embeddings are billed only on
 * input tokens.
 */
export function estimateEmbedCostCents(
  modelId: string,
  inputTokens: number | undefined,
): number | undefined {
  if (inputTokens === undefined) return undefined;
  const m = MODEL_CATALOG.find((x) => x.id === modelId);
  if (!m?.inputPriceCentsPerMTok) return undefined;
  return (
    Math.round(
      ((inputTokens * m.inputPriceCentsPerMTok) / 1_000_000) * 1000,
    ) / 1000
  );
}
