# @cliwant/mcp-approval-queue

> ツールを使うエージェントのための Human-in-the-Loop 承認キュー — **Model Context Protocol** サーバーとして公開。Claude (Desktop / Code), Codex CLI, Gemini CLI, Cursor, Cline などの MCP 対応ホストとそのまま互換。

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![한국어로 읽기](https://img.shields.io/badge/lang-한국어-blue)](README.ko.md)

## 解決する課題

実世界に作用するエージェント (メール送信、コミットの push、税申告、カード課金) はみな同じ問題に当たります — いくつかのアクションは人間のレビューなしに通すべきではありません。今日はチームごとに承認フローを自前で組んでいます — こちらは Slack ボット、あちらは Notion テーブル、Postgres の上に作った社内ダッシュボードなど。

`@cliwant/mcp-approval-queue` は そのフローを単一の MCP ネイティブプリミティブとして抽出します。エージェントがアクションをキューに入れ、人間がレビューし、エージェントが次のターンで判定を取得する — すべてホストが既に喋っている stdio JSON-RPC チャネル経由で。

```
agent ─┬→ queue_for_approval({ kind, content, metadata, deadline })
       │       (承認 ID を返す)
       │
human ─┼─ get_pending() → レビュー → approve(id) / reject(id) / modify(id, patch)
       │
agent ─┴→ wait_for_decision(id, 30) / get_decision(id)
            (long-poll、または既に決着済みなら即座に返却)
```

キューはトピックごとに分離されているため (`@cliwant/mcp-memory-tiers` と同じ分離プリミティブ)、単一ホストが複数のユーザー / クライアント / プロジェクトを混線なしに扱えます。

## 提供するもの

- **stdio バイナリ 1 個** (`mcp-approval-queue`) — 任意の MCP ホストから起動可能。
- **8 個のツール**: `queue_for_approval`, `get_pending`, `get_decision`, `approve`, `reject`, `modify`, `wait_for_decision`, `list_history`.
- **2 つのストレージバックエンド**: SQLite (ゼロ設定デフォルト — `~/.cliwant/approvals.db`) と Postgres (トピックあたり ~10K 件超で推奨、optional な `pg` 依存)。
- **本番運用済みの優先度ブレンド**: `deadline_proximity * 0.4 + severity * 0.35 + caller_weight * 0.25`。明示的な `priority` を渡せばコンピュテーションをスキップ。
- **厳格なトピック分離**: すべての API 呼び出しに `topic` 必須。API 構造上、トピック横断の漏洩は不可能。
- **追記専用の監査トレイル**: すべての状態遷移 (queued → approved / rejected / modified) はトピック単位の `events` テーブルにタイムスタンプ付きで記録され、規制当局が完全なレビュー履歴を再生できます。

## インストール

```bash
# グローバルインストール (Windows + macOS + Linux、Node 20 以上)
npm install -g @cliwant/mcp-approval-queue

# またはインストールせずに実行:
npx -y @cliwant/mcp-approval-queue
```

そして MCP ホストに接続。例:

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) または `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "approval-queue": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-approval-queue"]
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.approval-queue]
command = "npx"
args = ["-y", "@cliwant/mcp-approval-queue"]
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "approval-queue": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-approval-queue"]
    }
  }
}
```

### Cursor / Cline / Continue

各ホストに固有の `mcpServers` ブロックがあります。`command` + `args` の形は同じ。

## ツール一覧

| ツール | 説明 |
|------|-------------|
| `queue_for_approval` | エージェントが content + metadata と共にアクションをキューに登録。承認 ID と算出された優先度を返す。 |
| `get_pending` | レビュー担当がトピック内の保留中アイテムを優先度 + 締切順で読み出す。 |
| `get_decision` | ID で アイテムの現在の状態を読む。 |
| `approve` | アイテムを承認に。レビュアーノート任意。冪等。 |
| `reject` | アイテムを却下に。レビュアーノート任意。冪等。 |
| `modify` | インラインパッチで承認 — パッチが `content` にシャローマージされ、`was_modified: true` で `approved` に遷移。 |
| `wait_for_decision` | N 秒の long-poll (デフォルト 30、最大 120)。既に決着なら即返却、タイムアウトで `timed_out: true`。 |
| `list_history` | 決定のページネーション付き監査トレイル、status / `since` フィルタ可能。 |

