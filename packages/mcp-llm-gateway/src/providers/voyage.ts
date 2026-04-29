/**
 * Voyage AI embeddings provider — REST calls to api.voyageai.com.
 *
 * Voyage offers competitive embedding quality (esp. for retrieval-
 * heavy workloads) at lower per-token costs than OpenAI. Used as a
 * cross-provider rescue when OPENAI_API_KEY is absent or rate-limited.
 *
 * Plain fetch — no SDK dependency.
 */

import type {
  EmbedRequest,
  EmbedResponse,
  EmbeddingProvider,
} from "../types.js";
import {
  DEFAULT_VOYAGE_EMBED_MODEL,
  VOYAGE_BASE_URL,
  estimateEmbedCostCents,
} from "../models.js";

export interface VoyageEmbeddingProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModel?: string;
  dims?: number;
}

interface VoyageEmbedResponse {
  object: string;
  data: Array<{ embedding: number[]; index: number; object: string }>;
  model: string;
  usage?: { total_tokens: number };
}

export function makeVoyageEmbeddingProvider(
  config: VoyageEmbeddingProviderConfig,
): EmbeddingProvider {
  const baseURL = config.baseURL ?? VOYAGE_BASE_URL;
  const defaultModel = config.defaultModel ?? DEFAULT_VOYAGE_EMBED_MODEL;
  const dims = config.dims ?? 1024;

  return {
    name: "voyage",
    defaultModel,
    dims,

    async embed(req: EmbedRequest): Promise<EmbedResponse> {
      const modelId = req.model ?? defaultModel;
      const inputs = Array.isArray(req.input) ? req.input : [req.input];
      const res = await fetch(`${baseURL}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          input: inputs,
        }),
      });
      if (!res.ok) {
        let msg = `Voyage ${res.status}`;
        try {
          const j = (await res.json()) as { detail?: string };
          if (j.detail) msg = `${res.status} ${j.detail}`;
        } catch {
          // status-only fallback
        }
        throw new Error(msg);
      }
      const j = (await res.json()) as VoyageEmbedResponse;
      const sorted = [...j.data].sort((a, b) => a.index - b.index);
      return {
        embeddings: sorted.map((d) => d.embedding),
        modelUsed: j.model || modelId,
        providerUsed: "voyage",
        inputTokens: j.usage?.total_tokens,
        usageCents: estimateEmbedCostCents(modelId, j.usage?.total_tokens),
      };
    },
  };
}
