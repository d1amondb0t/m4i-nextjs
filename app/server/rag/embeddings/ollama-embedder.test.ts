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
  await model.prepareQueries(["a", "b", "a", "c"]);
  expect(await model.embedQuery("c")).toEqual([3]);
  expect(await model.embedQuery("a")).toEqual([1]);
  expect(await model.embedQuery("b")).toEqual([2]);
  expect(embed.mock.calls).toEqual([
    [{ model: "bge", input: ["prefix:a", "prefix:b"] }],
    [{ model: "bge", input: ["prefix:c"] }],
  ]);
});

it("embeds a missing question as a single batch without losing prepared vectors", async () => {
  const embed = vi
    .fn()
    .mockResolvedValueOnce({ embeddings: [[1]] })
    .mockResolvedValueOnce({ embeddings: [[2]] });
  const model = new OllamaEmbedder("bge", 16, "prefix:", {
    embed,
  } as unknown as Ollama);

  await model.prepareQueries(["a"]);
  expect(await model.embedQuery("b")).toEqual([2]);
  expect(await model.embedQuery("a")).toEqual([1]);
  expect(embed.mock.calls).toEqual([
    [{ model: "bge", input: ["prefix:a"] }],
    [{ model: "bge", input: ["prefix:b"] }],
  ]);
});

it("replaces previously prepared questions when preparing a new set", async () => {
  const embed = vi
    .fn()
    .mockResolvedValueOnce({ embeddings: [[1]] })
    .mockResolvedValueOnce({ embeddings: [[2]] })
    .mockResolvedValueOnce({ embeddings: [[3]] });
  const model = new OllamaEmbedder("bge", 16, "", {
    embed,
  } as unknown as Ollama);

  await model.prepareQueries(["a"]);
  await model.prepareQueries(["b"]);
  expect(await model.embedQuery("b")).toEqual([2]);
  expect(await model.embedQuery("a")).toEqual([3]);
  expect(embed).toHaveBeenCalledTimes(3);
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
