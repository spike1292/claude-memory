// The lexical vocabulary shared by the search CLI and the UserPromptSubmit recall hook: the card
// sentinel, the stopword list, the tokeniser, BM25 and the supersession marker. Nothing else.
//
// Split out from memory-semantic.mjs so hooks/memory-recall.mjs can import it STATICALLY, above its
// fail-open try — memory-semantic.mjs's module scope does console.log() + process.exit(1) on an
// unknown model, which would crash every prompt's recall hook. Design story and the module-init
// cost measurement (2026-08-19): docs/architecture.md, section B1.
//
// THIS FILE IMPORTS NOTHING — not even a node builtin. Keep it that way: an import added here runs
// on every prompt, armed or not.
//
// memory-semantic.mjs re-exports all four, so existing consumers and tests are unchanged.

// The card chunk's heading (`CARD`) is a WIRE value, not a label — every reader binds it as a SQL
// parameter so a rename cannot go silent again. Full failure mode: R4 in docs/architecture.md.
export const CARD = '(card)';

// Anywhere in a parenthetical: "(measured 2026-08-12, superseded 2026-08-14 by [[x]])" is a marker.
export const SUPERSEDED_MARKER = /superseded\s+\d{4}-\d{2}-\d{2}\s+by\s+\[\[[^\]]+\]\]/i;
export const SUPERSEDED_BY = /^\s*superseded_by:\s*(.+)$/m;

export const STOP = new Set(
  'the a an and or of to in on for is are was were it its this that with as by at from be not you your we our they them if then when what which how why do does did can could should would use used using via no yes into over under more most less least than each per also only just same other about have has had will'.split(
    ' ',
  ),
);

/**
 * @param {string} s
 * @returns {string[]}
 */
export const lexTokens = (s) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w));

// Textbook BM25 over the chunk texts already in the index — no second store, no extra dependency.
//
// k1/b are DEFAULTS here and callers that gate on an absolute score must pass them explicitly:
// recall's MIN_SCORE = 6.0 and its MIN_SCORE/2 trailing floor are calibrated against 1.2/0.75, and
// a tune made for the CLI's fusion arm would silently rescale both. See hooks/lib/memory-recall.mjs.

/** @typedef {{ toks: string[] }} Bm25Doc */

// df and avgdl depend on the corpus, not the query: the server's bundles are immutable and asked
// every prompt, and recomputing them cost ~250 ms per query over all projects (2026-12-02).
/** @type {WeakMap<readonly Bm25Doc[], { df: Map<string, number>, avgdl: number }>} */
const corpusStats = new WeakMap();

/**
 * @param {readonly Bm25Doc[]} docs
 * @param {readonly string[]} qTokens
 * @param {number} [k1]
 * @param {number} [b]
 * @returns {number[]}
 */
export function bm25(docs, qTokens, k1 = 1.2, b = 0.75) {
  const N = docs.length || 1;
  let stats = corpusStats.get(docs);
  if (!stats) {
    const df = new Map();
    for (const d of docs) for (const t of new Set(d.toks)) df.set(t, (df.get(t) || 0) + 1);
    stats = { df, avgdl: docs.reduce((a, d) => a + d.toks.length, 0) / N };
    corpusStats.set(docs, stats);
  }
  const { df, avgdl } = stats;
  const want = new Set(qTokens);
  return docs.map((d) => {
    /** @type {Map<string, number> | null} */
    let tf = null;
    for (const t of d.toks) if (want.has(t)) (tf ??= new Map()).set(t, (tf.get(t) || 0) + 1);
    if (!tf) return 0;
    let s = 0;
    for (const t of qTokens) {
      const f = tf.get(t) || 0;
      if (!f) continue;
      const n = df.get(t) || 0;
      s +=
        (Math.log(1 + (N - n + 0.5) / (n + 0.5)) * (f * (k1 + 1))) /
        (f + k1 * (1 - b + (b * d.toks.length) / avgdl));
    }
    return s;
  });
}

/**
 * BM25 over CARD rows, best first, top `k`, scores raw and ungated — the keyword fallback of the
 * recall hook and of the search daemon's clients. With no content words every card scores 0, so a
 * caller can still tell "nothing to rank" from "nothing matched".
 * @template {{ note: string, layer: string, text: string | null }} C
 * @param {readonly C[]} cards
 * @param {string} q
 * @param {number} k
 * @returns {{ note: string, layer: string, text: string | null, score: number }[]}
 */
export function rankCards(cards, q, k) {
  const qt = [...new Set(lexTokens(q))];
  // `?? ''`: chunks.text has no NOT NULL, and lexTokens() has no guard.
  const docs = cards.map((c) => ({ ...c, toks: lexTokens(c.text ?? '') }));
  // k1/b pinned: recall's MIN_SCORE is an absolute BM25 value calibrated at 1.2/0.75.
  const scores = qt.length ? bm25(docs, qt, 1.2, 0.75) : docs.map(() => 0);
  return docs
    .map((d, i) => ({ note: d.note, layer: d.layer, text: d.text, score: scores[i] }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}
