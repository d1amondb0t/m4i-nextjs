import type { GenerateResponse, Ollama } from "ollama";

import type {
  CrossEncoder,
  OllamaLogprobs,
  OllamaTokenLogprob,
  RerankedResult,
  RerankingComparison,
  RerankingConfiguration,
} from "@/types/retrieval-types";
import type { SearchResult } from "../storage/storage-types";

const ZERANK_TRUE_TOKEN = "Yes";
const ZERANK_FALSE_TOKEN = "No";
const ZERANK_SCORE_SCALE = 5;
const ZERANK_SCORE_HEAD_KEY = "zerank.score_head";
// A 200-word chunk with its question measured at most about 1,270 tokens, and
// calibration chunks are capped at MAX_CHUNK_WORDS. Ollama's default context is
// far larger and pushes part of the model off the GPU, slowing reranking.
const ZERANK_CONTEXT_TOKENS = 2048;
// Ollama queues requests beyond OLLAMA_NUM_PARALLEL, and a queued request can
// outlast the HTTP client's timeout.
const ZERANK_CONCURRENT_REQUESTS = 4;

async function load(
  rerankingConfig: RerankingConfiguration,
  localFilesOnly: boolean,
): Promise<CrossEncoder> {
  const { AutoModelForSequenceClassification, AutoTokenizer } =
    await import("@huggingface/transformers");

  const options = { local_files_only: localFilesOnly };
  const [model, tokenizer] = await Promise.all([
    AutoModelForSequenceClassification.from_pretrained(
      rerankingConfig.model,
      options,
    ),
    AutoTokenizer.from_pretrained(rerankingConfig.model, options),
  ]);

  return { model, tokenizer };
}

export async function loadCrossEncoder(
  rerankingConfig: RerankingConfiguration,
): Promise<CrossEncoder> {
  try {
    return await load(rerankingConfig, true);
  } catch {
    return load(rerankingConfig, false);
  }
}

function withoutChatMarkers(text: string): string {
  return text.replaceAll("<|", "< |");
}

export function zerankPrompt(question: string, passage: string): string {
  return (
    `<|im_start|>system\n${withoutChatMarkers(question)}<|im_end|>\n` +
    `<|im_start|>user\n${withoutChatMarkers(passage)}<|im_end|>\n` +
    "<|im_start|>assistant\n"
  );
}

function logprobOf(
  topLogprobs: readonly OllamaTokenLogprob[],
  token: string,
): number | undefined {
  return topLogprobs.find((item) => item.token === token)?.logprob;
}

function scoreHeadBaseline(topLogprobs: readonly OllamaTokenLogprob[]): number {
  const others = topLogprobs.filter(
    (item) =>
      item.token !== ZERANK_TRUE_TOKEN && item.token !== ZERANK_FALSE_TOKEN,
  );

  if (
    others.length < 2 ||
    Math.abs(others[0].logprob - others[1].logprob) > 1e-6
  ) {
    throw new Error(
      "The reranking model is not a zerank-2 score-head model; build one with scripts/build_zerank_ollama.py.",
    );
  }

  return others[0].logprob;
}

export function zerankLogit(
  topLogprobs: readonly OllamaTokenLogprob[],
): number {
  const baseline = scoreHeadBaseline(topLogprobs);
  const yes = logprobOf(topLogprobs, ZERANK_TRUE_TOKEN);
  const no = logprobOf(topLogprobs, ZERANK_FALSE_TOKEN);

  if (yes !== undefined) return yes - baseline;
  if (no !== undefined) return baseline - no;
  return 0;
}

async function ollamaRerankerScore(
  client: Ollama,
  model: string,
  question: string,
  passage: string,
): Promise<number> {
  const request = {
    model,
    prompt: zerankPrompt(question, passage),
    raw: true,
    stream: false as const,
    logprobs: true,
    top_logprobs: 20,
    options: {
      num_ctx: ZERANK_CONTEXT_TOKENS,
      num_predict: 1,
      temperature: 0,
      repeat_penalty: 1,
    },
  };
  const response = (await client.generate(request)) as GenerateResponse &
    OllamaLogprobs;

  const topLogprobs = response.logprobs?.[0]?.top_logprobs;

  if (!topLogprobs) {
    throw new Error(`${model} returned no token log-probabilities.`);
  }

  return zerankProbability(zerankLogit(topLogprobs));
}

