// Test support for scripts/lib/search-daemon.mjs: the real handler and serve() over a fake
// embedder and an in-memory or store-built index, so no test loads the model or writes reply JSON
// by hand.
// Not shipped (package.json `files`).
import { CARD } from './lexical.mjs';
import { DIM, DOC_PREFIX, buildBundle } from './memory-semantic.mjs';
import { createHandler, serve } from './search-daemon.mjs';
import { openIndex } from './index-store.mjs';

/** @param {ArrayLike<number>} xs @returns {Float32Array} unit length, zero-padded to DIM */
function unit(xs) {
  const v = new Float32Array(DIM);
  for (let i = 0; i < xs.length; i++) v[i] = xs[i];
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

/** @typedef {((texts: readonly string[]) => Promise<Float32Array[]>) & { vector: (text: string) => Float32Array }} FakeEmbedder */

/**
 * A deterministic embedder. A text matching a pin's pattern gets the pin's vector, so a test can
 * choose an exact cosine; any other text gets a hashed bag of its words. `vector` is the same, sync.
 * @param {[RegExp, number[]][]} [pins]
 * @returns {FakeEmbedder}
 */
export function fakeEmbedder(pins = []) {
  const vector = (/** @type {string} */ t) => {
    const pin = pins.find(([re]) => re.test(t));
    if (pin) return unit(pin[1]);
    const v = new Float32Array(DIM);
    for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      let h = 0;
      for (const ch of w) h = (h * 31 + /** @type {number} */ (ch.codePointAt(0))) >>> 0;
      v[h % DIM] += 1;
    }
    return unit(v);
  };
  return Object.assign(async (/** @type {readonly string[]} */ texts) => texts.map(vector), {
    vector,
  });
}

/**
 * A bundle of CARD rows. A card without `vec` is embedded with `embed`, as the indexer would.
 * @param {string} slug
 * @param {{ note: string, layer: string, text: string, project?: string, vec?: number[] }[]} cards
 * @param {FakeEmbedder} [embed]
 */
export function cardBundle(slug, cards, embed = fakeEmbedder()) {
  const rows = cards.map((c) => {
    const vec = c.vec ? unit(c.vec) : embed.vector(DOC_PREFIX + c.text);
    return { note: c.note, layer: c.layer, project: c.project, heading: CARD, text: c.text, vec };
  });
  return buildBundle(slug, '', rows);
}

/**
 * A real index for `slug` under the current CLAUDE_MEMORY_HOME, holding these CARD rows, written
 * through the index store as the indexer would.
 * @param {string} slug
 * @param {{ note: string, layer: string, text: string }[]} cards
 * @param {{ embed?: FakeEmbedder, model?: string }} [o]
 */
export function storeCards(slug, cards, { embed = fakeEmbedder(), model } = {}) {
  const w = /** @type {import('./index-store.mjs').Index} */ (
    openIndex(slug, { model, write: true })
  );
  try {
    w.setModel();
  } catch {
    /* a model the profiles do not know records none; cards() still answers */
  }
  for (const c of cards)
    w.replaceFile(`/fixture/${c.note}.md`, [
      { ...c, heading: CARD, vec: embed.vector(DOC_PREFIX + c.text), mtime: 1, hash: null },
    ]);
  w.close();
}

/**
 * The real serve() and createHandler() on `sock`. `wrap` rewrites each reply, which is how a test
 * stands in for a daemon of another protocol version.
 * @param {{
 *   sock: string,
 *   index: (slug: string) => import('./memory-semantic.mjs').Bundle,
 *   all?: () => import('./memory-semantic.mjs').Bundle,
 *   embed?: (texts: readonly string[]) => Promise<Float32Array[]>,
 *   wrap?: (reply: Record<string, unknown>) => Record<string, unknown>,
 *   onQuit?: () => void,
 * }} o
 */
export async function startDaemon({
  sock,
  index,
  all,
  embed = fakeEmbedder(),
  wrap = (r) => r,
  onQuit,
}) {
  const handle = createHandler({ embed, index, all });
  /** @type {any[]} */
  const requests = [];
  const d = await serve({
    sock,
    handle: async (msg) => {
      requests.push(msg);
      return wrap(await handle(msg));
    },
    idleMs: 3_600_000,
    log: () => {},
    exit: () => onQuit?.(),
  });
  if (!d) throw new Error(`a daemon already owns ${sock}`);
  return {
    requests,
    stop: () => new Promise((r) => d.server.close(() => r(null))),
    closed: () => !d.server.listening,
  };
}
