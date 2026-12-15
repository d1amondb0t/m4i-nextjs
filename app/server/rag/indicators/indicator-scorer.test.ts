import type { Ollama } from "ollama";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_RAG_PIPELINE_CONFIGURATION as defaults } from "../pipeline/rag-pipeline-helper";
import { ollamaRerankerScores } from "../retrieval/reranker-helper";
import { indicatorScorer } from "./indicator-scorer";

const config = {
  ...defaults,
  reranking: {
    ...defaults.reranking,
    runtime: "ollama" as const,
    model: "score",
  },
};
afterEach(() => {
  vi.unstubAllEnvs();
});

it("skips caching unless enabled and the model digest is known", async () => {
  const list = vi.fn().mockRejectedValue(new Error("unavailable"));
  const client = { list } as unknown as Ollama;
  vi.stubEnv("INDICATOR_RERANK_CACHE", undefined);
  expect(await indicatorScorer(client, config)).toBe(ollamaRerankerScores);
  expect(list).not.toHaveBeenCalled();
  vi.stubEnv("INDICATOR_RERANK_CACHE", "true");
  expect(await indicatorScorer(client, config)).toBe(ollamaRerankerScores);
  expect(list).toHaveBeenCalledOnce();
});

it("reuses completed scores only for matching inputs, collection and model digest", async () => {
  vi.stubEnv("INDICATOR_RERANK_CACHE", "true");
  let digest = "v1";
  const generate = vi
    .fn()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({
      logprobs: [
        {
          top_logprobs: [
            { token: "Yes", logprob: -4 },
            { token: "a", logprob: -8 },
            { token: "b", logprob: -8 },
          ],
        },
      ],
    });
  const client = {
    generate,
    list: async () => ({ models: [{ name: "score:latest", digest }] }),
  } as unknown as Ollama;
  async function invoke(
    passages = ["a", "b"],
    collection = "first",
    question = "q",
  ) {
    const scorer = await indicatorScorer(client, { ...config, collection });
    return scorer(client, "score", question, passages);
  }
  await expect(invoke()).rejects.toThrow("unavailable");
  const first = await invoke();
  expect(first).toHaveLength(2);
  generate.mockClear();
  expect(await invoke()).toEqual(first);
  expect(generate).not.toHaveBeenCalled();
  await invoke(["b", "a"]);
  await invoke(["a", "c"]);
  await invoke(undefined, "other");
  await invoke(undefined, undefined, "different");
  digest = "v2";
  await invoke();
  expect(generate).toHaveBeenCalledTimes(10);
});

it("only caches valid embedding batches and reuses them across jobs", async () => {
  vi.stubEnv("INDICATOR_RERANK_CACHE", "true");
  const embed = vi
    .fn()
    .mockResolvedValueOnce({ embeddings: [] })
    .mockResolvedValueOnce({ embeddings: [[1]] })
    .mockResolvedValueOnce({ embeddings: [[1, NaN]] })
    .mockResolvedValue({ embeddings: [[1, 0]] });
  const client = {
    embed,
    list: async () => ({
      models: [{ name: "score", digest: "embedding-build" }],
    }),
  } as unknown as Ollama;
  async function invoke() {
    const scorer = await indicatorScorer(client, config);
    return scorer(client, "score", "question", ["a"], [5, -10]);
  }
  for (let i = 0; i < 3; i++)
    await expect(invoke()).rejects.toThrow("invalid ZeRank embedding batch");
  const scores = await invoke();
  expect(scores[0]).toBeCloseTo(0.731059);
  expect(await invoke()).toEqual(scores);
  expect(embed).toHaveBeenCalledTimes(4);
});
