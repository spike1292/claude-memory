import { useModelCache } from '../../hooks/lib/paths.mjs';
import { MAX_CHARS } from './memory-semantic.mjs';

// CLI only: inference exceeds the recall deadline (docs/decisions/2026-12-14-qwen3-and-reranker.md).
export const RERANK_MODEL = 'onnx-community/bge-reranker-v2-m3-ONNX';
export const RERANK_DEPTH = 20;

/**
 * Score every hit with `score(passage(hit))`, highest first; ties keep fused order.
 * @param {Pick<import('./memory-semantic.mjs').Bundle, 'cardByNote'>} index
 * @param {readonly import('./memory-semantic.mjs').Scored[]} top
 * @param {string} q
 * @param {Pick<Awaited<ReturnType<typeof loadReranker>>, 'score'>} model
 * @param {number} k
 */
export async function rerank(index, top, q, model, k) {
  const scored = [];
  for (const { r } of top) {
    const passage = `${index.cardByNote.get(r.note) ?? ''}\n${r.text}`.slice(0, MAX_CHARS);
    scored.push({ r, s: await model.score(q, passage) });
  }
  return scored.sort((a, b) => b.s - a.s).slice(0, k);
}

/**
 * Batch 1, like the embedder: one (query, passage) pair per call, so no padding.
 */
export async function loadReranker() {
  const transformers = await import('@huggingface/transformers');
  useModelCache(transformers);
  const tok = await transformers.AutoTokenizer.from_pretrained(RERANK_MODEL);
  const model = await transformers.AutoModelForSequenceClassification.from_pretrained(
    RERANK_MODEL,
    { dtype: 'q8', session_options: { enableCpuMemArena: false } },
  );
  return {
    /** @param {string} q @param {string} p @returns {Promise<number>} */
    async score(q, p) {
      const { logits } = await model(tok(q, { text_pair: p, truncation: true, max_length: 512 }));
      return Number(logits.data[0]);
    },
    dispose: () => model.dispose(),
  };
}
