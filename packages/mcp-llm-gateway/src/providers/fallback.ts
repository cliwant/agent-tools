/**
 * Fallback chain — wraps a primary chat provider with an ordered list
 * of fallbacks. On a transient error from the primary, the next
 * provider is invoked. Permanent errors propagate.
 *
 * Behaviour ported from the production-tested provider in
 * fractional-ai-command-center:
 *   - `complete()` tries primary; on transient error tries each
 *     fallback in order, returning the first that succeeds.
 *   - `stream()` is conservative: only fails over if the primary
 *     throws or emits an error event BEFORE producing any delta /
 *     tool_use. Mid-stream failover is impossible (already-emitted
 *     deltas can't be undone) so we commit to primary the moment any
 *     real output arrives.
 *   - The fallback request preserves the caller's `outputSchema` and
 *     tool definitions verbatim — every chat provider in the chain
 *     speaks the same Anthropic-shaped contract.
 *   - Model translation: when failing over, we use the fallback's
 *     defaultModel unless the request's model id is already in the
 *     vendor-prefixed form (e.g. "openai/gpt-4o" passed straight
 *     through to OpenRouter).
 *
 * Critical carve-out: Anthropic's "credit balance is too low" error
 * comes back as HTTP 400 (looks permanent) but is operationally
 * transient — a separately-funded OpenRouter balance can serve the
 * same call. The classifier treats credit-balance messages as
 * transient so an empty Anthropic wallet doesn't gate the agent.
 */

import type {
  ChatProvider,
  CompleteRequest,
  CompleteResponse,
  StreamEvent,
} from "../types.js";

/**
 * Classify an error from a chat provider. Returns true if the call
 * should be retried against a fallback, false if the error is
 * permanent (auth, schema, malformed request) and must propagate.
 */
export function isTransientProviderError(err: unknown): boolean {
  const msg =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!msg) return true;
  const lower = msg.toLowerCase();

  // Special case: Anthropic returns HTTP 400 with body
  //   {"type":"invalid_request_error","message":"Your credit balance
  //    is too low to access the Anthropic API…"}
  // when the account runs out of prepaid credit. The 400 status looks
  // permanent, but a topped-up account or — more importantly — a
  // configured fallback can serve the same request. Treat as transient
  // so the FallbackProvider routes around the empty wallet instead of
  // surfacing a 5xx to the caller.
  if (lower.includes("credit balance") || lower.includes("credit_balance")) {
    return true;
  }

  // Permanent errors — don't retry, propagate.
  if (
    lower.includes("invalid api key") ||
    lower.includes("authentication") ||
    lower.includes("unauthorized") ||
    lower.includes("schema mismatch") ||
    lower.includes("invalid_request_error") ||
    lower.includes("400 ")
  ) {
    return false;
  }

  // Transient — retry on the next provider.
  return (
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("429") ||
    lower.includes("503") ||
    lower.includes("502") ||
    lower.includes("504") ||
    lower.includes("overloaded") ||
    lower.includes("internal server error") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("network") ||
    lower.includes("fetch failed") ||
    lower.includes("timeout")
  );
}

export interface FallbackProviderConfig {
  primary: ChatProvider;
  /**
   * Ordered fallback list — tried left-to-right when primary throws
   * a transient error.
   */
  fallbacks: ChatProvider[];
}

/**
 * Translate model ids between provider naming conventions. We don't
 * try to support arbitrary translations — agents almost never pin a
 * specific model, they accept the default.
 */
function translateModelForFallback(
  reqModel: string | undefined,
  fallbackDefault: string,
): string {
  if (!reqModel) return fallbackDefault;
  // If the request already looks like a vendor-prefixed id, keep it.
  if (reqModel.includes("/")) return reqModel;
  return fallbackDefault;
}

export function makeFallbackChatProvider(
  cfg: FallbackProviderConfig,
): ChatProvider {
  const { primary, fallbacks } = cfg;

  return {
    name: primary.name,
    defaultModel: primary.defaultModel,

    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      let lastErr: unknown;
      try {
        return await primary.complete(req);
      } catch (err) {
        if (!isTransientProviderError(err)) throw err;
        lastErr = err;
        // eslint-disable-next-line no-console
        console.warn(
          `[mcp-llm-gateway] ${primary.name} complete failed, trying fallbacks: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      for (const fb of fallbacks) {
        try {
          const fallbackReq: CompleteRequest = {
            ...req,
            model: translateModelForFallback(req.model, fb.defaultModel),
          };
          return await fb.complete(fallbackReq);
        } catch (err) {
          lastErr = err;
          if (!isTransientProviderError(err)) throw err;
          // eslint-disable-next-line no-console
          console.warn(
            `[mcp-llm-gateway] fallback ${fb.name} also failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      throw lastErr instanceof Error
        ? lastErr
        : new Error(`All providers failed: ${String(lastErr)}`);
    },

    async *stream(req: CompleteRequest): AsyncIterable<StreamEvent> {
      // Try primary first. If the very first event is an error or the
      // generator throws before yielding any delta/tool_use, switch to
      // fallback. After any output arrives we commit to primary.
      let primaryStarted = false;
      try {
        for await (const ev of primary.stream(req)) {
          if (ev.type === "delta" || ev.type === "tool_use") {
            primaryStarted = true;
          }
          if (ev.type === "error" && !primaryStarted) {
            // eslint-disable-next-line no-console
            console.warn(
              `[mcp-llm-gateway] ${primary.name} stream errored before output, trying fallbacks`,
            );
            break;
          }
          yield ev;
          if (ev.type === "done") return;
        }
      } catch (err) {
        if (primaryStarted || !isTransientProviderError(err)) throw err;
        // eslint-disable-next-line no-console
        console.warn(
          `[mcp-llm-gateway] ${primary.name} stream threw before output, trying fallbacks`,
        );
      }

      for (const fb of fallbacks) {
        const fallbackReq: CompleteRequest = {
          ...req,
          model: translateModelForFallback(req.model, fb.defaultModel),
        };
        let fallbackStarted = false;
        try {
          for await (const ev of fb.stream(fallbackReq)) {
            if (ev.type === "delta" || ev.type === "tool_use") {
              fallbackStarted = true;
            }
            if (ev.type === "error" && !fallbackStarted) break;
            yield ev;
            if (ev.type === "done") return;
          }
          if (fallbackStarted) return;
        } catch (err) {
          if (fallbackStarted) throw err;
          if (!isTransientProviderError(err)) throw err;
        }
      }
    },
  };
}