完全な入力スキーマはサーバが `tools/list` で公開 — ホストが自動表示。

### ツール入力スキーマ

```jsonc
// queue_for_approval
{
  "topic":     "string",                        // 必須、scope key
  "kind":      "string",                        // 必須、例: "email_send"
  "title":     "string",                        // 必須、短いラベル
  "content":   { /* 任意の JSON */ },           // 必須
  "metadata":  { "severity": "high|medium|low", "caller_weight": 0..100 },
  "priority":  0..100,                          // 任意、オーバーライド
  "deadline":  "2026-04-30T17:00:00Z"           // 任意、ISO 8601
}

// get_pending
{ "topic": "string", "limit": 1..200, "kind_filter": ["string"] }

// get_decision / approve / reject
{ "topic": "string", "id": "string", "reviewer_note": "string" }

// modify
{ "topic": "string", "id": "string", "patch": { /* JSON */ }, "reviewer_note": "string" }

// wait_for_decision
{ "topic": "string", "id": "string", "timeout_seconds": 1..120 }

// list_history
{
  "topic": "string",
  "status_filter": ["pending"|"approved"|"rejected"|"modified"],
  "since":  "2026-04-01T00:00:00Z",
  "limit":  1..500,
  "offset": 0+
}
```

## ワークフローパターン

### パターン 1 — エージェント側の wait-for-decision

最もシンプルな流れ。エージェントがアクションをキューに入れ、long-poll で判定を待つ (自前のリトライタイマー不要)。

```
1. agent → queue_for_approval({
     topic:    "client/acme",
     kind:     "email_send",
     title:    "Acme ops に 3 月締めサマリ",
     content:  { to: "...", subject: "...", body: "..." },
     metadata: { severity: "medium", caller_weight: 70 },
     deadline: "2026-04-30T17:00:00Z"
   })
   ← { item: { id: "<uuid>", priority: 64, status: "pending", ... } }

2. agent → wait_for_decision({ topic: "client/acme", id: "<uuid>", timeout_seconds: 30 })
   ← (最大 30 秒ブロック)
   ← { item: { status: "approved" | "rejected" | "modified", ... }, timed_out: false }
```

人間がタイムアウトより長くかかった場合、呼び出しは `timed_out: true` と元の `pending` 行を返す — エージェントは再キュー、エスカレーション、デフォルトアクションへのフォールバックが可能。

### パターン 2 — レビュアーダッシュボード

レビュアー側のホスト (受信箱ビュー、Slack ボット、`/pending` のような CLI) が `get_pending` を呼び、判定をレンダリング。

```
1. reviewer → get_pending({ topic: "client/acme", limit: 32 })
   ← { items: [{ id, title, priority, deadline, content, ... }, ...] }

2. 各アイテムでレビュアーが `content` を読み、判断して以下のいずれかを呼び出し:
     approve({ topic, id, reviewer_note? })
     reject({ topic, id, reviewer_note? })
     modify({ topic, id, patch, reviewer_note? })  // インライン編集 + 承認

3. 変更が wait_for_decision でブロックしているエージェントを起こす。
```

### パターン 3 — modify (編集して承認)

レビュアーが小さい部分を直して一気に承認。エージェントは修正された content をピックアップ。

```
modify({
  topic: "client/acme",
  id:    "<uuid>",
  patch: { subject: "レビュー済: 3 月締めサマリ", priority: "high" },
  reviewer_note: "件名を緊急に; ops が先に開くよう high フラグ。"
})
```

パッチは `content` にシャローマージ (トップレベルキーが上書き; ネストオブジェクトは深いマージではなく丸ごと置換)。監査イベントがパッチをそのまま記録 — レビュアーが何を変更したか規制当局が正確に追跡できます。

### パターン 4 — 監査 / リプレイ

```
list_history({ topic: "client/acme", status_filter: ["approved","modified"], since: "2026-01-01" })
```

現時点での行を返す。1 アイテムの完全な遷移ログは `get_decision` の後、紐づく `events` を検査 (サーバーを埋め込んだホストは `store.listEvents(topic, id)` を直接呼び出し可能)。

## 環境変数

