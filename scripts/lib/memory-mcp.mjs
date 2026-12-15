// Read-only stdio MCP server with one tool, memory_search: the hybrid ranking of
// `memory-semantic.mjs --query`, answered by the shared --serve process. Why stdio beside the HTTP
// vault-mcp, and why one tool: docs/decisions/2026-12-03-memory-mcp.md.
import readline from 'node:readline';
import { indexedSlugs, isIndexedSlug, openIndex } from './index-store.mjs';
import { search, shownHits } from './search-daemon.mjs';
import { logAction } from '../../hooks/lib/hook-io.mjs';

export const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const TOOL = {
  name: 'memory_search',
  description:
    'Search the memory vault (facts, lessons, logs) with hybrid semantic + keyword recall. ' +
    'Use the words the answer would be written in. One line per hit: score [layer] note — snippet. ' +
    'slug defaults to the current project.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      k: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
      slug: { type: 'string', description: 'Vault project key; defaults to this project' },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

/** @param {{ note: string, layer: string, text?: string | null, score: number }[]} hits */
export function formatHits(hits) {
  if (!hits.length) return 'no hits';
  return hits
    .map((h) => {
      const snip = (h.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
      return `${h.score} [${h.layer}] ${h.note} — ${snip}`;
    })
    .join('\n');
}

/**
 * @typedef {{
 *   defaultSlug: () => string,
 *   sockPath?: string,
 *   spawn?: () => unknown,
 *   version?: string,
 *   onHits?: (slug: string, notes: string[]) => void,
 * }} McpOptions
 */

/** @param {McpOptions} o */
export function createRpc({ defaultSlug, sockPath, spawn, version = '0.0.0', onHits = () => {} }) {
  /** @param {string} text */
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
  /** @type {string | undefined} */
  let client;

  /** @param {Record<string, any>} args */
  async function memorySearch(args) {
    const { query, k = 5 } = args;
    if (typeof query !== 'string' || !query.trim()) return fail('query must be a non-empty string');
    if (!Number.isInteger(k) || k < 1 || k > 20) return fail('k must be an integer from 1 to 20');
    const slug = args.slug ?? defaultSlug();
    if (!isIndexedSlug(slug))
      return fail(`no index for ${slug}. Indexed: ${indexedSlugs().join(', ') || 'none'}`);
    const cards = () => openIndex(slug)?.cards() ?? [];
    const found = await search(
      { q: query, k, slug },
      { timeoutMs: 1500, cards, sock: sockPath, spawn },
    );
    if (found.error) return fail(found.error);
    const hits = found.arm === 'semantic' ? found.results : shownHits(found.results);
    onHits(
      slug,
      hits.map((h) => h.note),
    );
    if (found.arm === 'semantic') return { content: [{ type: 'text', text: formatHits(hits) }] };
    const reason = found.spawned ? 'search server unavailable' : 'could not start search server';
    const text = `keyword only: ${reason}\n${formatHits(hits)}`;
    return { content: [{ type: 'text', text }] };
  }

  /**
   * @param {any} msg
   * @returns {Promise<object | null>} null for a notification
   */
  return async function handle(msg) {
    const id = msg?.id;
    if (
      msg?.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      (id !== undefined && typeof id !== 'string' && !Number.isInteger(id))
    )
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    if (id === undefined) return null;
    /** @param {number} code @param {string} message */
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    const params = msg.params ?? {};
    /** @type {object} */
    let result;
    if (msg.method === 'initialize') {
      const asked = params.protocolVersion;
      client = String(params.clientInfo?.name ?? '').slice(0, 40) || 'unknown';
      result = {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-memory', version },
      };
    } else if (msg.method === 'ping') result = {};
    else if (msg.method === 'tools/list') result = { tools: [TOOL] };
    else if (msg.method === 'tools/call') {
      if (params.name !== TOOL.name) return error(-32602, 'unknown tool');
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args))
        return error(-32602, 'arguments must be an object');
      const t0 = performance.now();
      try {
        result = await memorySearch(args);
      } catch (e) {
        result = fail(String(/** @type {Error} */ (e).message ?? e));
      }
      logAction({
        kind: 'mcp',
        action: TOOL.name,
        cwd: process.cwd(),
        ...(args.slug !== undefined && { slug: isIndexedSlug(args.slug) ? args.slug : null }),
        harness: client,
        ms: performance.now() - t0,
        outcome: 'isError' in result ? 'error' : 'ran',
      });
    } else return error(-32601, 'method not found');
    return { jsonrpc: '2.0', id, result };
  };
}

/**
 * @param {NodeJS.ReadableStream} input
 * @param {NodeJS.WritableStream} output
 * @param {McpOptions} opts
 */
export function serveStdio(input, output, opts) {
  const handle = createRpc(opts);
  const rl = readline.createInterface({ input });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      const error = { code: -32700, message: 'parse error' };
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error }) + '\n');
      return;
    }
    const reply = await handle(msg);
    if (reply) output.write(JSON.stringify(reply) + '\n');
  });
  return rl;
}
