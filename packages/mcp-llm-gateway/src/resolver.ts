/**
 * Provider auto-resolution from environment.
 *
 * Reads CLIWANT_LLM_PROVIDER and the API key env vars and constructs
 * the chat + embedding providers the gateway will use, including the
 * fallback chain.
 *
 * Resolution order for chat (auto mode):
 *   1. OpenRouter — if OPENROUTER_API_KEY is set. This is the
 *      production-correct default because:
 *        - One key for Anthropic + OpenAI + Google catalogs.
 *        - Separate balance from Anthropic-direct, so a credit lapse
 *          on the Anthropic key doesn't gate routing.
 *        - Anthropic-shaped API surface — tool_use + streaming pass
 *          through unchanged.
 *   2. Anthropic-direct — if ANTHROPIC_API_KEY is set.
 *   3. OpenAI — if OPENAI_API_KEY is set (translates to chat/completions).
 *   4. CLI — if `claude` is on PATH.
 *
 * Fallback chain (when fallback is not disabled):
 *   - When OpenRouter is primary, Anthropic-direct + OpenAI become
 *     fallbacks (in that order, only if their keys are set).
 *   - When Anthropic-direct is primary, OpenRouter + OpenAI fallback.
 *   - When OpenAI is primary, OpenRouter + Anthropic-direct fallback.
 *   - CLI is never wrapped in a fallback chain (it's the last resort).
 *
 * Embeddings:
 *   - OpenAI primary if OPENAI_API_KEY is set.
 *   - Voyage primary if only VOYAGE_API_KEY is set.
 *   - When both are set, OpenAI is primary, Voyage is fallback.
 *   - When neither is set, embed() returns an "embedding not
 *     configured" error at call time.
 */

import type {
  ChatProvider,
  EmbeddingProvider,
  ProviderName,
} from "./types.js";
import { makeAnthropicSdkChatProvider } from "./providers/anthropic-sdk.js";
import { makeOpenRouterChatProvider } from "./providers/openrouter.js";
import {
  makeOpenAIChatProvider,
  makeOpenAIEmbeddingProvider,
} from "./providers/openai.js";
import { makeVoyageEmbeddingProvider } from "./providers/voyage.js";
import { makeFallbackChatProvider } from "./providers/fallback.js";
import { makeCliChatProvider, isCliAvailable } from "./providers/cli.js";
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENROUTER_MODEL,
} from "./models.js";

export type ResolverMode =
  | "auto"
  | "anthropic"
  | "openrouter"
  | "openai"
  | "cli";

export interface ResolvedProviders {
  chat: ChatProvider;
  embedding: EmbeddingProvider | null;
  /** Per-provider configured-flags, used by `get_health`. */
  configured: Record<ProviderName, boolean>;
  /** Names of providers that participate in the chat fallback chain. */
  chatChain: ProviderName[];
}

export interface ResolverEnv {
  CLIWANT_LLM_PROVIDER?: string;
  CLIWANT_LLM_FALLBACK_DISABLE?: string;
  ANTHROPIC_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  OPENAI_API_KEY?: string;
  VOYAGE_API_KEY?: string;
  OPENROUTER_HTTP_REFERER?: string;
  OPENROUTER_APP_NAME?: string;
  OPENAI_BASE_URL?: string;
  CLIWANT_EMBED_DIMS?: string;
}

