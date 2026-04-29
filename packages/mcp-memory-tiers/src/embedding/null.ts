import type { EmbeddingProvider } from "./types.js";

/**
 * Default `EmbeddingProvider` — produces no embeddings. The store
 * treats nulls as "fall back to keyword/recency retrieval." Picked
 * automatically when the host hasn't configured an embedding key,
 * so a fresh `npm install` + `mcp-memory-tiers` runs without any
 * external API dependency.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly name = "null";
  readonly dims = 0;
  async embed(_text: string): Promise<number[] | null> {
    return null;
  }
}
