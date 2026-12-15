import type { EmbedResponse, Ollama } from "ollama";

import { createOllamaClient } from "../ollama/ollama-client-helper";

export class OllamaEmbedder {
  private readonly client: Ollama;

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

  // Keep the vectors local to one retrieval pass, including its model and prefix.
  async prepareQueries(
    questions: readonly string[],
  ): Promise<Pick<OllamaEmbedder, "embedQuery">> {
    const texts = [...new Set(questions)];
    const vectors = await this.embed(
      texts.map((text) => this.queryPrefix + text),
    );
    const byQuestion = new Map(
      texts.map((text, index) => [text, vectors[index]]),
    );
    return {
      async embedQuery(text) {
        const vector = byQuestion.get(text);
        if (!vector)
          throw new Error("Question was not prepared for retrieval.");
        return vector;
      },
    };
  }

  async embedQuery(text: string): Promise<number[]> {
    const vectors = await this.embed([`${this.queryPrefix}${text}`]);
    const vector = vectors[0];

    if (!vector)
      throw new Error(`${this.model} returned no embeddings for the query`);

    return vector;
  }
}
