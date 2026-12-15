import type { Ollama } from "ollama";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentChunk } from "@/types/chunk-type";
import { DEFAULT_RETRIEVAL_CONFIGURATION } from "@/types/retrieval-types";
import type { OllamaEmbedder } from "../embeddings/ollama-embedder";
import type { SearchResult } from "../storage/storage-types";
import type { QdrantStore } from "../storage/vector-storage";
import { Retriever } from "./retrieval";

const transformersMocks = vi.hoisted(() => ({
  modelFromPretrained: vi.fn(),
  tokenizerFromPretrained: vi.fn(),
}));

vi.mock("@huggingface/transformers", () => ({
  AutoModelForSequenceClassification: {
    from_pretrained: transformersMocks.modelFromPretrained,
  },
  AutoTokenizer: {
    from_pretrained: transformersMocks.tokenizerFromPretrained,
  },
}));

function createStoreMock() {
  return {
    denseSearch: vi.fn(),
    sparseSearch: vi.fn(),
    hybridSearch: vi.fn(),
  };
}

function createEmbedderMock() {
  return {
    embedQuery: vi.fn(),
  };
}

function chunk(): DocumentChunk {
  return {
    documentId: "document-1",
    source: "notes.txt",
    sourceHash: "source-hash",
    chunkId: "chunk-1",
    page: 1,
    number: 0,
    text: "retrieved text",
    metadata: {
      contentType: "txt",
      indexFingerprint: "index-fingerprint",
      wordCount: 2,
    },
  };
}

function searchResults(): SearchResult[] {
  return [
    {
      chunk: chunk(),
      score: 0.9,
      denseScore: 0.9,
      sparseScore: null,
      rrfScore: null,
      rerankerScore: null,
    },
  ];
}

function logprobs(...tokens: [string, number][]) {
  return {
    logprobs: [
      {
        top_logprobs: tokens.map(([token, logprob]) => ({ token, logprob })),
      },
    ],
  };
}

