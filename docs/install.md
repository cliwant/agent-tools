# Install — grindworks MCP servers

Cross-platform install walkthrough. Verified on macOS (Apple Silicon + Intel), Windows 11 (incl. Snapdragon ARM64), and Ubuntu 22.04+.

---

## 1. Prerequisites

- **Node.js 20 or newer** on PATH. Check with `node --version`.
- An MCP-aware host (one of):
  - Claude Desktop (macOS, Windows)
  - Claude Code (any platform — VS Code, terminal, IDE)
  - Codex CLI
  - Gemini CLI
  - Cursor (with MCP enabled)
  - Cline (VS Code extension)
  - Continue.dev

If you don't have Node 20+:

### macOS

```bash
# Homebrew
brew install node@20

# Or fnm (preferred for switching versions)
brew install fnm
fnm install 20 && fnm use 20
```

### Windows

```powershell
# winget (preferred)
winget install OpenJS.NodeJS.LTS

# Or fnm
winget install Schniz.fnm
fnm install 20
fnm use 20
```

For Snapdragon ARM64: the official Node 20 LTS Windows installer ships native ARM64 binaries. `better-sqlite3` (the dependency for our local SQLite store) also ships a prebuilt `win32-arm64` artifact, so no compilation is required.

### Linux (Ubuntu 22.04+)

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

---

## 2. Install a package

```bash
# Globally (preferred when you'll use it from multiple hosts)
npm install -g @grindworks/mcp-memory-tiers

# Or run-once via npx (the host can launch it without a global install)
npx -y @grindworks/mcp-memory-tiers --help
```

Verify the binary is on PATH:

```bash
mcp-memory-tiers --version
# → 0.1.0
```

If `mcp-memory-tiers` is not found after a global install:

- **macOS / Linux**: ensure `npm bin -g` is on your PATH (`echo $PATH`). Common locations: `/usr/local/bin`, `~/.npm-global/bin`, `~/.fnm/.../bin`.
- **Windows**: ensure `npm prefix -g` is on your PATH. Common location: `%APPDATA%\npm`.

---

## 3. Wire into your MCP host

Pick the host you use and follow its config snippet. After saving, restart the host.

### Claude Desktop

Config file:
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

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

### Claude Code

Config file: `~/.claude/claude_desktop_config.json` (same shape as Claude Desktop). Or use the Claude Code GUI: **Settings → Connected MCP Servers → Add server**.

### Codex CLI

Config file: `~/.codex/config.toml`

```toml
[mcp_servers.memory-tiers]
command = "npx"
args    = ["-y", "@grindworks/mcp-memory-tiers"]
env     = { GRINDWORKS_EMBEDDING = "openai", OPENAI_API_KEY = "sk-..." }
```

Restart Codex CLI; the tools become available via the `@memory-tiers/*` namespace.

### Gemini CLI

Config file: `~/.gemini/settings.json`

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

### Cursor

Open Cursor → **Settings** → **MCP** → **+ Add New MCP Server**:

- **Type**: stdio
- **Command**: `npx`
- **Args**: `-y @grindworks/mcp-memory-tiers`

Click **Save**. The MCP icon in the chat input shows the connected server.

### Cline (VS Code)

Open the Cline panel → **Configure MCP Servers**. Add:

```json
{
  "memory-tiers": {
    "command": "npx",
    "args": ["-y", "@grindworks/mcp-memory-tiers"],
    "disabled": false
  }
}
```

### Continue.dev

`~/.continue/config.json`:

```json
{
  "mcpServers": [
    {
      "name": "memory-tiers",
      "command": "npx",
      "args": ["-y", "@grindworks/mcp-memory-tiers"]
    }
  ]
}
```

---

## 4. Verify the install

After restarting the host, run a quick smoke test from the chat:

> "Use the `store_context` tool to remember that I prefer 2-space indentation. Use topic `me/prefs` and tag it `preference` with `pinned: true`."

The model should call the tool and confirm. Then:

> "Use `retrieve_relevant` to find what you know about my coding preferences. Topic `me/prefs`."

It should return the entry you just stored, with `source: "pinned"`.

If the tool calls fail, check the host's MCP server logs:

- **Claude Desktop**: open the MCP debug panel (varies by version), or check the log files in:
  - macOS: `~/Library/Logs/Claude/`
  - Windows: `%APPDATA%\Claude\logs\`
- **Claude Code**: check the chat output panel for tool errors.
- **Codex CLI**: run with `--log-level=debug`.

---

## 5. (Optional) Switch from SQLite to Postgres

The default storage is `~/.grindworks/memory.db`, a single-process SQLite file. For multi-host or larger corpora (>10K entries / topic), point at Postgres + pgvector:

```bash
npm install pg               # only needed for postgres mode
```

Update the env block in your host config:

```json
"env": {
  "GRINDWORKS_STORE": "postgres",
  "DATABASE_URL": "postgresql://user:pw@host:5432/dbname",
  "GRINDWORKS_EMBEDDING": "openai",
  "OPENAI_API_KEY": "sk-..."
}
```

The server creates its schema (`grindworks_memory`) and tables on first run. You only need:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

Run on whatever Postgres you already use — the server lives in its own schema and won't collide with your app tables.

---

## 6. Uninstall

```bash
npm uninstall -g @grindworks/mcp-memory-tiers
rm -rf ~/.grindworks   # remove local SQLite store
```

Then remove the `mcpServers.memory-tiers` block from your host config.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `command not found: mcp-memory-tiers` | Global npm `bin` not on PATH | Add `$(npm prefix -g)/bin` (macOS/Linux) or `%APPDATA%\npm` (Windows) to PATH |
| Server starts but tools don't appear in the host | Host hasn't picked up the config | Fully quit + restart the host |
| `EACCES` when installing globally on macOS/Linux | npm trying to write to a protected dir | Use fnm instead, or `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to PATH |
| `better-sqlite3 was compiled against a different Node.js version` | Node version changed after install | `npm rebuild -g better-sqlite3` or reinstall the package |
| Tools call returns `embedding_provider: "null"` but you set `OPENAI_API_KEY` | Env var not propagated to the npx subprocess | Move the env block into the host config so it's set when the host launches the server |
