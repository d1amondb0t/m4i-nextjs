import {
  categoryContext,
  outcomeContext,
} from "@/app/server/rag/indicators/indicator-helper";
import { buildHierarchyContext } from "@/app/server/rag/hierarchy/hierarchy-helper";
import {
  discoveryMessage,
  answerMessage,
} from "@/app/server/rag/indicators/ollama-indicator-analyzer-helper";
import { isDeepStrictEqual } from "node:util";
import { Retriever } from "@/app/server/rag/retrieval/retrieval";
import {
  IndicatorPipeline,
  createIndicatorPipeline,
} from "@/app/server/rag/indicators/indicator-pipeline";
import { hierarchyConfigurationFor } from "@/app/server/rag/hierarchy/hierarchy-helper";
import { DEFAULT_INDICATOR_CONFIGURATION } from "@/types/indicator-types";
import { it } from "vitest";
import { readFileSync } from "node:fs";
import { createOllamaClient } from "@/app/server/rag/ollama/ollama-client-helper";
import { parseIndicatorOntology } from "@/app/server/rag/indicators/indicator-helper";
import { ollamaRerankerScores } from "@/app/server/rag/retrieval/reranker-helper";
import { DEFAULT_RAG_PIPELINE_CONFIGURATION as cfg } from "@/app/server/rag/pipeline/rag-pipeline-helper";
import { OllamaEmbedder } from "@/app/server/rag/embeddings/ollama-embedder";
import { QdrantStore } from "@/app/server/rag/storage/vector-storage";
import type { SearchResult } from "@/app/server/rag/storage/storage-types";
import type { DocumentChunk } from "@/types/chunk-type";

it.runIf(process.env.FULL_EMBED)(
  "checks all production indicator vectors",
  async () => {
    const questions = parseIndicatorOntology(
      JSON.parse(readFileSync("ontology-v2.json", "utf8")),
    ).dimensions.flatMap((d) =>
      d.categories.flatMap((c) =>
        c.outcomes.flatMap((o) => o.indicators.map((i) => i.question)),
      ),
    );
    const embedder = new OllamaEmbedder(
      cfg.embeddingModel,
      16,
      cfg.queryPrefix,
    );
    await embedder.embedQuery("warmup");
    let t = performance.now();
    const base: number[][] = [];
    for (const q of questions) base.push(await embedder.embedQuery(q));
    console.log("single", questions.length, Math.round(performance.now() - t));
    t = performance.now();
    const prepared = await embedder.prepareQueries(questions);
    let same = 0;
    for (const [i, q] of questions.entries()) {
      const v = await prepared.embedQuery(q);
      if (v.length === base[i].length && v.every((x, j) => x === base[i][j]))
        same++;
    }
    console.log("prepared", same, Math.round(performance.now() - t));
    if (same !== questions.length) throw Error("Vectors differ");
  },
);

it.runIf(process.env.RANK_INPUT)(
  "replays identical indicator candidates",
  async () => {
    const chunks: DocumentChunk[] = JSON.parse(
      readFileSync(process.env.RANK_INPUT!, "utf8"),
    );
    const categories = parseIndicatorOntology(
      JSON.parse(readFileSync("ontology-political-test.json", "utf8")),
    ).dimensions[0].categories;
    const client = createOllamaClient();
    const questions = categories.flatMap((c) =>
      c.outcomes.flatMap((o) => o.indicators.map((i) => i.question)),
    );
    const store = new QdrantStore(
      { host: "127.0.0.1", port: 6333 },
      "political_indicators_exp",
    );
    let base: number[][] = [];
    let candidates: string[][] = [];
    for (const size of [1, 4, 8, 16, 27, 1]) {
      const embedder = new OllamaEmbedder(
        cfg.embeddingModel,
        size,
        cfg.queryPrefix,
        client,
      );
      await embedder.embedQuery("warmup");
      const t = performance.now();
      const vectors = await embedder.embed(
        questions.map((q) => cfg.queryPrefix + q),
      );
      const ms = Math.round(performance.now() - t);
      const results = [];
      for (const [i, v] of vectors.entries()) {
        const rows = await store.hybridSearch(v, questions[i], 50, {
          dense: 100,
          sparse: 100,
        });
        results.push(rows.map((r) => r.chunk.chunkId));
      }
      if (!base.length) {
        base = vectors;
        candidates = results;
      }
      console.log(
        "batch",
        size,
        ms,
        "identical vectors",
        vectors.filter((v, i) => v.every((x, j) => x === base[i][j])).length,
        "same top50",
        results.filter((v, i) => v.join() === candidates[i].join()).length,
      );
    }
    const generate = client.generate.bind(client);
    let depth = 20,
      bytes = 0,
      gpu = 0;
    client.generate = (async (req: Parameters<typeof generate>[0]) => {
      const res = await generate({
        ...req,
        stream: false,
        top_logprobs: depth,
      });
      bytes += Buffer.byteLength(JSON.stringify(res));
      gpu += res.prompt_eval_duration / 1e6 + res.eval_duration / 1e6;
      return res;
    }) as typeof client.generate;
    const model = "zerank-2-score";
    await ollamaRerankerScores(client, model, "warmup", ["text"]);
    const scores: number[][] = [];
    for (const [parallel, n] of [
      [4, 20],
      [4, 4],
      [1, 4],
      [2, 4],
      [4, 20],
    ]) {
      depth = n;
      bytes = gpu = 0;
      const t = performance.now();
      for (const i of [0, 9, 18]) {
        const texts = candidates[i]
          .slice(0, 16)
          .map((id) => chunks.find((c) => c.chunkId === id)!.text);
        const out: number[] = [];
        for (let j = 0; j < texts.length; j += parallel)
          out.push(
            ...(await ollamaRerankerScores(
              client,
              model,
              questions[i],
              texts.slice(j, j + parallel),
            )),
          );
        scores[i] ??= out;
        const order = (a: number[]) => a.map((_, k) => k);
        const rank = (v: number[]) =>
          order(v)
            .sort((a, b) => v[b] - v[a])
            .slice(0, 4)
            .join();
        console.log(
          i,
          out.filter((x, k) => x === scores[i][k]).length,
          rank(out) === rank(scores[i]),
          Math.max(...out.map((x, k) => Math.abs(x - scores[i][k]))),
        );
      }
      console.log(
        "rank",
        parallel,
        n,
        Math.round(performance.now() - t),
        Math.round(gpu),
        bytes,
      );
    }
  },
);

