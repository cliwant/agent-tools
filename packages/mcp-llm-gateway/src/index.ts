/**
 * @cliwant/mcp-llm-gateway
 *
 * Public entry point. The package exports two surfaces:
 *
 *   1. A ready-to-run MCP server (`./bin/mcp-llm-gateway.mjs`) that
 *      speaks the official Model Context Protocol over stdio. Claude
 *      Code, Codex CLI, Gemini CLI, and any other MCP-aware host can
 *      wire it up via their `mcpServers` config.
 *
 *   2. The `LLMGatewayServer` class plus the individual provider
 *      factories for callers that want to embed the gateway in their
 *      own MCP server (a domain-specific agent that already exposes
 *      other tools).
 *
 * Architecture:
 *   - Vendor-agnostic chat: Anthropic + OpenRouter share an
 *     Anthropic-shaped contract; OpenAI is translated at the provider
 *     boundary; the CLI provider spawns `claude -p` for OAuth-only
 *     auth.
 *   - Transparent fallback chain: a transient error from the primary
 *     provider routes the request to the next configured fallback
 *     before surfacing the failure.
 *   - Embeddings: pluggable EmbeddingProvider — OpenAI / Voyage, with
 *     OpenAI as the auto-resolved primary.
 *   - Zero-config: a single API key is enough to run the gateway end-
 *     to-end. Setting more than one enables the fallback chain.
 */

export { LLMGatewayServer } from "./server.js";
export type { ServerConfig } from "./server.js";

export type {
  ChatMessage,
  ContentBlock,
  CompleteRequest,
  CompleteResponse,
  StreamEvent,
  EmbedRequest,
  EmbedResponse,
  ChatProvider,
  EmbeddingProvider,
  ToolDefinition,
  ProviderName,
  HealthResult,
  ModelInfo,
} from "./types.js";

export {
  makeAnthropicSdkChatProvider,
  type AnthropicSdkProviderConfig,
} from "./providers/anthropic-sdk.js";
export {
  makeOpenRouterChatProvider,
  type OpenRouterChatProviderConfig,
} from "./providers/openrouter.js";
export {
  makeOpenAIChatProvider,
  makeOpenAIEmbeddingProvider,
  type OpenAIChatProviderConfig,
  type OpenAIEmbeddingProviderConfig,
} from "./providers/openai.js";
export {
  makeVoyageEmbeddingProvider,
  type VoyageEmbeddingProviderConfig,
} from "./providers/voyage.js";
export {
  makeFallbackChatProvider,
  isTransientProviderError,
  type FallbackProviderConfig,
} from "./providers/fallback.js";
export {
  makeCliChatProvider,
  isCliAvailable,
  type CliChatProviderConfig,
} from "./providers/cli.js";

export {
  resolveProviders,
  type ResolverEnv,
  type ResolverMode,
  type ResolvedProviders,
} from "./resolver.js";

export {
  MODEL_CATALOG,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_OPENAI_CHAT_MODEL,
  DEFAULT_OPENAI_EMBED_MODEL,
  DEFAULT_VOYAGE_EMBED_MODEL,
  estimateChatCostCents,
  estimateEmbedCostCents,
} from "./models.js";
