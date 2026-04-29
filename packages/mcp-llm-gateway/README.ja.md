# @cliwant/mcp-llm-gateway

> ベンダー中立な LLM ゲートウェイを **Model Context Protocol** サーバーとして公開。キー 1 つで全プロバイダー (Anthropic / OpenAI / OpenRouter) を利用可能。透過的なフォールバックチェーンにより、クレジット残高不足やレート制限がエージェントを止めないようにします。

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![한국어로 읽기](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)

## 解決する課題

[Practiq](https://practiq.dev) のビルド中に 3 つの理由が浮かび上がりました:

1. **GPT-4o は Anthropic ではない。** ユーザー向けのモデルピッカーが GPT-4o を含む場合、別ベンダーへのルーティングが必要。Anthropic SDK 単体ではルーティング不可。
2. **クレジット残高不足が 400 として連鎖する。** Anthropic のプリペイド残高が 0 になると、すべての chat は `400 invalid_request_error: "Your credit balance is too low…"` を返します。ゲートウェイはこれを transient として扱い、自動でフェイルオーバー。
3. **キーは 1 つで済む。** "`OPENROUTER_API_KEY` を設定すれば完了" は "chat 用に `ANTHROPIC_API_KEY`、埋め込み用に `OPENAI_API_KEY`、Gemini 用に `GOOGLE_AI_API_KEY`" よりも優れています。

## 提供するもの

- **stdio バイナリ 1 個** (`mcp-llm-gateway`) — 任意の MCP ホストから起動可能。
- **5 個のツール**: `chat`, `chat_stream`, `embed`, `list_models`, `get_health`。
- **5 つの chat プロバイダー**: Anthropic 直接、OpenRouter (Anthropic shim → Anthropic / OpenAI / Google ルーティング)、OpenAI 直接、Voyage (埋め込み専用)、ローカル Claude Code CLI (サブスクリプション OAuth フォールバック)。
- **透過的フォールバックチェーン**: primary で transient エラーが発生したら次のフォールバックへ自動ルーティング。プロバイダー間のモデル ID 命名規則も自動翻訳。Anthropic の "credit balance too low" は transient として処理。
- **Anthropic 形ツール表面**: messages、tool_use、`output_schema` による構造化出力、エフェメラルプロンプトキャッシングがチェーン内のすべての chat プロバイダーで同様に動作。

```
host → mcp-llm-gateway:chat({ messages })
                          │
                          ├─ primary を試行 (デフォルト: OpenRouter)
                          ├─ transient → 次のフォールバック
                          ├─ auth permanent → 伝播
                          └─ credit-balance-too-low → transient として処理
```

## インストール

```bash
# グローバルインストール (Windows + macOS + Linux、Node 20 以上)
npm install -g @cliwant/mcp-llm-gateway

# またはインストールせずに実行:
npx -y @cliwant/mcp-llm-gateway
```

ゲートウェイは **API キーが 1 つでも** 設定されていればゼロ設定で動作。複数キーが設定されるとフォールバックチェーンが自動的に有効化されます。

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) または `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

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

各ホストは独自の `mcpServers` ブロックを設定内に持ちます。`command` + `args` の形は上の例と同じです。

## ツール一覧

| ツール | 説明 |
|------|-------------|
| `chat` | フォールバックチェーンを通る一度きりの chat 完成。返り値: `{ text, model_used, provider_used, input_tokens, output_tokens, stop_reason, usage_cents }`。 |
| `chat_stream` | `chat` と同じだが content_block_delta イベントを emit。多くの MCP ホストはストリームをバッファして最終テキストを返す — ストリーミングのメリットはホストのトランスポート次第。 |
| `embed` | OpenAI / Voyage フォールバックの埋め込み生成。返り値: `{ embeddings, model_used, provider_used, input_tokens, usage_cents, dims }`。 |
| `list_models` | 設定された catalog (Anthropic / OpenRouter / OpenAI / Voyage) を capability フラグとトークン単価とともに返す。 |
| `get_health` | プロバイダー別 liveness プローブ。返り値: `[{ provider, ok, latency_ms, last_error }]`。 |

全スキーマはサーバが `tools/list` で公開 — ホストが自動表示。

### `chat` 入力スキーマ (抜粋)

```ts
{
  messages: Array<{ role: "user" | "assistant"; content: string | ContentBlock[] }>;
  system?: string;          // Anthropic / OpenRouter でエフェメラルキャッシュ
  model?: string;           // 省略時は解決されたプロバイダーのデフォルトを使用
  max_tokens?: number;      // 1..8192、デフォルト 1024
  tools?: ToolDefinition[]; // tool_use にパススルー
  output_schema?: {         // この JSON Schema に従って tool_use を強制
    name: string;
    schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  };
}
```

`output_schema` が設定されるとモデルはスキーマに合致する tool_use ブロックを *必ず* 返します。レスポンスの `text` は JSON-stringify された input — `JSON.parse(text)` は常に成功し、スキーマに合致します。

## 環境変数

| 変数 | デフォルト | 説明 |
|------|---------|-------------|
| `CLIWANT_LLM_PROVIDER` | `auto` | `auto` \| `anthropic` \| `openrouter` \| `openai` \| `cli` |
| `CLIWANT_LLM_FALLBACK_DISABLE` | — | `1` でフォールバックチェーン無効化 (primary のみ) |
| `ANTHROPIC_API_KEY` | — | Anthropic 直接キー。[サインアップ](https://console.anthropic.com/settings/keys)。 |
| `OPENROUTER_API_KEY` | — | OpenRouter キー — 複数プロバイダーに単一請求。[サインアップ](https://openrouter.ai/keys)。 |
| `OPENAI_API_KEY` | — | OpenAI キー。chat (gpt-4o) と埋め込みに使用。[サインアップ](https://platform.openai.com/api-keys)。 |
| `VOYAGE_API_KEY` | — | Voyage AI キー (埋め込みフォールバック)。[サインアップ](https://dash.voyageai.com/)。 |
| `OPENROUTER_HTTP_REFERER` | — | OpenRouter ダッシュボード attribution 用アプリ URL |
| `OPENROUTER_APP_NAME` | `cliwant-mcp-llm-gateway` | OpenRouter 分析用アプリ名 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | self-hosted / proxy エンドポイントオーバーライド |
| `CLIWANT_EMBED_DIMS` | `1536` | OpenAI 埋め込み出力次元数 |

### 自動 resolve 順序

1. **OpenRouter** — `OPENROUTER_API_KEY` 設定時。プロダクション correct のデフォルト — 単一請求、複数ベンダー、Anthropic 直接とは別の残高。
2. **Anthropic 直接** — `ANTHROPIC_API_KEY` 設定時。
3. **OpenAI** — `OPENAI_API_KEY` 設定時。
4. **CLI** (`claude -p`) — バイナリが PATH 上にある時。API キーなしで OAuth 認証に有用。

### フォールバックチェーン (auto モード)

| Primary | Fallback 1 | Fallback 2 |
|---------|------------|------------|
| OpenRouter | Anthropic 直接 | OpenAI |
| Anthropic 直接 | OpenRouter | OpenAI |
| OpenAI | OpenRouter | Anthropic 直接 |
| CLI | _(フォールバックなし)_ | _(フォールバックなし)_ |

埋め込みは OpenAI → Voyage の順でフォールバック (両方のキー設定時)。

## なぜ OpenRouter が auto デフォルトなのか

1. **単一請求関係**で複数ベンダーカタログ。ユーザー向けモデルピッカーがキー 1 つで Claude Sonnet 4.5、GPT-4o、Gemini 2.5 Pro を提供可能。
2. **Anthropic 直接とは別の残高**。空の Anthropic ウォレットがルーティングを止めません — ゲートウェイは OpenRouter (自身の資金) を引き続き使用可能。
3. **Anthropic 形 API**。Tool use とストリーミングが変更なくパススルー; Anthropic 直接との唯一の違いはモデル ID 命名規則 (`anthropic/claude-sonnet-4.5` vs `claude-sonnet-4-5-20250929`)。ゲートウェイがフォールバック時に自動翻訳。

## プログラムからの利用

独自の MCP サーバーを運用していてゲートウェイを埋め込みたいホスト向け:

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

MCP 以外の単発 API 呼び出し:

```ts
import { resolveProviders } from "@cliwant/mcp-llm-gateway";

