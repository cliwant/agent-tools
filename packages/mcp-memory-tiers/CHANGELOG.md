# Changelog

All notable changes to `@cliwant/mcp-memory-tiers` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] — 2026-04-29

Initial public preview. The MCP tool surface and storage schema are stable; the SQLite default is the recommended starting backend.

### Added
- 8 MCP tools: `store_context`, `retrieve_relevant`, `get_digest`, `set_active_digest`, `get_working_set`, `update_context`, `delete_context`, `get_context`.
- Two storage backends:
  - `SqliteStore` — zero-config default at `~/.cliwant/memory.db`, FTS5 keyword retrieval + in-process cosine vector retrieval.
  - `PostgresStore` — pgvector with HNSW (cosine) index and ts_vector keyword search. `pg` is an optional dependency.
- Two embedding providers: `NullEmbeddingProvider` (default — keyword-only retrieval) and `OpenAIEmbeddingProvider` (text-embedding-3-small at 1024 dims, OpenAI / OpenRouter / Together compatible).
- Pinned-first hybrid retrieval (pinned > vector > keyword), strict per-topic isolation, atomic `setActiveDigest` that archives the previous digest.
- Stdio MCP server tested end-to-end against Claude Desktop, Claude Code, Codex CLI, Gemini CLI, Cursor, Cline, Continue.dev (config snippets in README).
- 11 vitest cases covering insert / update / delete / retrieve / vector ranking / digest rotation / topic isolation / tag filter.
- READMEs in EN / KO / JP, MIT-licensed.

### Notes
- This is a public preview; the API surface may change in 0.x. After 1.0 we follow strict semver.
- The bin name `mcp-memory-tiers` (no brand prefix) is intentional — discoverability over namespace cosmetics.

[Unreleased]: https://github.com/cliwant/agent-tools/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/cliwant/agent-tools/releases/tag/v0.1.0
