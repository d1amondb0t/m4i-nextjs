import { createHash } from "node:crypto";
import type { Ollama } from "ollama";
import type { RagPipelineConfiguration } from "@/types/rag-pipeline-type";
import { ollamaRerankerScores } from "../retrieval/reranker-helper";

// Bounded, process-local. Retain only digests and scores, never document text.
const scores = new Map<string, number[]>();
const MAX_ENTRIES = 1024;

export async function indicatorScorer(
  client: Ollama,
  config: RagPipelineConfiguration,
): Promise<typeof ollamaRerankerScores> {
  if (
    config.reranking.runtime !== "ollama" ||
    process.env.INDICATOR_RERANK_CACHE !== "true"
  )
    return ollamaRerankerScores;
  const tag = config.reranking.model;
  // A tag can be replaced between jobs. Skip caching if we cannot resolve it.
  const models = await client.list().catch(() => null);
  const digest = models?.models.find(
    (m) => m.name === tag || m.name === tag + ":latest",
  )?.digest;
  if (!digest) return ollamaRerankerScores;
  return async (ollama, model, question, passages, head) => {
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          config.collection,
          config.ollamaHost,
          model,
          digest,
          question,
          passages,
        ]),
      )
      .digest("hex");
    const hit = scores.get(key);
    if (hit) return hit.slice();
    const result = await ollamaRerankerScores(
      ollama,
      model,
      question,
      passages,
      head,
    );
    if (scores.size >= MAX_ENTRIES) scores.delete(scores.keys().next().value!);
    scores.set(key, result.slice());
    return result;
  };
}