it.runIf(process.env.COMPARE_INPUT)(
  "compares serial and prepared indicator retrieval",
  async () => {
    const chunks: DocumentChunk[] = JSON.parse(
      readFileSync(process.env.COMPARE_INPUT!, "utf8"),
    );
    const category = parseIndicatorOntology(
      JSON.parse(readFileSync("ontology-political-test.json", "utf8")),
    ).dimensions[0].categories[2];
    const gated = [
      { category, dimensionId: "political", matches: [], bestRerankerScore: 1 },
    ];
    const scope = {
      documentIds: [
        ...new Set(
          chunks
            .filter(
              (c) =>
                c.source ===
                (process.env.COMPARE_SOURCE ??
                  "participatory-budgeting-evaluation.txt"),
            )
            .map((c) => c.documentId),
        ),
      ],
    };
    if (scope.documentIds.length !== 1)
      throw Error("Expected one evaluation document");
    const config = {
      ...cfg,
      storage: { host: "127.0.0.1", port: 6333 },
      collection: "political_indicators_exp",
      reranking: {
        ...cfg.reranking,
        enabled: true,
        runtime: "ollama" as const,
        model: process.env.COMPARE_MODEL ?? "zerank-2-score",
        candidates: 50,
      },
    };
    const client = createOllamaClient();
    const serial = new IndicatorPipeline(
      new Retriever(
        new QdrantStore(config.storage, config.collection),
        new OllamaEmbedder(cfg.embeddingModel, 16, cfg.queryPrefix, client),
        { ...cfg.retrieval, topK: 4 },
        config.reranking,
        client,
      ),
      { discover: async () => [], answer: async () => [] },
      DEFAULT_INDICATOR_CONFIGURATION,
      hierarchyConfigurationFor(config.reranking),
    );
    const prepared = createIndicatorPipeline(config);
    await serial.retrieveIndicators(gated, scope);
    let baseline;
    let optimized: Map<string, SearchResult[]> | undefined;
    let messages: string[] | undefined;
    const context = (rows: SearchResult[]) =>
      buildHierarchyContext(
        rows,
        DEFAULT_INDICATOR_CONFIGURATION.maxContextWords,
      );

    for (const pipeline of process.env.INDICATOR_RERANK_CACHE === "true"
      ? [
          serial,
          prepared,
          createIndicatorPipeline(config),
          createIndicatorPipeline(config),
          serial,
        ]
      : [serial, prepared, prepared, serial]) {
      const start = performance.now();
      const result = await pipeline.retrieveIndicators(gated, scope);
      const ms = Math.round(performance.now() - start);
      const rows = [...result.values()].flat();
      if (!rows.length) throw Error("Empty retrieval");
      baseline ??= result;
      if (pipeline !== serial) optimized = result;
      const prompts = [
        discoveryMessage(
          category,
          [],
          context(categoryContext(category, [], result)),
        ),
        ...category.outcomes.map((o) =>
          answerMessage(
            category,
            o,
            o.indicators,
            [],
            context(outcomeContext(o, [], result)),
          ),
        ),
      ];
      const expectedMessages = (messages ??= prompts);
      console.log(
        "matching prompts",
        prompts.filter((p, i) => p === expectedMessages[i]).length,
      );

      console.log(
        pipeline === serial
          ? "serial"
          : pipeline === prepared
            ? "prepared"
            : "repeat",
        ms,
        rows.length,
        isDeepStrictEqual(result, baseline),
        isDeepStrictEqual(
          rows.map((r) => r.chunk.chunkId),
          [...baseline.values()].flat().map((r) => r.chunk.chunkId),
        ),
      );
    }
    if (process.env.COMPARE_ANALYSIS && baseline && optimized) {
      const analyze = async (retrievals: Map<string, SearchResult[]>) => {
        const start = performance.now();
        const result = await prepared.analyze(gated, retrievals, {
          retrievals: [],
        });
        console.log(
          "analysis ms",
          Math.round(performance.now() - start),
          "horizons",
          result[0].horizons.map((h) => [
            h.documentIndicators.length,
            h.answers.length,
          ]),
        );
        return result;
      };
      const before = await analyze(baseline);
      const after = await analyze(optimized);
      if (!isDeepStrictEqual(before, after))
        throw Error("Category results differ");
    }
  },
);
