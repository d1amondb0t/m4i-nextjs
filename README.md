# M4I indicator API

Submit documents to `POST /api/indicators` to evaluate them together against an
indicator ontology. The response contains the results of that request. The API
has no UI, account system or saved history. Keep it on a trusted network or put
access controls in front of it.

## Run locally

Use Node.js 24, Ollama and Qdrant with server-side BM25 support. From PowerShell,
with Ollama running, start the API on localhost.

```powershell
npm ci
Copy-Item .env.example .env.local
docker compose up -d qdrant
ollama pull hf.co/CompendiumLabs/bge-base-en-v1.5-gguf
ollama pull qwen3.5:9b-q4_K_M
npm run dev -- --hostname 127.0.0.1
```

The local default reranker is `mixedbread-ai/mxbai-rerank-xsmall-v1` through
Transformers.js. The first use may require downloading the model. To use
Ollama for reranking, see [the ZeRank setup](scripts/build_zerank_ollama.py)
and the settings in [.env.example](.env.example). Install Tesseract with
English language data for OCR of scanned PDFs. You can set `TESSERACT_PATH`
to the executable.

To run the application in Docker, use `docker compose up -d --build app`.
Compose shares the `m4i-nextjs` project with the main checkout, so this
command can replace its app container. It listens on `127.0.0.1:3080` and
expects to reach Ollama on the host with `zerank-2-score` installed by default.

## Submit documents

Send multipart form data. Repeat the `documents` field for each PDF, TXT or
Markdown file (1–10 files, up to 100 MiB each). The optional `ontology` field
takes JSON text in the format of [ontology-v2.json](ontology-v2.json). Omit
it to use the server ontology, selected by `INDICATOR_ONTOLOGY_PATH` and
defaulting to `ontology-v2.json`.

```powershell
curl.exe -F "documents=@report.pdf" -F "documents=@notes.md" http://127.0.0.1:3000/api/indicators
```

For a smaller request using the bundled political test ontology and report,
use the following command. The less-than sign sends the file as a text field.

```powershell
curl.exe -F "documents=@experiments/political-indicators/documents/programme-report.txt" -F "ontology=<ontology-political-test.json" http://127.0.0.1:3000/api/indicators
```

The connection stays open until analysis finishes. Allow for model loading,
retrieval and generation when setting client or proxy timeouts.

## Results

1. The service chunks and embeds the documents in a temporary Qdrant
   collection. Hybrid retrieval and reranking select passages for each
   category question.
2. The hierarchy model proposes matches. The pipeline checks the cited
   quotations against the retrieved text before evaluating the category.
   A category qualifies if at least one explicit or implicit match has a
   cited passage with a reranker score of 0.70 or above.
3. For qualifying categories the pipeline retrieves indicator context and
   discovers indicators in the documents. It answers predefined indicators
   only for horizons without a grounded discovery. Inferred and unknown
   answers retain their original basis.

HTTP 200 returns `ok: true`, `dimensions`, `skippedCategories` and `chunks`.
Each dimension contains qualifying categories with their threshold details,
supporting matches and outcomes. Each outcome includes its horizon,
`usedPredefined` flag and indicators. Indicators have a `source` of
`document` or `predefined`. Citations include the document ID, filename,
page, chunk ID, quotation and reranker score.

To review an answer, read the outcome's `retrievedEvidence` in order and
look up each passage at `response.chunks[passage.chunkId].text`. The dictionary
stores each referenced passage once. Each reference carries its own one-based
`position`, `score` and `scores`. The same passage can score differently for
different questions.

- Both accepted and skipped categories include `retrievals` with the selected
  results and cutoff for each category question.
- `discoveryContext` contains the passages selected for category-wide discovery.
- Outcome `retrievedEvidence` matches the main branch's review context. It
  combines passages cited by discovered indicators with the shared context
  for predefined answers. The model's word limit can shorten that context.
- A predefined indicator's `retrievedEvidence` contains results for its own
  question. Its `evidence` contains only verified quotes and can be empty
  even when retrieval succeeded.

A successful response with no selected passages can look like this.

```json
{
  "ok": true,
  "dimensions": [],
  "skippedCategories": [
    {
      "categoryId": "advocacy_policy_influence",
      "bestRerankerScore": 0,
      "retrievals": [
        { "question": "Was a policy adopted?", "cutoff": 0.05, "results": [] }
      ]
    }
  ],
  "chunks": {}
}
```

Invalid form fields or ontology structure return HTTP 400. Analysis errors
return HTTP 500. Both include `ok: false` and a message.

Each request appends a random UUID to the `QDRANT_COLLECTION` prefix. The
service attempts to delete only that temporary collection after success or
failure. A process crash or an unavailable Qdrant server can leave a collection
behind. Cleanup errors appear in the server logs.

## Verification

```powershell
npm test
npm run lint
npm run format:check
npm run build
```

The tests mock external model and storage calls. For offline experiments,
see [the political indicator harness](experiments/political-indicators/README.md).
