/**
 * Claude CLI provider — spawns `claude -p` with stream-json output.
 *
 * Used when the operator has no API key but does have the Claude Code
 * CLI installed and authenticated via OAuth subscription. Useful for
 * local dogfood. Slight token overhead (the CLI injects its own
 * system context unless we explicitly suppress it via isolation flags).
 *
 * The CLI surface does not currently expose Tool Use or structured
 * output — those fields are silently ignored on this path. Callers
 * that depend on tool_use should configure an API-key-based provider.
 *
 * Cross-platform notes:
 *   - On Windows, we resolve the binary path via `where` once at
 *     module load and spawn directly (shell:false). Spawning with
 *     shell:true on Windows causes cmd.exe to drop empty-string args
 *     like `--setting-sources ""`, which corrupts the CLI's argv.
 *   - System prompts are written to a temp file and passed via
 *     `--system-prompt-file` to sidestep shell escaping of newlines.
 *   - A single neutral cwd (empty tmp dir) is reused for every spawn
 *     so the CLI doesn't pick up the host's CLAUDE.md or .claude/.
 */

import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ChatMessage,
  ChatProvider,
  CompleteRequest,
  CompleteResponse,
  StreamEvent,
} from "../types.js";
import { DEFAULT_CLI_MODEL_ALIAS } from "../models.js";

/**
 * Resolve the claude executable once at module load. Falls back to the
 * shell resolver if `where`/`which` fails.
 */
const CLAUDE_BIN: string = (() => {
  const whereCmd = process.platform === "win32" ? "where" : "which";
  try {
    const r = spawnSync(whereCmd, ["claude"], { encoding: "utf-8" });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).find((l) => l.trim());
      if (first) return first.trim();
    }
  } catch {
    // ignore — fall through to default
  }
  return "claude";
})();

/**
 * Neutral cwd — without this the CLI inherits the host's cwd and
 * picks up CLAUDE.md, .claude/rules/**, and project awareness.
 */
const CLI_SANDBOX_CWD: string = (() => {
  try {
    return mkdtempSync(join(tmpdir(), "cliwant-llm-gateway-cli-"));
  } catch {
    return tmpdir();
  }
})();

function writeSystemPromptFile(prompt: string): {
  path: string;
  cleanup: () => void;
} {
  const path = join(CLI_SANDBOX_CWD, `sys-${randomUUID()}.txt`);
  writeFileSync(path, prompt, "utf-8");
  // Forward-slashes to the CLI to avoid Windows backslash escape issues.
  const cliPath = path.replace(/\\/g, "/");
  return {
    path: cliPath,
    cleanup: () => {
      try {
        unlinkSync(path);
      } catch {
        // ignore — tmp dir will be cleaned eventually
      }
    },
  };
}

function messageContentToText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "tool_use") {
        return `[tool_use ${b.name}(${JSON.stringify(b.input)})]`;
      }
      if (b.type === "tool_result") {
        return `[tool_result ${b.tool_use_id}: ${b.content}]`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function renderHistoryForCli(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0].role === "user") {
    return messageContentToText(messages[0].content);
  }
  const prior = messages.slice(0, -1);
  const current = messages[messages.length - 1];
  const priorBlock = prior
    .map(
      (m) =>
        `<${m.role === "user" ? "human" : "assistant"}>\n${messageContentToText(m.content)}\n</${m.role === "user" ? "human" : "assistant"}>`,
    )
    .join("\n");
  const currentText =
    current.role === "user"
      ? messageContentToText(current.content)
      : `[The previous assistant message was:]\n${messageContentToText(current.content)}\n\n[Continue the conversation.]`;
  return `<conversation_history>\n${priorBlock}\n</conversation_history>\n\n${currentText}`;
}

interface ParsedEvent {
  kind: "delta" | "final" | "error" | "ignored";
  text?: string;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
}

function parseCliLine(line: string): ParsedEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "ignored" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "ignored" };
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.type === "stream_event") {
    const ev = obj.event as Record<string, unknown> | undefined;
    if (ev?.type === "content_block_delta") {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        return { kind: "delta", text: delta.text };
      }
    }
    return { kind: "ignored" };
  }

  if (obj.type === "result") {
    if (obj.is_error) {
      return {
        kind: "error",
        error:
          typeof obj.result === "string"
            ? obj.result
            : String(obj.subtype ?? "cli error"),
      };
    }
    const usage = obj.usage as Record<string, unknown> | undefined;
    return {
      kind: "final",
      text: typeof obj.result === "string" ? obj.result : undefined,
      inputTokens:
        typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined,
      outputTokens:
        typeof usage?.output_tokens === "number"
          ? usage.output_tokens
          : undefined,
    };
  }

  return { kind: "ignored" };
}

export interface CliChatProviderConfig {
  /**
   * If true, ANTHROPIC_API_KEY is removed from the spawned env so the
   * CLI falls back to subscription OAuth. Use when the API key has no
   * billing — the CLI errors "Credit balance is too low" before
   * attempting OAuth otherwise.
   */
  stripApiKey?: boolean;
  defaultModel?: string;
}

