import type { Ollama } from "ollama";
import { expect, it, vi } from "vitest";
import { OllamaEmbedder } from "./ollama-embedder";

it("batches distinct prefixed queries without changing their mapping", async () => {
  const embed = vi
    .fn()
    .mockResolvedValueOnce({ embeddings: [[1], [2]] })
    .mockResolvedValueOnce({ embeddings: [[3]] });
  const model = new OllamaEmbedder("bge", 2, "prefix:", {
    embed,
  } as unknown as Ollama);
  const queries = await model.prepareQueries(["a", "b", "a", "c"]);
  expect(await queries.embedQuery("c")).toEqual([3]);
  expect(await queries.embedQuery("a")).toEqual([1]);
  expect(await queries.embedQuery("b")).toEqual([2]);
  await expect(queries.embedQuery("d")).rejects.toThrow("not prepared");
  expect(embed.mock.calls).toEqual([
    [{ model: "bge", input: ["prefix:a", "prefix:b"] }],
    [{ model: "bge", input: ["prefix:c"] }],
  ]);
});

it("rejects short embedding batches before a later vector can shift into the missing position", async () => {
  const embed = vi.fn().mockResolvedValue({ embeddings: [[1]] });
  const model = new OllamaEmbedder("bge", 2, "", {
    embed,
  } as unknown as Ollama);
  await expect(model.prepareQueries(["a", "b", "c"])).rejects.toThrow(
    "1 embeddings for 2 texts",
  );
  expect(embed).toHaveBeenCalledTimes(1);
});
