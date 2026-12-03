// Read-only stdio MCP server with one tool, memory_search: the hybrid ranking of
// `memory-semantic.mjs --query`, answered by the shared --serve process. Why stdio beside the HTTP
// vault-mcp, and why one tool: docs/decisions/2026-12-03-memory-mcp.md.
import path from 'node:path';
import readline from 'node:readline';
import { MODEL_KEY, indexedSlugs, isIndexedSlug } from './memory-semantic.mjs';
import { askServe, keywordSearch } from './vault-mcp.mjs';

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
 *   dbDir: string,
 *   sockPath: string,
 *   defaultSlug: () => string,
 *   readCards: (dbFile: string) => import('./vault-mcp.mjs').Card[],
 *   spawn: () => void,
 *   warmMs?: number,
 *   pollMs?: number,
 *   version?: string,
 * }} McpOptions
 */

/** @param {McpOptions} o */
export function createRpc({
  dbDir,
  sockPath,
  defaultSlug,
  readCards,
  spawn,
  warmMs = 15000,
  pollMs = 500,
  version = '0.0.0',
}) {
  /** @param {string} text */
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  /** @param {Record<string, any>} args */
  async function search(args) {
    const { query, k = 5 } = args;
    if (typeof query !== 'string' || !query.trim()) return fail('query must be a non-empty string');
    if (!Number.isInteger(k) || k < 1 || k > 20) return fail('k must be an integer from 1 to 20');
    const slug = args.slug ?? defaultSlug();
    if (!isIndexedSlug(dbDir, slug))
      return fail(`no index for ${slug}. Indexed: ${indexedSlugs(dbDir).join(', ') || 'none'}`);
    const ask = () => askServe(sockPath, { q: query, k, slug }, 1500);
    let sem = await ask();
    if (!sem) {
      spawn();
      for (const end = Date.now() + warmMs; !sem && Date.now() < end; sem = await ask())
        await new Promise((r) => setTimeout(r, pollMs));
    }
    if (sem?.error) return fail(String(sem.error));
    if (Array.isArray(sem?.results))
      return { content: [{ type: 'text', text: formatHits(sem.results) }] };
    const hits = keywordSearch(
      readCards(path.join(dbDir, `semantic-${slug}-${MODEL_KEY}.db`)),
      query,
      k,
    );
    const text = `keyword only: search server still loading\n${formatHits(hits)}`;
    return { content: [{ type: 'text', text }] };
  }

  /**
   * @param {any} msg
   * @returns {Promise<object | null>} null for a notification
   */
  return async function handle(msg) {
    const id = msg?.id;
    if (id === undefined || id === null) return null;
    /** @param {number} code @param {string} message */
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    const params = msg.params ?? {};
    /** @type {object} */
    let result;
    if (msg.method === 'initialize') {
      const asked = params.protocolVersion;
      result = {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-memory', version },
      };
    } else if (msg.method === 'ping') result = {};
    else if (msg.method === 'tools/list') result = { tools: [TOOL] };
    else if (msg.method === 'tools/call') {
      if (params.name !== TOOL.name) return error(-32602, `unknown tool ${params.name}`);
      try {
        result = await search(params.arguments ?? {});
      } catch (e) {
        result = fail(String(/** @type {Error} */ (e).message ?? e));
      }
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
    /** @type {object | null} */
    let reply;
    try {
      reply = await handle(JSON.parse(line));
    } catch {
      reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } };
    }
    if (reply) output.write(JSON.stringify(reply) + '\n');
  });
  return rl;
}
