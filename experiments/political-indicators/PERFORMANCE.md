# Indicator inference measurements

Measured on 2026-12-15 from 49f1cb3 with an RTX 3080 (10 GB), local Ollama, BGE base English v1.5, zerank-2-score and qwen3.5:9b-q4_K_M. The local political_indicators_exp collection contained 205 existing passages. No chunking, indexing, gates, cutoffs, candidate budgets, prompts, generation options or answer batching changed.

## Which changes helped

Preparing the 594 ontology-v2 questions with the configured embedding batch size of 16 took 5.299 s versus 16.708 s individually after warmup. All vectors matched exactly in two runs. This is a stress test of the embedding phase. Live jobs embed only questions for gated categories. The 27 political questions produced identical vectors and ordered top-50 hybrid candidate IDs at batch sizes 1, 4, 8, 16 and 27.

The following warm comparisons used nine participation questions per document. Each run included embedding, scoped hybrid search, reranking up to 50 candidates per question and selection. Times are milliseconds for indicator retrieval only. The first pair of columns is a serial/prepared/prepared/serial comparison. The last two are from a separate run with caching enabled.

| Document                               |   Original |   Prepared | Cache fill | Cache hits |
| -------------------------------------- | ---------: | ---------: | ---------: | ---------: |
| political-1.pdf                        | 6008, 5015 | 4581, 4565 |       4437 |   258, 244 |
| participatory-budgeting-evaluation.txt | 2301, 2186 | 2331, 2246 |       2488 |   251, 234 |

Warm comparisons matched complete selected results (9 PDF and 36 text), discovery prompts and all three potential answer prompts per document. The first-run difference on short text was within run-to-run variation. A separate run during model loading preserved the chunk order but scores differed even on the serial control. The GPU was shared. These small samples cannot establish universal speedups or determinism.

Live Qwen replays produced deeply equal grounded category results for serial versus cached retrieval on both fixtures. The text yielded 4, 4 and 1 document indicators by horizon without fallback. The PDF yielded zero document indicators and three predefined answers per horizon. Generation alone took 15.7–26.1 s for text and 10.8–23.5 s for the PDF. The second replay benefits from warm model state, so these differences are not attributed to the changes. Generation remains the largest cost on these small fixtures.

Set `INDICATOR_RERANK_CACHE=true` to reuse completed ZeRank scores across jobs in one worker. This is off by default. The cache keeps up to 1,024 hashes and score arrays. A changed collection, Ollama host, model name or digest, question, passage content or passage order causes a miss. Missing model metadata bypasses the cache. Results are attached to fresh Qdrant rows. Restarting the worker clears the cache. Generation and grounding always run again.

## Experiments left out of production

- Qwen with num_batch 256 preserved both discovery outputs but changed both three-answer batches. Short chunk references changed all four outputs even after remapping. Repeating the defaults matched all four. These tests used two fixed text documents without hierarchy matches.
- On 48 ZeRank pairs, requesting 4 instead of 20 log probabilities reduced serialized responses from about 73 KB to 30 KB. The top four stayed the same but numeric scores drifted, including on the original control. Concurrency 1 and 2 took 2.60 and 2.17 seconds versus 2.01 seconds for a warm default run at 4. Model residency and prompt reuse confound this comparison. Keep the original settings.

## Reproduce

From the checkout root in PowerShell, use the existing local benchmark collection and Ollama models. Run each mode separately to avoid competing for GPU memory. The snapshot below fits the measured collection in one page. If the collection changes, use the same snapshot and index for all variants.

```powershell
New-Item -ItemType Directory -Force data
$uri = 'http://127.0.0.1:6333/collections/political_indicators_exp/points/scroll'
$page = Invoke-RestMethod $uri -Method Post -ContentType application/json -Body '{"limit":300,"with_payload":true}'
if ($page.result.next_page_offset) { throw 'Expected a single page' }
$page.result.points.payload | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 data/replay.json

$env:COMPARE_INPUT='data/replay.json'
$env:COMPARE_SOURCE='participatory-budgeting-evaluation.txt'
$env:INDICATOR_RERANK_CACHE='true'
$env:COMPARE_ANALYSIS='1'
node node_modules/vitest/vitest.mjs run --config vitest.indicators.mts --disableConsoleIntercept experiments/political-indicators/rank-perf.test.ts
```

Unset COMPARE_ANALYSIS to time only retrieval, and unset INDICATOR_RERANK_CACHE for the uncached comparison. Set COMPARE_SOURCE to political-1.pdf for the PDF. For other modes start a fresh shell and use the same Vitest command with one variable set.

| Variable   | Value            | Measurement                                                                                                  |
| ---------- | ---------------- | ------------------------------------------------------------------------------------------------------------ |
| FULL_EMBED | 1                | Full ontology vector parity and elapsed milliseconds                                                         |
| RANK_INPUT | data/replay.json | Embedding batches and ZeRank variants                                                                        |
| PERF_INPUT | data/replay.json | Use perf.test.ts instead of rank-perf.test.ts for Qwen wall, prompt and decode milliseconds and token counts |

The comparison harness uses a fixed gated category and no hierarchy findings. It skips ingestion, hierarchy generation and job persistence. Retrieval logs report elapsed milliseconds, retained row count, full equality and ordered chunk equality. The generation comparison fails on a category mismatch.
