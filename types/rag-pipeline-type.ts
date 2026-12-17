import type {
  SearchResult,
  StorageConfiguration,
} from "@/app/server/rag/storage/storage-types";
import type { ChunkConfiguration, DocumentChunk } from "./chunk-type";
import type {
  RerankingConfiguration,
  RetrievalConfiguration,
  RetrievalScope,
} from "./retrieval-types";

export type Chunker = {
  chunkDocuments(files: readonly File[]): Promise<DocumentChunk[]>;
};

export type Embedder = {
  embed(texts: readonly string[]): Promise<number[][]>;
};

export type Store = {
  upsert(chunks: DocumentChunk[], vectors: number[][]): Promise<void>;
};

export type RankingRetriever = {
  rankCandidates(
    question: string,
    scope?: RetrievalScope,
  ): Promise<SearchResult[]>;
};

export type RagPipelineConfiguration = {
  chunking: ChunkConfiguration;
  collection: string;
  embeddingBatchSize: number;
  embeddingModel: string;
  generation: { model: string };
  ollamaHost?: string;
  queryPrefix: string;
  reranking: RerankingConfiguration;
  retrieval: RetrievalConfiguration;
  storage: StorageConfiguration;
};
