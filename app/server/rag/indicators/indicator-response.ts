import type { DocumentChunk } from "@/types/chunk-type";
import type { HierarchyEvidence } from "@/types/hierarchy-types";
import {
  DEFAULT_INDICATOR_CONFIGURATION,
  type HorizonResult,
  type IndicatorOntology,
  type IndicatorPipelineResult,
} from "@/types/indicator-types";

export function indicatorResponse(
  ontology: IndicatorOntology,
  chunks: readonly DocumentChunk[],
  result: IndicatorPipelineResult,
) {
  const documentIds = new Map(
    chunks.map((chunk) => [chunk.chunkId, chunk.documentId]),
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
    return {
      documentId: documentIds.get(chunkId),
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
  }: HorizonResult) {
    return {
      id: outcome.id,
      horizon: outcome.horizon,
      statement: outcome.statement,
      usedPredefined,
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

  return {
    dimensions,
    skippedCategories: result.skippedCategories,
  };
}