export function makeCliChatProvider(
  config: CliChatProviderConfig = {},
): ChatProvider {
  const defaultModel = config.defaultModel ?? DEFAULT_CLI_MODEL_ALIAS;

  function buildArgs(req: CompleteRequest, sysFilePath: string): string[] {
    return [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--no-session-persistence",
      // Isolation: make the CLI behave as a pure function of (system,
      // messages). Without these it leaks Claude Code's workspace
      // awareness — auto-memory across calls, user CLAUDE.md, project
      // settings, skills — into every response.
      "--setting-sources",
      "",
      "--tools",
      "",
      "--disable-slash-commands",
      "--model",
      req.model ?? defaultModel,
      "--system-prompt-file",
      sysFilePath,
    ];
  }

  function buildEnv(): NodeJS.ProcessEnv {
    const passEnv: NodeJS.ProcessEnv = { ...process.env };
    if (config.stripApiKey) {
      delete passEnv.ANTHROPIC_API_KEY;
    }
    return passEnv;
  }

  return {
    name: "cli",
    defaultModel,

    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      const sysFile = writeSystemPromptFile(req.system);
      const history = renderHistoryForCli(req.messages);
      const args = buildArgs(req, sysFile.path);

      const result = await new Promise<{
        text: string;
        inputTokens?: number;
        outputTokens?: number;
      }>((resolve, reject) => {
        const proc = spawn(CLAUDE_BIN, args, {
          shell: false,
          cwd: CLI_SANDBOX_CWD,
          env: buildEnv(),
        });

        let buffer = "";
        let fullText = "";
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        let errored: string | null = null;

        proc.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf-8");
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const parsed = parseCliLine(line);
            if (parsed.kind === "delta" && parsed.text) {
              fullText += parsed.text;
            } else if (parsed.kind === "final") {
              if (parsed.text && !fullText) fullText = parsed.text;
              inputTokens = parsed.inputTokens;
              outputTokens = parsed.outputTokens;
            } else if (parsed.kind === "error") {
              errored = parsed.error ?? "cli error";
            }
          }
        });

        proc.stderr.on("data", (chunk: Buffer) => {
          const s = chunk.toString("utf-8");
          if (s.toLowerCase().includes("error")) {
            errored = errored ?? s.slice(0, 400);
          }
        });

        proc.on("error", (err) => {
          sysFile.cleanup();
          reject(
            new Error(
              `Claude CLI spawn failed: ${err.message}. Is the 'claude' binary on PATH?`,
            ),
          );
        });

        proc.on("close", (code) => {
          sysFile.cleanup();
          if (errored) {
            reject(new Error(errored));
            return;
          }
          if (code !== 0 && !fullText) {
            reject(new Error(`Claude CLI exited with code ${code}`));
            return;
          }
          resolve({ text: fullText, inputTokens, outputTokens });
        });

        proc.stdin.write(history);
        proc.stdin.end();
      });

      return {
        text: result.text,
        modelUsed: req.model ?? defaultModel,
        providerUsed: "cli",
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      };
    },

    async *stream(req: CompleteRequest): AsyncIterable<StreamEvent> {
      const sysFile = writeSystemPromptFile(req.system);
      const history = renderHistoryForCli(req.messages);
      const args = buildArgs(req, sysFile.path);
      const proc = spawn(CLAUDE_BIN, args, {
        shell: false,
        cwd: CLI_SANDBOX_CWD,
        env: buildEnv(),
      });

      const queue: StreamEvent[] = [];
      let done = false;
      let waiter: (() => void) | null = null;
      const push = (ev: StreamEvent): void => {
        queue.push(ev);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w();
        }
      };

      let buffer = "";
      let fullText = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      proc.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf-8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const parsed = parseCliLine(line);
          if (parsed.kind === "delta" && parsed.text) {
            fullText += parsed.text;
            push({ type: "delta", text: parsed.text });
          } else if (parsed.kind === "final") {
            if (parsed.text && !fullText) fullText = parsed.text;
            inputTokens = parsed.inputTokens;
            outputTokens = parsed.outputTokens;
          } else if (parsed.kind === "error") {
            push({ type: "error", error: parsed.error ?? "cli error" });
          }
        }
      });

      proc.on("error", (err) => {
        sysFile.cleanup();
        push({ type: "error", error: `Claude CLI spawn failed: ${err.message}` });
        done = true;
        if (waiter) {
          waiter();
          waiter = null;
        }
      });

      proc.on("close", () => {
        sysFile.cleanup();
        push({
          type: "done",
          text: fullText,
          modelUsed: req.model ?? defaultModel,
          providerUsed: "cli",
          usage:
            inputTokens !== undefined || outputTokens !== undefined
              ? { input: inputTokens ?? 0, output: outputTokens ?? 0 }
              : undefined,
        });
        done = true;
        if (waiter) {
          waiter();
          waiter = null;
        }
      });

      proc.stdin.write(history);
      proc.stdin.end();

      while (true) {
        if (queue.length > 0) {
          const ev = queue.shift()!;
          yield ev;
          if (ev.type === "done" || ev.type === "error") return;
        } else if (done) {
          return;
        } else {
          await new Promise<void>((r) => {
            waiter = r;
          });
        }
      }
    },
  };
}

/**
 * Returns true when the `claude` binary is resolvable on PATH. Used by
 * the auto-resolver to decide whether the CLI fallback is viable.
 */
export function isCliAvailable(): boolean {
  return CLAUDE_BIN !== "claude" || hasClaudeOnPath();
}

function hasClaudeOnPath(): boolean {
  const whereCmd = process.platform === "win32" ? "where" : "which";
  try {
    const r = spawnSync(whereCmd, ["claude"], { encoding: "utf-8" });
    return r.status === 0;
  } catch {
    return false;
  }
}
