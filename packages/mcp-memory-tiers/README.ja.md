# @grindworks/mcp-memory-tiers

> あらゆる LLM エージェントのための 3 段階永続メモリ (digest / working-set / long-term vector) — **Model Context Protocol** サーバーとして公開。Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline など MCP 対応ホストとそのまま互換。

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![한국어로 읽기](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)

## 解決する課題

すべてのコーディング / チャット / エージェントアシスタントは同じ記憶問題を持っています:

- 先週決めたことをモデルが忘れる。
- "API キーの命名規則は何だっけ?" — 毎週月曜日に繰り返し。
- 数時間かけて慣習を教えても、新しいチャットセッションは毎回ゼロから。

`@grindworks/mcp-memory-tiers` は MCP 対応ホストに安定した 3 段階永続メモリを提供します。モデルはツール呼び出しでファクトを書き込み、必要なときに読み戻します — アプリ固有のグルーコードは不要。

```
┌─────────────────────────────────────────────────────────┐
│  T1 digest        — トピック単位の単一ローリング要約    │
│                     ("どこで終わったか?")                │
├─────────────────────────────────────────────────────────┤
│  T2 working_set   — 直近 K ターン / 分                  │
│                     ("直前に何があったか?")              │
├─────────────────────────────────────────────────────────┤
│  T3 long_term     — フルアーカイブ、ハイブリッド検索    │
│                     ("2 ヶ月前に X について話した")     │
└─────────────────────────────────────────────────────────┘
```

## 提供するもの

- **stdio バイナリ 1 個** (`mcp-memory-tiers`) — 任意の MCP ホストから起動可能。
- **8 個のツール**: `store_context`, `retrieve_relevant`, `get_digest`, `set_active_digest`, `get_working_set`, `update_context`, `delete_context`, `get_context`.
- **2 つのストレージバックエンド**: SQLite (ゼロ設定デフォルト — `~/.grindworks/memory.db`) と Postgres + pgvector (トピックあたり ~10K エントリ超で推奨)。
- **プラグ可能な埋め込み**: デフォルトはノーオプ (キーワードのみ検索) と `text-embedding-3-small` 用の OpenAI 互換プロバイダー。
- **厳格なトピック分離**: すべてのエントリは `topic` (ユーザー ID / クライアント ID / プロジェクト ID / セッション ID 任意) で分割。API 構造上、トピック間の漏えいは不可能。

## インストール

```bash
# グローバルインストール (Windows + macOS + Linux、Node 20 以上)
npm install -g @grindworks/mcp-memory-tiers

# またはインストールせずに実行:
npx @grindworks/mcp-memory-tiers
```

その後 MCP ホストに接続。例:

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) または `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "memory-tiers": {
      "command": "npx",
      "args": ["-y", "@grindworks/mcp-memory-tiers"],
      "env": {
        "GRINDWORKS_EMBEDDING": "openai",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.memory-tiers]
command = "npx"
args = ["-y", "@grindworks/mcp-memory-tiers"]
env = { GRINDWORKS_EMBEDDING = "openai", OPENAI_API_KEY = "sk-..." }
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "memory-tiers": {
      "command": "npx",
      "args": ["-y", "@grindworks/mcp-memory-tiers"]
    }
  }
}
```

## ツール一覧

| ツール | 説明 |
|------|-------------|
| `store_context` | ファクト / 決定 / 設定を tier に保存。 |
| `retrieve_relevant` | ハイブリッド検索 (pinned → vector → keyword)。 |
| `get_digest` | アクティブなローリング要約エントリの読み込み。 |
| `set_active_digest` | ダイジェストをアトミックに置換 (古いものはアーカイブ)。 |
| `get_working_set` | 最近の working_set エントリを時系列で読み込み。 |
| `update_context` | 既存エントリの tags / pinned / content にパッチ。 |
| `delete_context` | ID で エントリをハード削除。 |
| `get_context` | ID で 単一エントリを読み込み。 |

全スキーマはサーバが `tools/list` で公開 — ホストが自動表示。

## 環境変数

| 変数 | デフォルト | 説明 |
|---------|---------|-------------|
| `GRINDWORKS_STORE` | `sqlite` | `sqlite` または `postgres`。 |
| `GRINDWORKS_MEMORY_DB` | `~/.grindworks/memory.db` | SQLite ファイルパス。 |
| `DATABASE_URL` | — | Postgres 接続文字列。 |
| `GRINDWORKS_SCHEMA` | `grindworks_memory` | Postgres スキーマ名。 |
| `GRINDWORKS_EMBEDDING` | `null` | `null` (キーワードのみ) または `openai`。 |
| `OPENAI_API_KEY` | — | embedding=`openai` 時に必須。 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenRouter / Together / セルフホスト用オーバーライド。 |
| `GRINDWORKS_EMBED_DIMS` | `1024` | 埋め込み次元 (ストアのカラムと一致が必要)。 |

## ライセンス

MIT — [LICENSE](LICENSE) を参照。

## 提供者

[grindworks](https://github.com/grindworks-org) — AI-Native アプリケーションのためのオープンソースプリミティブ。
