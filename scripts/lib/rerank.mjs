// Cross-encoder rerank over the fused top hits. Off by default (`rerank` in config.json); measured in
// docs/decisions/2026-12-14-qwen3-and-reranker.md.
export const RERANK_MODEL = 'onnx-community/bge-reranker-v2-m3-ONNX';
export const RERANK_DEPTH = 20;

/**
 * Score every hit with `score(passage(hit))`, highest first; ties keep fused order.
 * @template T
 * @param {readonly T[]} top
 * @param {(hit: T) => string} passage
 * @param {(text: string) => Promise<number>} score
 * @param {number} k
 * @returns {Promise<T[]>}
 */
export async function rerank(top, passage, score, k) {
  const scored = [];
  for (const hit of top) scored.push({ hit, v: await score(passage(hit)) });
  return scored
    .sort((a, b) => b.v - a.v)
    .slice(0, k)
    .map((x) => x.hit);
}

/**
 * Batch 1, like the embedder: one (query, passage) pair per call, so no padding.
 * @param {any} transformers
 */
export async function loadReranker(transformers) {
  const tok = await transformers.AutoTokenizer.from_pretrained(RERANK_MODEL);
  const model = await transformers.AutoModelForSequenceClassification.from_pretrained(
    RERANK_MODEL,
    { dtype: 'q8', session_options: { enableCpuMemArena: false } },
  );
  return {
    /** @param {string} q @param {string} p @returns {Promise<number>} */
    async score(q, p) {
      const { logits } = await model(tok(q, { text_pair: p, truncation: true, max_length: 512 }));
      return logits.data[0];
    },
    dispose: () => model.dispose(),
  };
}
