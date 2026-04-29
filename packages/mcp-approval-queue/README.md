# @grindworks/mcp-approval-queue

> 🚧 **Status: design draft** — schema locked, implementation pending.
>
> A human-in-the-loop approval queue for tool-using agents, exposed as a Model Context Protocol server. The agent enqueues an action it wants to take; a human reviews + approves/rejects/modifies; the agent picks up the verdict on the next turn.

## What it does

Most agents that touch the real world (send an email, push a commit, file a tax return, charge a card) shouldn't go through without human review. Today every team rolls their own approval flow. This package gives you a stable, MCP-native one:

```
agent ─┬→ queue_for_approval({ kind, content, metadata })
       │       (returns approval_id)
       │
human ─┼─ get_pending() / approve(id) / reject(id) / modify(id, patch)
       │
agent ─┴→ wait_for_decision(id) / get_decision(id)
            (blocks or polls until human acts)
```

The queue is per-topic (same isolation primitive as `mcp-memory-tiers`) so a single host can serve multiple users / clients / projects without crossover.

## Tools (planned)

| Tool | Description |
|------|-------------|
| `queue_for_approval` | Enqueue an action with content + metadata. Returns an approval id. |
| `get_pending` | List pending items in a topic, sorted by priority + age. |
| `approve` | Mark an item approved. Optional reviewer note. |
| `reject` | Mark an item rejected. Optional reviewer note. |
| `modify` | Approve with an inline patch — the agent picks up the modified content. |
| `get_decision` | Read the current state of an item by id. |
| `wait_for_decision` | Long-poll up to N seconds for a decision (returns immediately if already settled). |

## Priority + sorting

The default sort blends three signals (the same blend used in `practiq.dev`'s production approval queue):

- **deadline proximity** — D-day driven urgency
- **anomaly severity** — high / medium / low flag from the agent
- **client importance** — caller-supplied weight

The host can pass a custom `rank` callback when embedding the server.

## Why this matters

Every agent that ships to humans (email drafters, codebase committers, financial assistants, ops bots) reinvents this wheel. The queue is the most copy-pasted module in the [Practiq](https://practiq.dev) codebase — extracting it as a primitive lets every Claude / Codex / Gemini host share the same, well-tested approval semantics.

## Status

Schema locked, MCP tool surface drafted. Implementation tracked under [grindworks-mcp-approval-queue#1](https://github.com/seungdo-keum/grindworks-mcp-approval-queue/issues/1).

## License

MIT.
