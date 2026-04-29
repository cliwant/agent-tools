# @grindworks/mcp-llm-gateway

> 🚧 **Status: design draft** — schema locked, implementation pending.
>
> A vendor-agnostic LLM gateway, exposed as a Model Context Protocol server. One key, all providers (Anthropic / OpenAI / OpenRouter / Gemini), with a transparent fallback chain so an Anthropic credit lapse or an OpenAI rate-limit doesn't gate your agent's calls.

## What it does

The gateway speaks the same Anthropic Messages API contract that Claude / Codex / Gemini already use, but multiplexes it across providers internally:

```
host → mcp-llm-gateway:chat({ messages, model: "auto" })
                          │
                          ├─ try OpenRouter (default primary)
                          ├─ on transient → fall back to Anthropic-direct
                          ├─ on auth-permanent → propagate
                          └─ on credit-balance-too-low → treat as transient,
                                                          rescue via fallback
```

## Tools (planned)

| Tool | Description |
|------|-------------|
| `chat` | Send a chat completion. Picks the best-available provider per the configured chain. Supports streaming + tool_use. |
| `embed` | Generate an embedding. Falls back across providers identically. |
| `list_models` | Return the catalog of model ids available to the caller's plan. |
| `get_health` | Per-provider liveness check (latency probe + last-error). |

## Why not just use the Anthropic SDK directly

Three reasons surfaced during the build of [Practiq](https://practiq.dev):

1. **GPT-4o is not Anthropic.** A user picker that includes GPT-4o requires a different vendor on the wire. The SDK alone can't route there.
2. **Credit-balance lapses cascade as 400s.** When the Anthropic prepaid balance hits zero, every chat returns `400 invalid_request_error: "Your credit balance is too low…"`. The gateway treats this as transient and fails over to OpenRouter automatically.
3. **One key story.** "Set OPENROUTER_API_KEY and you're done" beats "set ANTHROPIC_API_KEY for chat, OPENAI_API_KEY for embeddings, GOOGLE_AI_API_KEY for Gemini."

## Status

Scheduled for implementation after `@grindworks/mcp-memory-tiers` reaches v0.2 (vector path complete on both stores). The design here matches the production-tested fallback chain in `practiq.dev`'s `src/lib/claude/provider.ts` — porting that file is the bulk of the work.

[Subscribe to the changelog](https://github.com/seungdo-keum/grindworks-mcp-llm-gateway/releases) to get notified when v0.1 ships.

## License

MIT.