export async function ollamaRerankerScores(
  client: Ollama,
  model: string,
  question: string,
  passages: readonly string[],
  head?: readonly number[] | null,
): Promise<number[]> {
  if (head)
    return embeddedRerankerScores(client, model, head, question, passages);
  const scores: number[] = [];

  for (
    let start = 0;
    start < passages.length;
    start += ZERANK_CONCURRENT_REQUESTS
  ) {
    const batch = passages.slice(start, start + ZERANK_CONCURRENT_REQUESTS);
    scores.push(
      ...(await Promise.all(
        batch.map((passage) =>
          ollamaRerankerScore(client, model, question, passage),
        ),
      )),
    );
  }

  return scores;
}

function zerankProbability(logit: number): number {
  return 1 / (1 + Math.exp(-logit / ZERANK_SCORE_SCALE));
}

// An embedding build of zerank-2 carries its "Yes" output row in its metadata;
// see scripts/build_zerank_ollama.py.
export async function zerankScoreHead(
  client: Ollama,
  model: string,
): Promise<number[] | null> {
  const request = { model, verbose: true };
  const { model_info: info } = await client.show(request);
  const metadata = info as unknown as Record<string, unknown> | undefined;
  const head = metadata?.[ZERANK_SCORE_HEAD_KEY];
  if (head == null) return null;
  if (!Array.isArray(head) || !head.length || !head.every(Number.isFinite))
    throw new Error(`${model} returned an invalid ZeRank score head.`);
  return head;
}

function dotProduct(left: readonly number[], right: readonly number[]): number {
  return left.reduce((sum, value, index) => sum + value * right[index], 0);
}

export async function embeddedRerankerScores(
  client: Ollama,
  model: string,
  scoreHead: readonly number[],
  question: string,
  passages: readonly string[],
): Promise<number[]> {
  const { embeddings } = await client.embed({
    model,
    input: passages.map((passage) => zerankPrompt(question, passage)),
    truncate: false,
    options: { num_ctx: ZERANK_CONTEXT_TOKENS },
  });
  if (
    embeddings.length !== passages.length ||
    embeddings.some(
      (vector) =>
        vector.length !== scoreHead.length || !vector.every(Number.isFinite),
    )
  )
    throw new Error(`${model} returned an invalid ZeRank embedding batch.`);
  return embeddings.map((embedding) =>
    zerankProbability(dotProduct(embedding, scoreHead)),
  );
}

export function sortByRerankerScore(
  results: readonly SearchResult[],
  scores: readonly number[],
): SearchResult[] {
  return results
    .map((result, index) => ({
      ...result,
      rerankerScore: scores[index],
      score: scores[index],
    }))
    .sort((left, right) => right.score - left.score);
}

function ranksByChunkId(results: readonly SearchResult[]): Map<string, number> {
  return new Map(
    results.map((result, index) => [result.chunk.chunkId, index + 1]),
  );
}

export function rerankingComparison(
  candidates: readonly SearchResult[],
  reranked: readonly SearchResult[],
  topK: number,
): RerankingComparison {
  const retrievalRanks = ranksByChunkId(candidates);
  const rerankedRanks = ranksByChunkId(reranked);
  const rerankedById = new Map(
    reranked.map((result) => [result.chunk.chunkId, result]),
  );
  const withRanks = (result: SearchResult): RerankedResult => ({
    ...result,
    retrievalRank: retrievalRanks.get(result.chunk.chunkId)!,
    rerankedRank: rerankedRanks.get(result.chunk.chunkId)!,
  });

  return {
    candidateCount: candidates.length,
    reranked: reranked.slice(0, topK).map(withRanks),
    withoutReranking: candidates
      .slice(0, topK)
      .map((result) =>
        withRanks(rerankedById.get(result.chunk.chunkId) ?? result),
      ),
    outsideTopK: reranked.slice(topK).map(withRanks),
  };
}