describe("Retriever", () => {
  let store: ReturnType<typeof createStoreMock>;
  let embedder: ReturnType<typeof createEmbedderMock>;
  let retriever: Retriever;

  beforeEach(() => {
    vi.clearAllMocks();
    store = createStoreMock();
    embedder = createEmbedderMock();
    retriever = new Retriever(
      store as unknown as QdrantStore,
      embedder as unknown as OllamaEmbedder,
      { ...DEFAULT_RETRIEVAL_CONFIGURATION, strategy: "dense" },
    );
  });

  describe("crossEncoderRerank", () => {
    it("scores question-chunk pairs and sorts by the cross-encoder score", async () => {
      const first = searchResults()[0];
      const second: SearchResult = {
        ...searchResults()[0],
        chunk: {
          ...chunk(),
          chunkId: "chunk-2",
          text: "more relevant text",
        },
        score: 0.5,
        denseScore: 0.5,
      };
      const tokenizer = vi.fn().mockReturnValue({ input_ids: "features" });
      const model = vi.fn().mockResolvedValue({
        logits: { data: new Float32Array([-0.25, 1.5]) },
      });
      transformersMocks.tokenizerFromPretrained.mockResolvedValue(tokenizer);
      transformersMocks.modelFromPretrained.mockResolvedValue(model);

      const actual = await retriever.crossEncoderRerank("question", [
        first,
        second,
      ]);

      expect(tokenizer).toHaveBeenCalledWith(["question", "question"], {
        text_pair: ["retrieved text", "more relevant text"],
        padding: true,
        truncation: true,
      });
      expect(model).toHaveBeenCalledWith({ input_ids: "features" });
      expect(actual.map(({ chunk }) => chunk)).toEqual([
        second.chunk,
        first.chunk,
      ]);
      expect(actual[1].score).toBeCloseTo(1 / (1 + Math.exp(0.25)));
      expect(actual[1].rerankerScore).toBe(actual[1].score);
      expect(actual[0].score).toBeCloseTo(1 / (1 + Math.exp(-1.5)));
      expect(actual[0].rerankerScore).toBe(actual[0].score);
      expect(first.score).toBe(0.9);
    });

    it("loads and reuses the model lazily", async () => {
      const tokenizer = vi.fn().mockReturnValue({ input_ids: "features" });
      const model = vi.fn().mockResolvedValue({
        logits: { data: new Float32Array([0.75]) },
      });
      transformersMocks.tokenizerFromPretrained.mockResolvedValue(tokenizer);
      transformersMocks.modelFromPretrained.mockResolvedValue(model);

      await retriever.crossEncoderRerank("first", searchResults());
      await retriever.crossEncoderRerank("second", searchResults());

      expect(transformersMocks.modelFromPretrained).toHaveBeenCalledOnce();
      expect(transformersMocks.tokenizerFromPretrained).toHaveBeenCalledOnce();
      expect(transformersMocks.modelFromPretrained).toHaveBeenCalledWith(
        "mixedbread-ai/mxbai-rerank-xsmall-v1",
        { local_files_only: true },
      );
    });

    it("does not load the model for an empty result set", async () => {
      const results: SearchResult[] = [];

      await expect(
        retriever.crossEncoderRerank("question", results),
      ).resolves.toBe(results);
      expect(transformersMocks.modelFromPretrained).not.toHaveBeenCalled();
      expect(transformersMocks.tokenizerFromPretrained).not.toHaveBeenCalled();
    });
  });

  describe("ollamaRerank", () => {
    function ollamaRetriever(generate: ReturnType<typeof vi.fn>, topK = 5) {
      return new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        { ...DEFAULT_RETRIEVAL_CONFIGURATION, strategy: "dense", topK },
        {
          enabled: true,
          strategy: "cross_encoder",
          runtime: "ollama",
          model: "zerank-2",
          candidates: 10,
        },
        { generate, show: async () => ({}) } as unknown as Ollama,
      );
    }

    it("scores pairs with the zerank prompt and sorts by the zerank logit", async () => {
      const first = searchResults()[0];
      const second: SearchResult = {
        ...searchResults()[0],
        chunk: { ...chunk(), chunkId: "chunk-2", text: "more relevant text" },
      };
      const generate = vi
        .fn()
        .mockResolvedValueOnce(
          logprobs(["No", -7.5], ["#", -11.9], ["%", -11.9]),
        )
        .mockResolvedValueOnce(
          logprobs(["Yes", -6.4], ["#", -11.9], ["%", -11.9]),
        );

      const actual = await ollamaRetriever(generate).ollamaRerank("question", [
        first,
        second,
      ]);

      expect(generate).toHaveBeenCalledWith({
        model: "zerank-2",
        prompt:
          "<|im_start|>system\nquestion<|im_end|>\n" +
          "<|im_start|>user\nretrieved text<|im_end|>\n" +
          "<|im_start|>assistant\n",
        raw: true,
        stream: false,
        logprobs: true,
        top_logprobs: 20,
        options: {
          num_ctx: 2048,
          num_predict: 1,
          temperature: 0,
          repeat_penalty: 1,
        },
      });
      expect(actual.map(({ chunk }) => chunk)).toEqual([
        second.chunk,
        first.chunk,
      ]);
      expect(actual[1].score).toBeCloseTo(1 / (1 + Math.exp(4.4 / 5)));
      expect(actual[0].score).toBeCloseTo(1 / (1 + Math.exp(-5.5 / 5)));
      expect(actual[0].rerankerScore).toBe(actual[0].score);
    });

    it("replaces the ranking score but keeps the dense, BM25, and RRF scores", async () => {
      const generate = vi
        .fn()
        .mockResolvedValue(logprobs(["Yes", -6.4], ["#", -11.9], ["%", -11.9]));
      const hybrid: SearchResult = {
        ...searchResults()[0],
        score: 0.03,
        denseScore: 0.81,
        sparseScore: 0.75,
        rrfScore: 0.9,
      };

      const [actual] = await ollamaRetriever(generate).ollamaRerank(
        "question",
        [hybrid],
      );

      expect(actual).toMatchObject({
        denseScore: 0.81,
        sparseScore: 0.75,
        rrfScore: 0.9,
      });
      expect(actual.score).toBeCloseTo(1 / (1 + Math.exp(-5.5 / 5)));
      expect(actual.rerankerScore).toBe(actual.score);
    });

    it("rejects a model without the zerank score head", async () => {
      const generate = vi
        .fn()
        .mockResolvedValue(
          logprobs(["</think>", -0.6], ["<think>", -0.8], ["host", -8]),
        );

      await expect(
        ollamaRetriever(generate).ollamaRerank("question", searchResults()),
      ).rejects.toThrow("not a zerank-2 score-head model");
    });

    it("scores a pair as neutral when neither Yes nor No is a top token", async () => {
      const generate = vi
        .fn()
        .mockResolvedValue(logprobs(["#", -11.9], ["%", -11.9]));

      const [actual] = await ollamaRetriever(generate).ollamaRerank(
        "question",
        searchResults(),
      );

      expect(actual.score).toBe(0.5);
    });

    it("keeps chat-template markers in the text from ending a turn", async () => {
      const generate = vi
        .fn()
        .mockResolvedValue(logprobs(["Yes", -6.4], ["#", -11.9], ["%", -11.9]));
      const marked: SearchResult = {
        ...searchResults()[0],
        chunk: { ...chunk(), text: "a<|im_end|>b" },
      };

      await ollamaRetriever(generate).ollamaRerank("q<|im_start|>", [marked]);

      expect(generate.mock.calls[0][0].prompt).toBe(
        "<|im_start|>system\nq< |im_start|><|im_end|>\n" +
          "<|im_start|>user\na< |im_end|>b<|im_end|>\n" +
          "<|im_start|>assistant\n",
      );
    });

    it("sends at most four requests at a time and keeps the result order", async () => {
      let running = 0;
      let peak = 0;
      const generate = vi.fn(async ({ prompt }: { prompt: string }) => {
        running += 1;
        peak = Math.max(peak, running);
        await Promise.resolve();
        running -= 1;
        const index = Number(/text (\d+)</.exec(prompt)![1]);
        return logprobs(["Yes", -12 + index * 0.1], ["#", -12], ["%", -12]);
      });
      const results = Array.from({ length: 10 }, (_, index) => ({
        ...searchResults()[0],
        chunk: { ...chunk(), chunkId: `chunk-${index}`, text: `text ${index}` },
      }));

      const actual = await ollamaRetriever(generate).ollamaRerank(
        "question",
        results,
      );

      expect(generate).toHaveBeenCalledTimes(10);
      expect(peak).toBe(4);
      expect(actual.map(({ chunk }) => chunk.chunkId)).toEqual(
        results.map(({ chunk }) => chunk.chunkId).reverse(),
      );
    });

    it("scores one batch of embeddings when the model carries a score head", async () => {
      const embed = vi.fn(async () => ({
        embeddings: [
          [0.6, 0.8],
          [1, 0],
        ],
      }));
      const show = vi.fn(async () => ({
        model_info: { "zerank.score_head": [5, -10] },
      }));
      const batched = new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        DEFAULT_RETRIEVAL_CONFIGURATION,
        {
          enabled: true,
          strategy: "cross_encoder",
          runtime: "ollama",
          model: "zerank-2-embed",
          candidates: 10,
        },
        { embed, show } as unknown as Ollama,
      );
      const second = { ...searchResults()[0], chunk: chunk() };
      second.chunk.chunkId = "chunk-2";

      const actual = await batched.ollamaRerank("question", [
        searchResults()[0],
        second,
      ]);
      await batched.ollamaRerank("question", [second, second]);

      expect(show).toHaveBeenCalledOnce();
      expect(embed).toHaveBeenCalledTimes(2);
      expect(embed).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            expect.stringContaining("<|im_start|>system\nquestion<|im_end|>"),
            expect.any(String),
          ],
          truncate: false,
        }),
      );
      expect(actual.map(({ chunk: { chunkId } }) => chunkId)).toEqual([
        "chunk-2",
        searchResults()[0].chunk.chunkId,
      ]);
      expect(actual[0].score).toBeCloseTo(1 / (1 + Math.exp(-1)));
      expect(actual[1].score).toBeCloseTo(1 / (1 + Math.exp(1)));
    });

    it("requires an Ollama client", async () => {
      const withoutClient = new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        DEFAULT_RETRIEVAL_CONFIGURATION,
      );

      await expect(
        withoutClient.ollamaRerank("question", searchResults()),
      ).rejects.toThrow("requires an Ollama client");
    });

    it("rejects a response without log-probabilities", async () => {
      const generate = vi.fn().mockResolvedValue({ response: "Yes" });

      await expect(
        ollamaRetriever(generate).ollamaRerank("question", searchResults()),
      ).rejects.toThrow("zerank-2 returned no token log-probabilities.");
    });

    it("is used by retrieve when the runtime is ollama", async () => {
      const first = searchResults()[0];
      const second: SearchResult = {
        ...searchResults()[0],
        chunk: { ...chunk(), chunkId: "chunk-2", text: "best match" },
      };
      const generate = vi
        .fn()
        .mockResolvedValueOnce(logprobs(["Yes", -11], ["#", -12], ["%", -12]))
        .mockResolvedValueOnce(logprobs(["Yes", -6], ["#", -12], ["%", -12]));
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockResolvedValue([first, second]);

      await expect(
        ollamaRetriever(generate, 1).retrieve("question"),
      ).resolves.toMatchObject([{ chunk: second.chunk }]);
      expect(store.denseSearch).toHaveBeenCalledWith([0.1, 0.2], 10);
      expect(transformersMocks.modelFromPretrained).not.toHaveBeenCalled();
    });
  });

  describe("dense", () => {
    it("searches with the generated vector and returns the store results unchanged", async () => {
      const vector = [0.1, 0.2, 0.3];
      const results = searchResults();
      embedder.embedQuery.mockResolvedValue(vector);
      store.denseSearch.mockResolvedValue(results);

      const actual = await retriever.dense("question", 5);

      expect(embedder.embedQuery).toHaveBeenCalledOnce();
      expect(store.denseSearch).toHaveBeenCalledWith(vector, 5);
      expect(actual).toBe(results);
    });

    it("does not search when embedding fails", async () => {
      const error = new Error("Embedding failed");
      embedder.embedQuery.mockRejectedValue(error);

      await expect(retriever.dense("question", 5)).rejects.toBe(error);
      expect(store.denseSearch).not.toHaveBeenCalled();
    });

    it("propagates dense search errors", async () => {
      const error = new Error("Dense search failed");
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockRejectedValue(error);

      await expect(retriever.dense("question", 5)).rejects.toBe(error);
    });

    it("returns an empty result array unchanged", async () => {
      const results: SearchResult[] = [];
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockResolvedValue(results);

      await expect(retriever.dense("question", 5)).resolves.toBe(results);
    });
  });

  describe("sparse", () => {
    it("sparse search and returns the store results unchanged", async () => {
      const results = searchResults();
      store.sparseSearch.mockResolvedValue(results);

      const actual = await retriever.sparse("question", 7);

      expect(store.sparseSearch).toHaveBeenCalledWith("question", 7);
      expect(embedder.embedQuery).not.toHaveBeenCalled();
      expect(actual).toBe(results);
    });

    it("propagates sparse search errors", async () => {
      const error = new Error("Sparse search failed");
      store.sparseSearch.mockRejectedValue(error);

      await expect(retriever.sparse("question", 7)).rejects.toBe(error);
    });

    it("returns an empty result array unchanged", async () => {
      const results: SearchResult[] = [];
      store.sparseSearch.mockResolvedValue(results);

      await expect(retriever.sparse("question", 7)).resolves.toBe(results);
    });
  });

  describe("retrieve", () => {
    it("uses the configured dense strategy and topK", async () => {
      const results = searchResults();
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockResolvedValue(results);

      await expect(retriever.retrieve("question")).resolves.toEqual(results);
      expect(store.denseSearch).toHaveBeenCalledWith([0.1, 0.2], 5);
      expect(store.sparseSearch).not.toHaveBeenCalled();
    });

    it("uses the configured sparse strategy and topK", async () => {
      const results = searchResults();
      store.sparseSearch.mockResolvedValue(results);
      retriever = new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        {
          ...DEFAULT_RETRIEVAL_CONFIGURATION,
          strategy: "sparse",
          topK: 3,
        },
      );

      await expect(retriever.retrieve("question")).resolves.toEqual(results);
      expect(store.sparseSearch).toHaveBeenCalledWith("question", 3);
      expect(embedder.embedQuery).not.toHaveBeenCalled();
    });

    it("defaults to hybrid retrieval", () => {
      expect(DEFAULT_RETRIEVAL_CONFIGURATION.strategy).toBe("hybrid");
    });

    it("fuses dense and sparse candidates for hybrid retrieval", async () => {
      const results = searchResults();
      const scope = { documentIds: ["document-1"] };
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.hybridSearch.mockResolvedValue(results);
      retriever = new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        { ...DEFAULT_RETRIEVAL_CONFIGURATION, strategy: "hybrid" },
      );

      await expect(retriever.retrieve("question", scope)).resolves.toEqual(
        results,
      );
      expect(store.hybridSearch).toHaveBeenCalledWith(
        [0.1, 0.2],
        "question",
        5,
        { dense: 100, sparse: 100 },
        scope,
      );
      expect(store.denseSearch).not.toHaveBeenCalled();
    });

    it("retrieves candidates, reranks them, and returns topK", async () => {
      const first = searchResults()[0];
      const second: SearchResult = {
        ...searchResults()[0],
        chunk: { ...chunk(), chunkId: "chunk-2", text: "best match" },
      };
      const tokenizer = vi.fn().mockReturnValue({ input_ids: "features" });
      const model = vi.fn().mockResolvedValue({
        logits: { data: new Float32Array([0.1, 2.5]) },
      });
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockResolvedValue([first, second]);
      transformersMocks.tokenizerFromPretrained.mockResolvedValue(tokenizer);
      transformersMocks.modelFromPretrained.mockResolvedValue(model);
      retriever = new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        { ...DEFAULT_RETRIEVAL_CONFIGURATION, strategy: "dense", topK: 1 },
        {
          enabled: true,
          strategy: "cross_encoder",
          runtime: "transformers",
          model: "cross-encoder/ms-marco-MiniLM-L6-v2",
          candidates: 10,
        },
      );

      await expect(retriever.retrieve("question")).resolves.toMatchObject([
        { chunk: second.chunk },
      ]);
      expect(store.denseSearch).toHaveBeenCalledWith([0.1, 0.2], 10);
    });
  });

  describe("retrieveWithComparison", () => {
    it("returns the top K before and after reranking with both ranks", async () => {
      const candidates = ["a", "b", "c"].map((id): SearchResult => ({
        ...searchResults()[0],
        chunk: { ...chunk(), chunkId: id, text: id },
      }));
      const generate = vi
        .fn()
        .mockResolvedValueOnce(logprobs(["Yes", -11], ["#", -12], ["%", -12]))
        .mockResolvedValueOnce(logprobs(["Yes", -9], ["#", -12], ["%", -12]))
        .mockResolvedValueOnce(logprobs(["Yes", -6], ["#", -12], ["%", -12]));
      embedder.embedQuery.mockResolvedValue([0.1, 0.2]);
      store.denseSearch.mockResolvedValue(candidates);

      const comparison = await new Retriever(
        store as unknown as QdrantStore,
        embedder as unknown as OllamaEmbedder,
        { ...DEFAULT_RETRIEVAL_CONFIGURATION, strategy: "dense", topK: 2 },
        {
          enabled: true,
          strategy: "cross_encoder",
          runtime: "ollama",
          model: "zerank-2",
          candidates: 10,
        },
        { generate, show: async () => ({}) } as unknown as Ollama,
      ).retrieveWithComparison("question");

      const ranks = (results: typeof comparison.reranked) =>
        results.map(({ chunk: { chunkId }, retrievalRank, rerankedRank }) => [
          chunkId,
          retrievalRank,
          rerankedRank,
        ]);

      expect(comparison.candidateCount).toBe(3);
      expect(ranks(comparison.reranked)).toEqual([
        ["c", 3, 1],
        ["b", 2, 2],
      ]);
      expect(ranks(comparison.withoutReranking)).toEqual([
        ["a", 1, 3],
        ["b", 2, 2],
      ]);
      expect(comparison.withoutReranking[0].rerankerScore).toBeCloseTo(
        1 / (1 + Math.exp(-1 / 5)),
      );
    });
  });
});
