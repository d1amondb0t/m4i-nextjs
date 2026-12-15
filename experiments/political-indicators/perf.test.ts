import { it } from "vitest";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createOllamaClient } from "@/app/server/rag/ollama/ollama-client-helper";
import { OllamaIndicatorAnalyzer } from "@/app/server/rag/indicators/ollama-indicator-analyzer";
import { INDICATOR_PROMPT_PATHS } from "@/app/server/rag/indicators/indicator-pipeline";
import { parseIndicatorOntology } from "@/app/server/rag/indicators/indicator-helper";
import { DEFAULT_GENERATION_CONFIGURATION } from "@/types/generation-type";
import type { SearchResult } from "@/app/server/rag/storage/storage-types";
import type { DocumentChunk } from "@/types/chunk-type";

it.runIf(process.env.PERF_INPUT)("compares inference settings", async () => {
  const chunks: DocumentChunk[] = JSON.parse(
    readFileSync(process.env.PERF_INPUT!, "utf8"),
  );
  const categories = parseIndicatorOntology(
    JSON.parse(readFileSync("ontology-political-test.json", "utf8")),
  ).dimensions[0].categories;
  const client = createOllamaClient();
  const chat = client.chat.bind(client);
  let variant = "default";
  client.chat = (async (req: Parameters<typeof chat>[0]) => {
    const start = performance.now();
    const res = await chat({
      ...req,
      stream: false,
      options: {
        ...req.options,
        ...(variant === "batch256" ? { num_batch: 256 } : {}),
      },
    });
    console.log(
      variant,
      JSON.stringify(
        [
          performance.now() - start,
          res.prompt_eval_duration / 1e6,
          res.eval_duration / 1e6,
          res.prompt_eval_count,
          res.eval_count,
        ].map(Math.round),
      ),
    );
    return res;
  }) as typeof client.chat;
  const analyzer = new OllamaIndicatorAnalyzer(
    DEFAULT_GENERATION_CONFIGURATION.model,
    INDICATOR_PROMPT_PATHS,
    3000,
    16384,
    client,
  );
  const baseline: unknown[] = [];
  for (variant of ["default", "batch256", "short", "default"]) {
    let index = 0;
    for (const [i, file] of [
      "procurement-transparency-brief.txt",
      "participatory-budgeting-evaluation.txt",
    ].entries()) {
      const category = categories[i * 2],
        outcome = category.outcomes[0];
      const source = chunks
        .filter((c) => c.source === file)
        .sort((a, b) => a.number - b.number);
      if (!source.length) throw Error("missing source");
      const results = source.map(
        (c, j) =>
          ({
            chunk: {
              ...c,
              chunkId: variant === "short" ? String(j + 1) : c.chunkId,
            },
          }) as SearchResult,
      );
      for (const action of ["discover", "answer"]) {
        const out =
          action === "discover"
            ? await analyzer.discover(category, [], results)
            : await analyzer.answer(
                category,
                outcome,
                outcome.indicators,
                [],
                results,
              );
        if (variant === "short")
          for (const row of out)
            row.chunkId =
              source[Number(row.chunkId) - 1]?.chunkId ?? row.chunkId;
        baseline[index] ??= out;
        console.log(
          action,
          file,
          out.length,
          isDeepStrictEqual(baseline[index++], out),
        );
      }
    }
  }
});
