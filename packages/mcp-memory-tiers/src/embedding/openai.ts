import type { EmbeddingProvider } from "./types.js";

/**
 * OpenAI `text-embedding-3-small` provider. Selected when the host
 * sets `OPENAI_API_KEY` (or passes an explicit `apiKey` to the
 * constructor). Honors OpenAI's `dimensions` parameter so the
 * caller can pin a specific column width — the default matches
 * SqliteStore / PostgresStore (1024 dims).
 *
 * Why this provider in the default ship:
 *   - text-embedding-3-small is $0.02 / 1M tokens (cheap)
 *   - 1024-dim slice is near-lossless for English-only corpora
 *   - The OpenAI shape is the most common embedding API contract
 *     so `OPENAI_API_KEY` doubles as a config knob for OpenRouter,
 *     Together, Mistral, etc. via their compatibility shims.
 */
export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name: string;
  readonly dims: number;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(opts: {
    apiKey?: string;
    model?: string;
    /** OpenAI's embeddings endpoint. Override to point at OpenRouter
     *  (`https://openrouter.ai/api/v1`) or a self-hosted proxy. */
    baseUrl?: string;
    dims?: number;
  } = {}) {
    this.apiKey =
      opts.apiKey ?? process.env.OPENAI_API_KEY?.trim() ?? "";
    if (!this.apiKey) {
      throw new Error(
        "OpenAIEmbeddingProvider requires an apiKey or OPENAI_API_KEY env",
      );
    }
    this.model = opts.model ?? "text-embedding-3-small";
    this.baseUrl =
      opts.baseUrl ??
      process.env.OPENAI_BASE_URL?.trim() ??
      "https://api.openai.com/v1";
    this.dims = opts.dims ?? 1024;
    this.name = `openai:${this.model}@${this.dims}`;
  }

  async embed(text: string): Promise<number[] | null> {
    const trimmed = text.trim().replace(/\s+/g, " ");
    if (!trimmed) return null;
    try {
      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: trimmed,
          dimensions: this.dims,
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "<unreadable>");
        console.warn(
          `[mcp-memory-tiers] embedding ${this.model} returned ${res.status}: ${body.slice(0, 200)}`,
        );
        return null;
      }
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const vec = json?.data?.[0]?.embedding;
      if (!Array.isArray(vec) || vec.length !== this.dims) {
        console.warn(
          `[mcp-memory-tiers] unexpected embedding shape (got ${
            Array.isArray(vec) ? `${vec.length} dims` : typeof vec
          }, expected ${this.dims})`,
        );
        return null;
      }
      return vec;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[mcp-memory-tiers] embedding fetch failed: ${msg}`);
      return null;
    }
  }
}
