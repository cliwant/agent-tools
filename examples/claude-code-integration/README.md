# Example — Claude Code with `@cliwant/mcp-memory-tiers`

A 5-minute walkthrough showing what changes when a Claude Code session has persistent memory.

## Setup

1. Install the package globally:
   ```bash
   npm install -g @cliwant/mcp-memory-tiers
   ```

2. Add it to your Claude Code config (`~/.claude/claude_desktop_config.json`):
   ```json
   {
     "mcpServers": {
       "memory-tiers": {
         "command": "mcp-memory-tiers",
         "env": {
           "CLIWANT_EMBEDDING": "openai",
           "OPENAI_API_KEY": "sk-..."
         }
       }
     }
   }
   ```

3. Restart Claude Code.

## What changes

### Without memory-tiers

Every new conversation, you re-explain:
- Your project layout (where source / tests / config live)
- Your code style (2 spaces, tabs, semicolons, single vs double quotes)
- Your decisions (which DB, which auth, which deploy target)
- The team's vocabulary (what you call things internally)

### With memory-tiers

Day 1, you tell Claude:
> "From now on always use 2-space indentation. Save it."

Claude calls `store_context`:
```json
{
  "topic": "project/my-app",
  "tier": "long_term",
  "title": "Indent style",
  "content": "User prefers 2-space indentation, not tabs.",
  "tags": ["preference", "code-style"],
  "pinned": true
}
```

Day 8, fresh session, you ask Claude to write a new function. It:

1. Calls `get_digest({ topic: "project/my-app" })` to load the rolling summary.
2. Calls `retrieve_relevant({ topic: "project/my-app", query: "code style", limit: 5 })`.
3. The pinned indent-style entry comes back first.
4. Writes the function with 2-space indents — without you re-prompting.

## Topic conventions

The `topic` field is your isolation boundary. Pick a stable identifier:

| Use case | Topic pattern |
|----------|---------------|
| All your personal preferences across projects | `user/<your-handle>` |
| One repo / monorepo | `project/<repo-name>` |
| One client (B2B agencies, accountants) | `client/<client-id>` |
| One ephemeral task that shouldn't survive | `session/<uuid>` |

## What goes where

| Tier | When to use | Example |
|------|-------------|---------|
| `working_set` | Recent raw turns ("we just discussed X") | "Decided to use Postgres for this feature" |
| `long_term` | Facts you want findable later | "Owner wants weekly Friday status emails" |
| `digest` | Rolling 30-day summary | (Claude generates via `set_active_digest`) |

`pinned: true` survives every digest rebuild — use sparingly for facts that should always be in recall (preferences, hard constraints).

## Two-session demo

A real transcript across two Claude Code sessions. The first session teaches; the second session remembers.

### Session 1 (Monday)

```
You:  I'm building an internal CRM. Stack is Next.js 15 + Supabase + Stripe.
      Always use kebab-case for filenames and 2-space indents.
      Save those preferences for the project.

Claude: [calls store_context for indent style + filename casing,
         topic="project/crm", tier="long_term", pinned=true]
        Saved your preferences.
```

### Session 2 (Friday, fresh chat)

```
You:  Let's add a customer-search component.

Claude: [calls retrieve_relevant({ topic: "project/crm", query: "customer search component", limit: 8 })]
        [pinned hits return: indent style + filename casing]
        I'll create `customer-search.tsx` (kebab-case per your preference)
        with 2-space indents...
```

Notice Claude didn't ask "what's your filename convention" or "tabs or spaces" — it pulled them from the pinned entries.

## When it's worth setting up

You'll feel the value most when:
- You work on the same project across multiple sessions per day / week.
- You have idiosyncratic conventions Claude wouldn't guess.
- You hop between projects with different stacks (the per-`topic` isolation matters).

You'll feel it least when:
- Every session is a one-shot script.
- The project's conventions are fully captured in a CLAUDE.md / .editorconfig that Claude already reads.

## Cleanup

Forget everything for one project:

```
You:  rm -rf my project memory.

Claude: [for each entry in the topic, calls delete_context]
        Cleared 47 entries from project/crm.
```

Or wipe the whole local store:

```bash
rm ~/.cliwant/memory.db
```

## Troubleshooting

**The model isn't using the memory.** It might not be calling the tools. Try explicit: "Check `get_digest({ topic: 'project/...' })` before answering."

**Embeddings aren't doing anything.** Check `tools/list` response for `vector_path_active`. If false, your embedding provider isn't configured — set `CLIWANT_EMBEDDING=openai` and `OPENAI_API_KEY` in the host's MCP env block, then restart the host.

**Wrong client's data showing up.** The topic isolation is strict — if you're seeing cross-topic leakage, that's a bug. File at https://github.com/cliwant/agent-tools/issues with a repro.
