# Changelog

All notable changes to `@cliwant/mcp-llm-gateway` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-04-29

Initial public preview.

### Added

- **MCP server** (`mcp-llm-gateway` stdio binary) exposing five tools:
  - `chat` — one-shot completion with provider fallback. Returns
    `{ text, model_used, provider_used, input_tokens, output_tokens,
    stop_reason, usage_cents }`.
  - `chat_stream` — streaming variant emitting content_block_delta
    events.
  - `embed` — embedding generation with cross-provider fallback.
  - `list_models` — static catalog of configured models with
    capability flags and per-token pricing.
  - `get_health` — per-provider liveness probe.
- **Five chat providers**: Anthropic-direct, OpenRouter (Anthropic
  shim), OpenAI direct, Voyage (embeddings only), and Claude Code CLI
  (OAuth subscription fallback).
- **Transparent fallback chain** — Anthropic-shaped contract is shared
  across providers, so retrying a failed call against the next
  provider needs no caller-side code. Includes a carve-out for
  Anthropic's "credit balance is too low" 400 error: it's classified
  as transient so an empty Anthropic wallet routes through OpenRouter
  instead of surfacing as a 5xx.
- **Structured output via `output_schema`** — sets Anthropic
  `tool_choice` (or OpenAI `response_format: json_schema`) and unwraps
  the response so `JSON.parse(text)` always succeeds and matches the
  schema.
- **Prompt caching** — system prompt and tools array are marked
  ephemeral on Anthropic-compatible providers, cutting billable input
  cost by 75-90% on cache hits.
- **Auto-resolution** from environment: `CLIWANT_LLM_PROVIDER=auto`
  picks OpenRouter first when its key is present, then Anthropic-
  direct, then OpenAI, then CLI. Ports the production-correct
  resolution order from `practiq.dev`'s `provider.ts` (Round 12,
  2026-04-29) where the auto path was corrected to prefer OpenRouter.
- **Programmatic embedding** — `LLMGatewayServer`, `resolveProviders`,
  and individual provider factories are all exported so hosts can
  embed the gateway in their own MCP server.
- **Cross-platform CLI provider** — resolves the `claude` binary via
  `where`/`which` once at module load, spawns with `shell: false` to
  preserve empty-string args on Windows, isolates cwd to a neutral
  tmp directory so the CLI doesn't pick up the host's CLAUDE.md.
- **Trilingual README** — English (canonical), Korean, Japanese.

### Notes

The provider chain is the same one running `practiq.dev`'s production
cron in 2026-04-29's launch verification, where it survived an
Anthropic credit lapse mid-deploy because OpenRouter was already
configured as the fallback and the credit-balance carve-out routed
the request transparently.
