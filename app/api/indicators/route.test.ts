import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OllamaEmbedder } from "@/app/server/rag/embeddings/ollama-embedder";
import { OllamaHierarchyAnalyzer } from "@/app/server/rag/hierarchy/ollama-hierarchy-analyzer";
import { loadIndicatorOntology } from "@/app/server/rag/indicators/indicator-ontology-source";
import { OllamaIndicatorAnalyzer } from "@/app/server/rag/indicators/ollama-indicator-analyzer";
import { Retriever } from "@/app/server/rag/retrieval/retrieval";
import type { DocumentChunk } from "@/types/chunk-type";
import { POST } from "./route";

const qdrant = vi.hoisted(() => ({
  collectionExists: vi.fn(async () => ({ exists: false })),
  createCollection: vi
    .fn<(name: string) => Promise<boolean>>()
    .mockResolvedValue(true),
  upsert: vi.fn(),
  deleteCollection: vi
    .fn<(name: string) => Promise<boolean>>()
    .mockResolvedValue(true),
}));

vi.mock("@/app/server/rag/storage/qdrant-client-helper", () => ({
  createQdrantClient: () => qdrant,
}));

const dimension = loadIndicatorOntology().dimensions[0];
const category = dimension.categories[0];
const ontology = {
  dimensions: [
    {
      ...dimension,
      categories: [
        {
          ...category,
          questions: category.questions.slice(0, 1),
          outcomes: category.outcomes.slice(0, 2),
        },
      ],
    },
  ],
};
const quote = "The ministry adopted three policy recommendations.";

function submit(files: File[], input = JSON.stringify(ontology)) {
  const body = new FormData();
  for (const file of files) body.append("documents", file);
  body.set("ontology", input);
  return POST(
    new Request("http://localhost/api/indicators", { method: "POST", body }),
  );
}

const report = new File([quote], "report.txt");
let score: number;

