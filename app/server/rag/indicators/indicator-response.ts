import type {
  HierarchyEvidence,
  HierarchyPipelineResult,
} from "@/types/hierarchy-types";
import {
  DEFAULT_INDICATOR_CONFIGURATION,
  type HorizonResult,
  type IndicatorOntology,
  type IndicatorPipelineResult,
} from "@/types/indicator-types";
import { retrievalScores } from "../storage/storage-helper";
import type { SearchResult } from "../storage/storage-types";

export function indicatorResponse(
  ontology: IndicatorOntology,
  hierarchy: HierarchyPipelineResult,
  result: IndicatorPipelineResult,
) {
  const chunksById = new Map(
    hierarchy.chunks.map((chunk) => [chunk.chunkId, chunk]),
  );
  const referenced = new Set<string>();

  function passage(result: SearchResult, index: number) {
    const { chunkId } = result.chunk;
    referenced.add(chunkId);
    return {
      chunkId,
      position: index + 1,
      score: result.score,
      scores: retrievalScores(result),
    };
  }

  const retrievals = new Map(
    hierarchy.retrievals.map(({ categoryId, questions }) => [
      categoryId,
      questions.map(({ question, cutoff, results }) => ({
        question,
        cutoff,
        results: results.map(passage),
      })),
    ]),
  );
  const categories = new Map(
    result.categories.map((category) => [category.categoryId, category]),
  );

  function citation({
    chunkId,
    source,
    page,
    quote,
    scores,
  }: HierarchyEvidence) {
    referenced.add(chunkId);
    return {
      documentId: chunksById.get(chunkId)?.documentId,
      source,
      page,
      chunkId,
      quote,
      rerankerScore: scores.rerankerScore,
    };
  }

  function outcomeResponse({
    outcome,
    usedPredefined,
    documentIndicators,
    answers,
    context,
  }: HorizonResult) {
    return {
      id: outcome.id,
      horizon: outcome.horizon,
      statement: outcome.statement,
      usedPredefined,
      retrievedEvidence: context.map(passage),
      indicators: [
        ...documentIndicators.map(({ name, value, evidence }) => ({
          id: null,
          source: "document",
          name,
          value,
          basis: "reported",
          evidence: [citation(evidence)],
        })),
        ...answers.map(
          ({
            indicator,
            answer,
            basis,
            confidence,
            rationale,
            groundingFailed,
            evidence,
          }) => ({
            ...indicator,
            source: "predefined",
            value: answer,
            basis,
            confidence,
            rationale,
            groundingFailed,
            retrievedEvidence: (
              result.indicatorRetrievals.get(indicator.id) ?? []
            ).map(passage),
            evidence: evidence ? [citation(evidence)] : [],
          }),
        ),
      ],
    };
  }

  const dimensions = ontology.dimensions
    .map((dimension) => ({
      id: dimension.id,
      name: dimension.name,
      categories: dimension.categories.flatMap(({ id, name, definition }) => {
        const category = categories.get(id);
        if (!category) return [];
        return [
          {
            id,
            name,
            definition,
            retrievals: retrievals.get(id) ?? [],
            discoveryContext: category.discoveryContext.map(passage),
            threshold: {
              ...DEFAULT_INDICATOR_CONFIGURATION.gate,
              bestRerankerScore: category.bestRerankerScore,
              qualifyingMatches: category.triggeringMatches.length,
              passed: true,
            },
            matches: category.triggeringMatches.map(
              ({ evidence, ...match }) => ({
                ...match,
                evidence: evidence.map(citation),
              }),
            ),
            ungroundedDocumentIndicators: category.ungroundedDocumentIndicators,
            outcomes: category.horizons.map(outcomeResponse),
          },
        ];
      }),
    }))
    .filter((dimension) => dimension.categories.length > 0);

  // Scores belong to each question. Store the shared passage text only once.
  const chunks = Object.fromEntries(
    Array.from(referenced, (chunkId) => {
      const chunk = chunksById.get(chunkId);
      if (!chunk) throw new Error(`Missing source chunk ${chunkId}`);
      const { documentId, source, page, number, text } = chunk;
      return [chunkId, { documentId, source, page, chunkNumber: number, text }];
    }),
  );

  return {
    dimensions,
    skippedCategories: result.skippedCategories.map((category) => ({
      ...category,
      retrievals: retrievals.get(category.categoryId) ?? [],
    })),
    chunks,
  };
}
