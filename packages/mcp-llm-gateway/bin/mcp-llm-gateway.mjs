#!/usr/bin/env node
/**
 * Stdio MCP server entry. Built artifacts live in ../dist (produced
 * by `npm run build`); this thin shim resolves providers from env,
 * wires them into LLMGatewayServer, and connects to stdio.
 *
 * Env knobs:
 *   CLIWANT_LLM_PROVIDER          "auto" (default) | "anthropic" |
 *                                 "openrouter" | "openai" | "cli"
 *   CLIWANT_LLM_FALLBACK_DISABLE  Set to "1" to skip the fallback chain
 *
 *   ANTHROPIC_API_KEY             First-party Anthropic key
 *   OPENROUTER_API_KEY            OpenRouter key (one bill, all models)
 *   OPENAI_API_KEY                OpenAI key (chat + embeddings)
 *   VOYAGE_API_KEY                Voyage key (embeddings only)
 *
 *   OPENROUTER_HTTP_REFERER       App URL for OpenRouter dashboard attribution
 *   OPENROUTER_APP_NAME           App name for OpenRouter analytics
 *   OPENAI_BASE_URL               Override OpenAI endpoint (e.g. self-hosted)
 *   CLIWANT_EMBED_DIMS            OpenAI embedding dimensionality (default 1536)
 *
 * MCP hosts route stderr to their log surface — we never write
 * diagnostic noise to stdout because that's the JSON-RPC channel.
 */

import { LLMGatewayServer, resolveProviders } from "../dist/index.js";

let resolved;
try {
  resolved = resolveProviders(process.env);
} catch (err) {
  console.error(
    `[mcp-llm-gateway] startup failed: ${err?.message ?? err}`,
  );
  process.exit(1);
}

const server = new LLMGatewayServer({
  chat: resolved.chat,
  embedding: resolved.embedding,
  configured: resolved.configured,
});

server.connectStdio().catch((err) => {
  console.error(
    `[mcp-llm-gateway] startup failed: ${err?.message ?? err}`,
  );
  process.exit(1);
});

const shutdown = () => {
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