beforeEach(() => {
  score = 0.7;
  vi.stubEnv("QDRANT_COLLECTION", "test");
  vi.spyOn(OllamaEmbedder.prototype, "embed").mockImplementation(
    async (texts) => texts.map(() => [1]),
  );
  vi.spyOn(Retriever.prototype, "rankCandidates").mockImplementation(
    async () => {
      const chunk: DocumentChunk =
        qdrant.upsert.mock.calls[0][1].points[0].payload;
      return [
        {
          chunk,
          score,
          rerankerScore: score,
          denseScore: null,
          sparseScore: null,
          rrfScore: null,
        },
      ];
    },
  );
  vi.spyOn(OllamaHierarchyAnalyzer.prototype, "match").mockImplementation(
    async (_category, _question, [result]) => [
      {
        explicitness: "implicit",
        reason: "The recommendations were adopted.",
        evidence: [{ chunkId: result.chunk.chunkId, quote }],
      },
    ],
  );
  vi.spyOn(OllamaIndicatorAnalyzer.prototype, "discover").mockImplementation(
    async (_category, _matches, [result]) => [
      {
        horizon: "medium_term",
        name: "Recommendations adopted",
        value: "3",
        chunkId: result.chunk.chunkId,
        quote,
      },
    ],
  );
  vi.spyOn(OllamaIndicatorAnalyzer.prototype, "answer").mockImplementation(
    async (_category, _outcome, indicators) =>
      indicators.map((indicator) => ({
        indicatorId: indicator.id,
        basis: "unknown" as const,
        answer: "Unknown",
        confidence: "low" as const,
        rationale: "Not stated.",
        chunkId: "",
        quote: "",
      })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("POST /api/indicators", () => {
  it("uses the server ontology when only files are provided", async () => {
    vi.mocked(Retriever.prototype.rankCandidates).mockResolvedValue([]);
    const body = new FormData();
    body.append("documents", report);
    body.append("documents", new File(["More information."], "notes.md"));
    const response = await POST(
      new Request("http://localhost/api/indicators", { method: "POST", body }),
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.skippedCategories).toHaveLength(
      loadIndicatorOntology().dimensions.flatMap((d) => d.categories).length,
    );
    expect(result.dimensions).toEqual([]);
    expect(result.chunks).toEqual({});
    expect(OllamaEmbedder.prototype.embed).toHaveBeenCalledWith([
      quote,
      "More information.",
    ]);
  });

  it("rejects invalid input before indexing", async () => {
    for (const files of [
      [],
      [new File([], "blank.md")],
      [new File(["x"], "a.csv")],
      Array(11).fill(report),
    ]) {
      expect((await submit(files)).status).toBe(400);
    }
    expect((await submit([report], "{}")).status).toBe(400);
    expect(qdrant.createCollection).not.toHaveBeenCalled();
  });

  it("accepts implicit matches at the threshold and falls back only for missing horizons", async () => {
    const response = await submit([report]);
    expect(response.status).toBe(200);
    const body = await response.json();
    const result = body.dimensions[0].categories[0];
    expect(result.threshold).toMatchObject({
      bestRerankerScore: 0.7,
      qualifyingMatches: 1,
      passed: true,
    });
    const citation = result.matches[0].evidence[0];
    expect(citation).toMatchObject({
      documentId: expect.any(String),
      source: "report.txt",
      page: 1,
      quote,
      rerankerScore: 0.7,
    });
    const [short, medium] = result.outcomes;
    expect(short.usedPredefined).toBe(true);
    expect(short.indicators[0]).toMatchObject({
      source: "predefined",
      basis: "unknown",
      evidence: [],
    });
    expect(medium).toMatchObject({
      usedPredefined: false,
      indicators: [{ source: "document", value: "3", evidence: [citation] }],
    });
    expect(medium.retrievedEvidence).toEqual([
      expect.objectContaining({ chunkId: citation.chunkId, position: 1 }),
    ]);
    expect(result.discoveryContext).toEqual(medium.retrievedEvidence);
    expect(OllamaIndicatorAnalyzer.prototype.answer).toHaveBeenCalledTimes(1);
    expect(body.skippedCategories).toEqual([]);
    expect(qdrant.deleteCollection).toHaveBeenCalledWith(
      qdrant.createCollection.mock.calls[0][0],
    );
  });

  it("keeps uncited passages for unknown answers and scores each question separately", async () => {
    const notes = "The committee held a meeting in March.";
    vi.mocked(Retriever.prototype.rankCandidates).mockImplementation(
      async (question) => {
        const points = qdrant.upsert.mock.calls[0][1].points;
        const hierarchy = question === category.questions[0];
        const scores = hierarchy ? [0.95] : [0.82, 0.75];
        return scores.map((score, index) => ({
          chunk: points[index].payload,
          score,
          rerankerScore: score,
          denseScore: null,
          sparseScore: null,
          rrfScore: null,
        }));
      },
    );

    const response = await submit([report, new File([notes], "notes.txt")]);
    expect(response.status).toBe(200);
    const { dimensions, chunks } = await response.json();
    const categoryResult = dimensions[0].categories[0];
    const [short, medium] = categoryResult.outcomes;
    const [first, second] = short.retrievedEvidence;
    expect(Object.keys(chunks)).toHaveLength(2);
    expect(chunks[first.chunkId]).toMatchObject({
      documentId: expect.any(String),
      source: "report.txt",
      page: 1,
      text: quote,
    });
    expect(chunks[second.chunkId]).toMatchObject({
      source: "notes.txt",
      text: notes,
    });
    expect(categoryResult.retrievals[0].results).toMatchObject([
      { chunkId: first.chunkId, scores: { rerankerScore: 0.95 } },
    ]);
    expect(short.indicators[0]).toMatchObject({
      basis: "unknown",
      evidence: [],
      retrievedEvidence: [
        {
          chunkId: first.chunkId,
          position: 1,
          scores: { rerankerScore: 0.82 },
        },
        {
          chunkId: second.chunkId,
          position: 2,
          scores: { rerankerScore: 0.75 },
        },
      ],
    });
    expect(short.retrievedEvidence).toEqual(
      short.indicators[0].retrievedEvidence,
    );
    expect(medium.retrievedEvidence).toHaveLength(1);
    expect(medium.indicators[0].evidence[0].chunkId).toBe(first.chunkId);
    expect(categoryResult.discoveryContext).toHaveLength(2);
  });

  it("checks the gate after matching and skips indicator work below it", async () => {
    score = 0.699;
    const response = await submit([report]);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      dimensions: [],
      skippedCategories: [
        {
          categoryId: category.id,
          bestRerankerScore: score,
          retrievals: [
            { question: category.questions[0], results: [{ score }] },
          ],
        },
      ],
    });
    const [passage] = body.skippedCategories[0].retrievals[0].results;
    expect(body.chunks[passage.chunkId].text).toBe(quote);
    expect(OllamaHierarchyAnalyzer.prototype.match).toHaveBeenCalledOnce();
    expect(Retriever.prototype.rankCandidates).toHaveBeenCalledOnce();
    expect(OllamaIndicatorAnalyzer.prototype.discover).not.toHaveBeenCalled();
    expect(OllamaIndicatorAnalyzer.prototype.answer).not.toHaveBeenCalled();
  });

  it("isolates simultaneous requests and removes both collections even if one fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(OllamaIndicatorAnalyzer.prototype.discover).mockRejectedValueOnce(
      new Error("model failed"),
    );
    const responses = await Promise.all([submit([report]), submit([report])]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 500,
    ]);
    const names = qdrant.createCollection.mock.calls.map(([name]) => name);
    expect(new Set(names).size).toBe(2);
    for (const name of names) {
      expect(name).toMatch(/^test_.+/);
      expect(qdrant.deleteCollection).toHaveBeenCalledWith(name);
    }
  });
});
