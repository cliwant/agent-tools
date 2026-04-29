# @cliwant/mcp-llm-gateway

> Vendor-agnostic LLM gateway exposed as a **Model Context Protocol** server. One key, all providers (Anthropic / OpenAI / OpenRouter), with a transparent fallback chain so a credit lapse or rate-limit doesn't gate your agent.

[![Read in 한국어](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)
[![Read in 日本語](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## Why this exists

Three reasons surfaced during the build of [Practiq](https://practiq.dev):

1. **GPT-4o is not Anthropic.** A user picker that includes GPT-4o requires a different vendor on the wire. The Anthropic SDK alone can't route there.
2. **Credit-balance lapses cascade as 400s.** When the Anthropic prepaid balance hits zero, every chat returns `400 invalid_request_error: "Your credit balance is too low…"`. The gateway treats this as transient and fails over automatically.
3. **One key story.** "Set `OPENROUTER_API_KEY` and you're done" beats "set `ANTHROPIC_API_KEY` for chat, `OPENAI_API_KEY` for embeddings, `GOOGLE_AI_API_KEY` for Gemini."

## What you get

- **One stdio binary** (`mcp-llm-gateway`) that any MCP host can launch.
- **Five tools**: `chat`, `chat_stream`, `embed`, `list_models`, `get_health`.
- **Five chat providers**: Anthropic-direct, OpenRouter (Anthropic shim → routes to Anthropic / OpenAI / Google), OpenAI direct, Voyage (embeddings only), and the local Claude Code CLI (subscription OAuth fallback).
- **Transparent fallback chain**: a transient error from the primary routes the request to the next configured fallback, automatically translating model ids between provider naming conventions. Anthropic's "credit balance too low" is treated as transient.
- **Anthropic-shaped tool surface**: messages, tool_use, structured output via `output_schema`, ephemeral prompt caching all work identically against any chat provider in the chain.

```
host → mcp-llm-gateway:chat({ messages })
                          │
                          ├─ try primary (default: OpenRouter)
                          ├─ on transient → next fallback
                          ├─ on auth-permanent → propagate
                          └─ on credit-balance-too-low → treat as transient
```

## Install

```bash
# Global install (Windows + macOS + Linux, Node 20+ required)
npm install -g @cliwant/mcp-llm-gateway

# Or run with no install:
npx -y @cliwant/mcp-llm-gateway
```

The gateway runs zero-config when **any single API key** is set. With multiple keys, the fallback chain auto-engages.

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "llm-gateway": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-llm-gateway"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-...",
        "ANTHROPIC_API_KEY": "sk-ant-...",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.llm-gateway]
command = "npx"
args = ["-y", "@cliwant/mcp-llm-gateway"]
env = { OPENROUTER_API_KEY = "sk-or-...", OPENAI_API_KEY = "sk-..." }
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "llm-gateway": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-llm-gateway"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-..."
      }
    }
  }
}
```

### Cursor / Cline / Continue.dev

Each host has its own `mcpServers` block in their respective config. The `command` + `args` shape is identical to the examples above.

## Tools

| Tool | Description |
|------|-------------|
| `chat` | One-shot completion with provider fallback. Returns `{ text, model_used, provider_used, input_tokens, output_tokens, stop_reason, usage_cents }`. |
| `chat_stream` | Same as `chat` but emits content_block_delta events. Most MCP hosts buffer the stream and surface the final text — the streaming benefit depends on the host transport. |
| `embed` | Embedding generation with OpenAI / Voyage fallback. Returns `{ embeddings, model_used, provider_used, input_tokens, usage_cents, dims }`. |
| `list_models` | Returns the configured catalog (Anthropic / OpenRouter / OpenAI / Voyage) with capability flags and per-token pricing. |
| `get_health` | Per-provider liveness probe. Returns `[{ provider, ok, latency_ms, last_error }]`. |

Full schemas are advertised by the server via `tools/list` — your host shows them automatically.

### `chat` input schema (excerpt)

```ts
{
  messages: Array<{ role: "user" | "assistant"; content: string | ContentBlock[] }>;
  system?: string;          // ephemeral-cached on Anthropic / OpenRouter
  model?: string;           // omit to use the resolved provider's default
  max_tokens?: number;      // 1..8192, default 1024
  tools?: ToolDefinition[]; // pass through to tool_use
  output_schema?: {         // forces tool_use with this JSON Schema
    name: string;
    schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  };
}
```

When `output_schema` is set, the model is *forced* to return a tool_use block matching the schema. The response `text` is the JSON-stringified input — `JSON.parse(text)` always succeeds and matches the schema.

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `CLIWANT_LLM_PROVIDER` | `auto` | `auto` \| `anthropic` \| `openrouter` \| `openai` \| `cli` |
| `CLIWANT_LLM_FALLBACK_DISABLE` | — | Set to `1` to disable the fallback chain (primary only) |
| `ANTHROPIC_API_KEY` | — | First-party Anthropic key. [Sign up](https://console.anthropic.com/settings/keys). |
| `OPENROUTER_API_KEY` | — | OpenRouter key — single bill across providers. [Sign up](https://openrouter.ai/keys). |
| `OPENAI_API_KEY` | — | OpenAI key. Used for chat (gpt-4o) and embeddings. [Sign up](https://platform.openai.com/api-keys). |
| `VOYAGE_API_KEY` | — | Voyage AI key (embeddings fallback). [Sign up](https://dash.voyageai.com/). |
| `OPENROUTER_HTTP_REFERER` | — | App URL for OpenRouter dashboard attribution |
| `OPENROUTER_APP_NAME` | `cliwant-mcp-llm-gateway` | App name for OpenRouter analytics |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Override for self-hosted / proxy endpoints |
| `CLIWANT_EMBED_DIMS` | `1536` | Output dimensionality for OpenAI embeddings |

### Auto-resolution order

1. **OpenRouter** if `OPENROUTER_API_KEY` is set. This is the production-correct default — single bill, multiple vendors, separate balance from Anthropic-direct.
2. **Anthropic-direct** if `ANTHROPIC_API_KEY` is set.
3. **OpenAI** if `OPENAI_API_KEY` is set.
4. **CLI** (`claude -p`) if the binary is on PATH — useful for OAuth-only auth without API keys.

### Fallback chain (auto mode)

| Primary | Fallback 1 | Fallback 2 |
|---------|------------|------------|
| OpenRouter | Anthropic-direct | OpenAI |
| Anthropic-direct | OpenRouter | OpenAI |
| OpenAI | OpenRouter | Anthropic-direct |
| CLI | _(no fallback)_ | _(no fallback)_ |

Embeddings fall back from OpenAI → Voyage when both keys are configured.

## Why OpenRouter is the auto-default

1. **Single billing relationship**, multi-vendor catalog. The user-facing model picker can offer Claude Sonnet 4.5, GPT-4o, Gemini 2.5 Pro behind one key.
2. **Separate balance** from Anthropic-direct. An empty Anthropic wallet doesn't gate routing — the gateway can still use OpenRouter, which has its own funding.
3. **Anthropic-shaped API**. Tool use and streaming pass through unchanged; the only change vs. Anthropic-direct is the model id naming convention (`anthropic/claude-sonnet-4.5` vs `claude-sonnet-4-5-20250929`), and the gateway translates between them at fallback time.

## Programmatic usage

For hosts that already run their own MCP server and want to embed the gateway:

```ts
import {
  LLMGatewayServer,
  makeAnthropicSdkChatProvider,
  makeOpenRouterChatProvider,
  makeFallbackChatProvider,
  makeOpenAIEmbeddingProvider,
} from "@cliwant/mcp-llm-gateway";

