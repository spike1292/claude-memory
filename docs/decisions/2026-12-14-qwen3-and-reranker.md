# qwen3-0.6b and a cross-encoder rerank: neither beats bge-m3

**Date:** 2026-12-14 · **Status:** measured, not adopted — default stays bge-m3, `rerank` stays off

## What was measured

Two candidates against bge-m3, everything else held fixed: same chunking, `maxChars` 1800, batch 1,
q8 weights, RRF fusion with the BM25 arm.

- **`qwen3-0.6b`** — `onnx-community/Qwen3-Embedding-0.6B-ONNX`, `last_token` pooling (transformers.js
  4.2.0 has it built in), the model card's instruction on queries only, nothing on documents. The
  tokenizer appends `<|endoftext|>` itself, so the last token is the one the model was trained to pool.
  `--check-embedding`: cosine 1.000000 alone and in a batch.
- **rerank** — `onnx-community/bge-reranker-v2-m3-ONNX` (q8) over the top 20 fused hits, one
  (query, passage) pair per call. Passage = the note's card, a newline, then the chunk that matched.

Each model got its own index under a throwaway `CLAUDE_MEMORY_HOME`; the live bge-m3 index was not
touched. Case sets: the synthetic vault (`memory-synth-vault.mjs --notes 300 --seed 7`, kind tuning),
the real claude-memory tuning set, and its held-out set (frozen sha256
`ad575623c0395a330d118bf40a6d5d8a1649e920ea68c973299959ba9593a531`, run only through `--kind held-out`).

## Result

```
                  synth EN (40)       synth NL (40)       real tuning (18)    held-out (3)        build (synth/real)  warm/query  peak RSS
                  @1    @5    MRR     @1    @5    MRR     @1    @5    MRR     @1    @5    MRR
bge-m3            100   100   1.000   95.0  100   0.968   61.1  100   0.770   66.7  66.7  0.667   87 s / 429 s        25 ms       1756 MB
qwen3-0.6b        100   100   1.000   60.0  75.0  0.671   50.0  100   0.718   66.7  66.7  0.667   142 s / 765 s       48 ms       1539 MB
bge-m3 + rerank   100   100   1.000   100   100   1.000   38.9  88.9  0.608   66.7  66.7  0.667   (same index)        4.9 s       2748 MB
qwen3 + rerank    100   100   1.000   80.0  82.5  0.808   50.0  94.4  0.728   66.7  66.7  0.667   (same index)        10.3 s      (noisy)
```

Warm per-query = (11-query CLI run − 1-query run) / 10. Peak RSS is the CLI process
(`/usr/bin/time -l`), model plus index; the qwen3+rerank figure (981 MB) is below either model alone
and is not credible — the machine was under memory pressure. One real-tuning case is 5.6 points; the
held-out set (3 cases) does not separate any row.

## Reading

- **qwen3-0.6b loses on Dutch** (MRR 0.968 → 0.671) and on the real set (0.770 → 0.718), builds 1.8x
  slower and queries 2x slower. Caveat: q8 moves its scores — on the model card's own example an
  unrelated pair scores 0.27 against fp32's 0.14 (ranking unchanged). bge-m3 also runs q8, so this is
  the like-for-like deployable comparison, but an fp16 run (1.2 GB download) is the one open question
  if anyone wants to re-litigate it. `dupeMin`/`clusterMin` are deliberately not calibrated.
- **The reranker helps the synthetic Dutch set and hurts the real one** (MRR 0.770 → 0.608). The
  model itself is fine — the card's panda example scores −8.3 / 5.6 against fp32's −5.6 / 5.8. The
  card-only passage scored worse still (0.529): the reranker cannot see the alias questions bge-m3
  matched on, and it throws away the keyword arm's vote. At 2–10 s per query it also cannot sit behind
  the recall hook's 700 ms budget, and it adds ~1 GB resident to `--serve`.

## Decision

Keep bge-m3 as the default and `rerank` off. Both stay in the code as measured negative results,
reproducible with `MEMORY_SEMANTIC_MODEL=qwen3-0.6b` (then `--index --rebuild`) and `MEMORY_RERANK=1`.
