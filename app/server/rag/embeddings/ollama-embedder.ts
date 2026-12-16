import type { EmbedResponse, Ollama } from "ollama";

import { createOllamaClient } from "../ollama/ollama-client-helper";

export class OllamaEmbedder {
  private readonly client: Ollama;
  private readonly preparedQueries = new Map<string, number[]>();

  constructor(
    private readonly model: string,
    private readonly batchSize: number = 16,
    private readonly queryPrefix: string = "",
    client: Ollama = createOllamaClient(),
  ) {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new RangeError(`batchSize parameter must be a positive integer.`);
    }

    this.client = client;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    const vectors: number[][] = [];

    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const response: EmbedResponse = await this.client.embed({
        model: this.model,
        input: batch,
      });

      if (response.embeddings.length !== batch.length) {
        throw new Error(
          `${this.model} returned ${response.embeddings.length} embeddings for ${batch.length} texts`,
        );
      }
      vectors.push(...response.embeddings.map((vector) => [...vector]));
    }

    return vectors;
  }

  async prepareQueries(questions: readonly string[]): Promise<void> {
    const texts = [...new Set(questions)];
    const vectors = await this.embed(
      texts.map((text) => this.queryPrefix + text),
    );

    this.preparedQueries.clear();
    texts.forEach((text, index) => {
      this.preparedQueries.set(text, vectors[index]);
    });
  }

  async embedQuery(text: string): Promise<number[]> {
    const prepared = this.preparedQueries.get(text);
    if (prepared) return prepared;

    const [vector] = await this.embed([this.queryPrefix + text]);
    if (!vector)
      throw new Error(`${this.model} returned no embeddings for the query`);

    return vector;
  }
}