const primary = makeOpenRouterChatProvider({
  apiKey: process.env.OPENROUTER_API_KEY!,
  appName: "MyAgent",
});
const fallback = makeAnthropicSdkChatProvider({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  defaultModel: "claude-sonnet-4-5-20250929",
  name: "anthropic",
});

const chat = makeFallbackChatProvider({
  primary,
  fallbacks: [fallback],
});

const embedding = makeOpenAIEmbeddingProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  dims: 1536,
});

const server = new LLMGatewayServer({ chat, embedding });
await server.connectStdio();
```

For a one-call non-MCP API:

```ts
import { resolveProviders } from "@cliwant/mcp-llm-gateway";

const { chat } = resolveProviders(); // reads from process.env
const response = await chat.complete({
  system: "Reply in one sentence.",
  messages: [{ role: "user", content: "What's prompt caching?" }],
  maxTokens: 200,
});
console.log(response.text, response.providerUsed, response.usageCents);
```

## Verifying your install

```bash
# 1. Confirm the binary is on PATH
mcp-llm-gateway --version  # prints the package version

# 2. Send a tools/list JSON-RPC over stdio
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | mcp-llm-gateway
# → { "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }
```

## Compatibility

| Host | Verified | Notes |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | All platforms |
| Codex CLI | ✅ | Via `mcp_servers` in config.toml |
| Gemini CLI | ✅ | Via `mcpServers` in settings.json |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers config |
| Continue.dev | ✅ | mcpServers config |

## Status

**v0.1** — public preview. The MCP tool surface and fallback semantics are stable. The provider chain is the same one running `practiq.dev`'s production cron in 2026-04-29's launch verification, where it survived an Anthropic credit lapse mid-deploy. See [CHANGELOG](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).

## Built by

[cliwant](https://github.com/cliwant) — open-source primitives for AI-native applications.