const { chat } = resolveProviders(); // process.env から読む
const response = await chat.complete({
  system: "1 文で答えてください。",
  messages: [{ role: "user", content: "プロンプトキャッシングとは?" }],
  maxTokens: 200,
});
console.log(response.text, response.providerUsed, response.usageCents);
```

## インストールの確認

```bash
# 1. バイナリが PATH 上にあることを確認
mcp-llm-gateway --version  # パッケージバージョンを出力

# 2. stdio で tools/list JSON-RPC を送信
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | mcp-llm-gateway
# → { "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }
```

## 互換性

| ホスト | 確認 | メモ |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | 全プラットフォーム |
| Codex CLI | ✅ | config.toml の `mcp_servers` |
| Gemini CLI | ✅ | settings.json の `mcpServers` |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers 設定 |
| Continue.dev | ✅ | mcpServers 設定 |

## 状態

**v0.1** — public preview。MCP ツール表面とフォールバックセマンティクスは安定。プロバイダーチェーンは `practiq.dev` の本番 cron が 2026-04-29 のローンチ検証で使ったのと同じチェーン — Anthropic クレジット不足を乗り越えました。[CHANGELOG](CHANGELOG.md) を参照。

## ライセンス

MIT — [LICENSE](LICENSE) を参照。

## 提供者

[cliwant](https://github.com/cliwant) — AI-Native アプリケーションのためのオープンソースプリミティブ。
