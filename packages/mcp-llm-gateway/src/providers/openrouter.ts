/**
 * OpenRouter chat provider — wrapper around the Anthropic SDK class
 * pointed at OpenRouter's Anthropic-compatible /v1/messages shim.
 *
 * Why OpenRouter:
 *   - Single key for Anthropic + OpenAI + Google (one bill, no
 *     per-vendor key juggling).
 *   - Anthropic-shaped API including tool_use + streaming pass through
 *     unchanged, so the same provider class handles both routes.
 *   - When Anthropic-direct's billing balance hits zero, OpenRouter
 *     keeps serving (separate balance, separate network path).
 *
 * Attribution headers: OpenRouter populates dashboard analytics from
 * HTTP-Referer and X-Title. They are recommended, not required.
 */

import {
  makeAnthropicSdkChatProvider,
  type AnthropicSdkProviderConfig,
} from "./anthropic-sdk.js";
import {
  DEFAULT_OPENROUTER_MODEL,
  OPENROUTER_BASE_URL,
} from "../models.js";
import type { ChatProvider } from "../types.js";

export interface OpenRouterChatProviderConfig {
  apiKey: string;
  /**
   * URL of the calling app — populates the "Referrer" column in your
   * OpenRouter dashboard. Defaults to a generic placeholder.
   */
  httpReferer?: string;
  /**
   * Human-readable app name shown in OpenRouter analytics.
   */
  appName?: string;
  /**
   * Override the default OpenRouter model id. Defaults to
   * "anthropic/claude-sonnet-4.5".
   */
  defaultModel?: string;
}

export function makeOpenRouterChatProvider(
  config: OpenRouterChatProviderConfig,
): ChatProvider {
  const sdkConfig: AnthropicSdkProviderConfig = {
    apiKey: config.apiKey,
    baseURL: OPENROUTER_BASE_URL,
    defaultModel: config.defaultModel ?? DEFAULT_OPENROUTER_MODEL,
    name: "openrouter",
    defaultHeaders: {
      "HTTP-Referer":
        config.httpReferer ?? "https://github.com/cliwant/agent-tools",
      "X-Title": config.appName ?? "cliwant-mcp-llm-gateway",
    },
  };
  return makeAnthropicSdkChatProvider(sdkConfig);
}