| 変数 | デフォルト | 説明 |
|---------|---------|-------------|
| `CLIWANT_STORE` | `sqlite` | `sqlite` または `postgres`。 |
| `CLIWANT_APPROVAL_DB` | `~/.cliwant/approvals.db` | SQLite ファイルパス。 |
| `DATABASE_URL` | — | Postgres 接続文字列。 |
| `CLIWANT_APPROVAL_SCHEMA` | `cliwant_approvals` | Postgres スキーマ名。 |

## Postgres セットアップ

SQLite デフォルトから卒業するとき:

```bash
# ホストに optional pg peer dependency をインストール
npm install pg

CLIWANT_STORE=postgres \
DATABASE_URL=postgresql://user:pw@host:5432/db \
mcp-approval-queue
```

スキーマは起動時に自動作成 (`autoMigrate=true` がデフォルト)。サーバーは状態遷移ごとにトランザクションでの `SELECT ... FOR UPDATE` を使うため、同時レビュアーが同じアイテムを二重承認することは不可能。

## 優先度計算

デフォルトブレンド ([practiq.dev](https://practiq.dev) 承認キューの本番スコアリングを移植):

```
priority = clamp(0..100,
    deadline_proximity * 0.4
  + severity            * 0.35
  + caller_weight       * 0.25
)
```

- `deadline_proximity` — `deadline` がある場合に算出。当日 / 期限超過 = 100、14 日先 = 0。間は線形補間。
- `severity` — metadata から。`"high"` (80), `"medium"` (40), `"low"` (20)、もしくは生の 0..100 数値を受け付ける。省略時はデフォルト 20。
- `caller_weight` — metadata から。生の 0..100。デフォルト 50。

明示的な `priority` を渡すと計算全体をスキップ (ホストが独自スコアラを持つ場合)。値は `[0, 100]` にクランプしてそのまま使う。

同じスコアラが `computePriority({ metadata, deadline })` として export されているため、ホストが UI 内で優先度ヒントを描画する際に式を再実装する必要なし。

## 多言語ワークフロー表現

MCP サーバ自体は言語非依存 — ツールは任意の UTF-8 文字列を受け付ける。コンパニオンスキル (`cliwant-approval-queue`、[grindworks skills](https://github.com/cliwant/agent-tools) リポジトリ内) が 3 言語で同じトリガーフレーズを認識:

| English | Korean | Japanese |
|---------|--------|----------|
| "queue this for review" | "이거 검토 큐에 올려줘" | "これを承認待ちにして" |
| "approve" | "승인" | "承認" |
| "reject" | "반려" | "却下" |
| "approve with edits" | "수정해서 승인" | "編集して承認" |
| "show pending" | "대기 항목 보여줘" | "保留中の項目を見せて" |
| "wait for the human" | "사람 결정 기다려" | "人間の判断を待つ" |

## プログラム的埋め込み (カスタムホスト向け)

```ts
import {
  ApprovalQueueServer,
  SqliteStore,
} from "@cliwant/mcp-approval-queue";

const store = new SqliteStore({ filePath: "./local.db" });
const server = new ApprovalQueueServer({ store });
await server.connectStdio();
```

ストアを直接 import して MCP を完全にスキップし、自前のバックエンド内でテスト済みの承認セマンティクスだけを利用することも可能。

## インストール検証

```bash
# 1. バイナリが PATH にあるか確認
mcp-approval-queue --version

# 2. stdio で tools/list JSON-RPC を送信
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | mcp-approval-queue
```

## 互換性

| ホスト | 検証 | 備考 |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | All platforms |
| Codex CLI | ✅ | config.toml の `mcp_servers` 経由 |
| Gemini CLI | ✅ | settings.json の `mcpServers` 経由 |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers 設定 |
| Continue.dev | ✅ | mcpServers 設定 |

## ステータス

**v0.1** — public preview。MCP ツールサーフェスとストレージスキーマは安定; SQLite デフォルトが推奨の開始バックエンド。[CHANGELOG](CHANGELOG.md) 参照。

## ライセンス

MIT — [LICENSE](LICENSE) 参照。

## 提供者

[cliwant](https://github.com/cliwant) — AI-Native アプリケーションのためのオープンソースプリミティブ。
