// Project search for the two MCP servers. Separate from search-daemon.mjs because the recall hook
// imports that module, and this one opens the index store (node:sqlite) for the keyword arm.
import { openIndex } from './index-store.mjs';
import { search, shownHits } from './search-daemon.mjs';

/** @typedef {import('./search-daemon.mjs').Hit} Hit */

/**
 * One search over one project's index: the resident daemon first, else BM25 over the slug's CARD
 * rows. `slug` must already be checked with isIndexedSlug(). `reason` is set only on the keyword arm.
 * @param {{ q: string, k: number, slug: string }} query
 * @param {{ timeoutMs: number, sock?: string, spawn?: () => unknown }} o
 * @returns {Promise<{ arm: 'semantic' | 'keyword', hits: Hit[], reason?: string }>}
 */
export async function searchProject({ q, k, slug }, { timeoutMs, sock, spawn }) {
  const cards = () => openIndex(slug)?.cards() ?? [];
  const found = await search({ q, k, slug }, { timeoutMs, cards, sock, spawn });
  if (found.arm === 'semantic') return { arm: 'semantic', hits: found.results };
  const reason = found.error
    ? `search server refused: ${found.error}`
    : found.spawned
      ? 'search server unavailable'
      : 'could not start search server';
  return { arm: 'keyword', hits: shownHits(found.results), reason };
}
