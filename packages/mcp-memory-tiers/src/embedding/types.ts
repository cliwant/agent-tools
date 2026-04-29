/**
 * Embedding-provider contract. Pluggable so the host can pick the
 * vendor (OpenAI, Voyage, Cohere, local) without touching server
 * code. Default ships as a no-op so the package runs zero-config.
 */
export interface EmbeddingProvider {
  /** Stable provider name surfaced in diagnostics. */
  readonly name: string;
  /** Vector dimension the provider emits. Used to validate that the
   *  store's column matches; mismatches return null instead of a
   *  silent corruption. */
  readonly dims: number;
  /** Embed a single string. Returns null on transport/quota error
   *  (callers downgrade to keyword-only retrieval). */
  embed(text: string): Promise<number[] | null>;
}
