import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { it } from "vitest";

import { HierarchyPipeline } from "@/app/server/rag/hierarchy/hierarchy-pipeline";
import { parseIndicatorOntology } from "@/app/server/rag/indicators/indicator-helper";
import { createIndicatorPipeline } from "@/app/server/rag/indicators/indicator-pipeline";
import { createQdrantClient } from "@/app/server/rag/storage/qdrant-client-helper";
import {
  DEFAULT_INDICATOR_CONFIGURATION,
  type FallbackMode,
} from "@/types/indicator-types";
import type { PipelineStage } from "@/types/progress-types";
import {
  documentFile,
  experimentConfiguration,
  RESULTS_DIR,
  ROOT_DIR,
  secondsSince,
  selectedCases,
} from "./harness-helper";

const LABEL = process.env.SPEED_LABEL ?? "speed";
const ONTOLOGY = process.env.SPEED_ONTOLOGY ?? "ontology-political-test.json";
const FALLBACK = (process.env.SPEED_FALLBACK ??
  DEFAULT_INDICATOR_CONFIGURATION.fallback) as FallbackMode;
const OLLAMA_PORT = 11434;

function otherOllamaClients(): number {
  const others = execFileSync("netstat", ["-ano"], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, , remote, state, pid]) =>
        remote?.endsWith(`:${OLLAMA_PORT}`) &&
        state === "ESTABLISHED" &&
        Number(pid) !== process.pid,
    );
  return others.length;
}

async function waitForFreeGpu(): Promise<void> {
  for (let quiet = 0; quiet < 4;) {
    quiet = otherOllamaClients() === 0 ? quiet + 1 : 0;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
}

it.runIf(process.env.SPEED_LABEL && process.platform === "win32")(
  "times the production indicator run stage by stage",
  async () => {
    const ontology = parseIndicatorOntology(
      JSON.parse(await readFile(path.join(ROOT_DIR, ONTOLOGY), "utf8")),
    );
    const base = experimentConfiguration();
    const folder = path.join(RESULTS_DIR, LABEL);
    await mkdir(folder, { recursive: true });

    for (const file of selectedCases()) {
      await waitForFreeGpu();
      const configuration = {
        ...base,
        collection: `speed_${LABEL}_${crypto.randomUUID()}`,
      };
      const stages: Partial<Record<PipelineStage, number>> = {};
      let stage: PipelineStage = "indexing";
      let stageStart = performance.now();
      const onProgress = (next: PipelineStage) => {
        if (next === stage) return;
        stages[stage] = secondsSince(stageStart);
        console.log(stage, stages[stage]);
        stage = next;
        stageStart = performance.now();
      };
      let contended = 0;
      const watcher = setInterval(() => {
        if (otherOllamaClients() > 0) contended += 1;
      }, 5_000);

      try {
        const start = performance.now();
        const hierarchy = await new HierarchyPipeline(configuration).run(
          [await documentFile(file)],
          ontology,
          onProgress,
        );
        const result = await createIndicatorPipeline(configuration, {
          ...DEFAULT_INDICATOR_CONFIGURATION,
          fallback: FALLBACK,
        }).run(ontology, hierarchy, onProgress);
        stages[stage] = secondsSince(stageStart);
        const seconds = secondsSince(start);
        const matches = hierarchy.framework.dimensions.flatMap((dimension) =>
          dimension.categories.flatMap((category) =>
            category.matches.map((match) => ({
              categoryId: category.id,
              ...match,
            })),
          ),
        );
        const rejected = hierarchy.diagnostics.flatMap(
          (entry) => entry.rejected,
        );
        await writeFile(
          path.join(folder, `${file}.json`),
          JSON.stringify(
            {
              variant: LABEL,
              ontology: ONTOLOGY,
              fallback: FALLBACK,
              reranker: base.reranking.model,
              file,
              seconds,
              stages,
              contended,
              chunks: hierarchy.chunks.length,
              matches,
              rejected: rejected.length,
              ...result,
            },
            null,
            2,
          ),
        );
        console.log(
          `${LABEL} ${file}: ${seconds}s ${JSON.stringify(stages)} chunks=${hierarchy.chunks.length} matches=${matches.length} rejected=${rejected.length} gated=${result.categories.length} contended=${contended}`,
        );
      } finally {
        clearInterval(watcher);
        await createQdrantClient(configuration.storage).deleteCollection(
          configuration.collection,
        );
      }
    }
  },
);