function trimOrUndef(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

/**
 * Build chat + embedding providers from env. Returns null embedding
 * when no embedding key is configured — callers must surface a clean
 * error from the embed tool rather than crashing on startup.
 */
export function resolveProviders(
  env: ResolverEnv = process.env as unknown as ResolverEnv,
): ResolvedProviders {
  const anthropicKey = trimOrUndef(env.ANTHROPIC_API_KEY);
  const openrouterKey = trimOrUndef(env.OPENROUTER_API_KEY);
  const openaiKey = trimOrUndef(env.OPENAI_API_KEY);
  const voyageKey = trimOrUndef(env.VOYAGE_API_KEY);
  const fallbackDisabled = env.CLIWANT_LLM_FALLBACK_DISABLE === "1";
  const requested = (
    env.CLIWANT_LLM_PROVIDER ?? "auto"
  ).toLowerCase() as ResolverMode;

  // Validate at least one provider is configured for chat. CLI is a
  // valid escape hatch when no key is set.
  const cliAvailable = isCliAvailable();
  if (
    !anthropicKey &&
    !openrouterKey &&
    !openaiKey &&
    !cliAvailable &&
    requested !== "cli"
  ) {
    throw new Error(
      "[mcp-llm-gateway] No LLM provider configured. Set at least one of " +
        "ANTHROPIC_API_KEY, OPENROUTER_API_KEY, OPENAI_API_KEY, or install the " +
        "`claude` CLI on PATH.",
    );
  }

  // Build provider instances lazily — only construct what we need.
  const buildAnthropic = (): ChatProvider =>
    makeAnthropicSdkChatProvider({
      apiKey: anthropicKey!,
      defaultModel: DEFAULT_ANTHROPIC_MODEL,
      name: "anthropic",
    });
  const buildOpenRouter = (): ChatProvider =>
    makeOpenRouterChatProvider({
      apiKey: openrouterKey!,
      defaultModel: DEFAULT_OPENROUTER_MODEL,
      httpReferer: env.OPENROUTER_HTTP_REFERER,
      appName: env.OPENROUTER_APP_NAME,
    });
  const buildOpenAI = (): ChatProvider =>
    makeOpenAIChatProvider({
      apiKey: openaiKey!,
      baseURL: env.OPENAI_BASE_URL,
    });
  const buildCli = (): ChatProvider =>
    makeCliChatProvider({ stripApiKey: !anthropicKey });

  // Pick primary based on requested mode + available keys.
  let chosen: "anthropic" | "openrouter" | "openai" | "cli";
  if (requested === "anthropic") {
    if (!anthropicKey) {
      throw new Error(
        "[mcp-llm-gateway] CLIWANT_LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is empty.",
      );
    }
    chosen = "anthropic";
  } else if (requested === "openrouter") {
    if (!openrouterKey) {
      throw new Error(
        "[mcp-llm-gateway] CLIWANT_LLM_PROVIDER=openrouter but OPENROUTER_API_KEY is empty.",
      );
    }
    chosen = "openrouter";
  } else if (requested === "openai") {
    if (!openaiKey) {
      throw new Error(
        "[mcp-llm-gateway] CLIWANT_LLM_PROVIDER=openai but OPENAI_API_KEY is empty.",
      );
    }
    chosen = "openai";
  } else if (requested === "cli") {
    chosen = "cli";
  } else {
    // auto
    if (openrouterKey) chosen = "openrouter";
    else if (anthropicKey) chosen = "anthropic";
    else if (openaiKey) chosen = "openai";
    else chosen = "cli";
  }

  let chat: ChatProvider;
  const chatChain: ProviderName[] = [];
  if (chosen === "openrouter") {
    const primary = buildOpenRouter();
    const fallbacks: ChatProvider[] = [];
    if (!fallbackDisabled) {
      if (anthropicKey) fallbacks.push(buildAnthropic());
      if (openaiKey) fallbacks.push(buildOpenAI());
    }
    chat =
      fallbacks.length > 0
        ? makeFallbackChatProvider({ primary, fallbacks })
        : primary;
    chatChain.push("openrouter", ...fallbacks.map((f) => f.name));
  } else if (chosen === "anthropic") {
    const primary = buildAnthropic();
    const fallbacks: ChatProvider[] = [];
    if (!fallbackDisabled) {
      if (openrouterKey) fallbacks.push(buildOpenRouter());
      if (openaiKey) fallbacks.push(buildOpenAI());
    }
    chat =
      fallbacks.length > 0
        ? makeFallbackChatProvider({ primary, fallbacks })
        : primary;
    chatChain.push("anthropic", ...fallbacks.map((f) => f.name));
  } else if (chosen === "openai") {
    const primary = buildOpenAI();
    const fallbacks: ChatProvider[] = [];
    if (!fallbackDisabled) {
      if (openrouterKey) fallbacks.push(buildOpenRouter());
      if (anthropicKey) fallbacks.push(buildAnthropic());
    }
    chat =
      fallbacks.length > 0
        ? makeFallbackChatProvider({ primary, fallbacks })
        : primary;
    chatChain.push("openai", ...fallbacks.map((f) => f.name));
  } else {
    // CLI — never wrapped, always last resort.
    chat = buildCli();
    chatChain.push("cli");
  }

  // Embeddings.
  let embedding: EmbeddingProvider | null = null;
  if (openaiKey) {
    const dims = env.CLIWANT_EMBED_DIMS
      ? Number(env.CLIWANT_EMBED_DIMS)
      : undefined;
    embedding = makeOpenAIEmbeddingProvider({
      apiKey: openaiKey,
      baseURL: env.OPENAI_BASE_URL,
      ...(dims !== undefined ? { dims } : {}),
    });
  } else if (voyageKey) {
    embedding = makeVoyageEmbeddingProvider({ apiKey: voyageKey });
  } else if (openrouterKey) {
    // OpenRouter does not currently expose embeddings via the
    // Anthropic-shim. Leave embedding null so the embed tool surfaces
    // a clean configuration error.
    embedding = null;
  }

  return {
    chat,
    embedding,
    configured: {
      anthropic: !!anthropicKey,
      openrouter: !!openrouterKey,
      openai: !!openaiKey,
      voyage: !!voyageKey,
      cli: cliAvailable,
    },
    chatChain,
  };
}
