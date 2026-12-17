import { randomUUID } from "node:crypto";

import { HierarchyPipeline } from "../hierarchy/hierarchy-pipeline";
import { ragPipelineConfigurationFromEnvironment } from "../pipeline/rag-pipeline-helper";
import { createQdrantClient } from "../storage/qdrant-client-helper";
import { loadIndicatorOntology } from "./indicator-ontology-source";
import { createIndicatorPipeline } from "./indicator-pipeline";
import { indicatorResponse } from "./indicator-response";

export async function analyzeDocuments(
  documents: readonly File[],
  ontology = loadIndicatorOntology(),
) {
  const settings = ragPipelineConfigurationFromEnvironment();
  const collection = `${settings.collection}_${randomUUID()}`;
  const configuration = { ...settings, collection };
  const client = createQdrantClient(settings.storage);

  try {
    const hierarchy = await new HierarchyPipeline(configuration).run(
      documents,
      ontology,
    );
    const result = await createIndicatorPipeline(configuration).run(
      ontology,
      hierarchy,
    );
    return indicatorResponse(ontology, hierarchy.chunks, result);
  } finally {
    try {
      await client.deleteCollection(collection);
    } catch (error) {
      // Parsing or embedding may have failed before Qdrant created the collection.
      if (!(
        error instanceof Error &&
        "status" in error &&
        error.status === 404
      )) {
        console.error(
          "Could not remove temporary collection",
          collection,
          error,
        );
      }
    }
  }
}
