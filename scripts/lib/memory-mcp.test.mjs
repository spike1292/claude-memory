// Tests for scripts/lib/memory-mcp.mjs. Synthetic vault, isolated HOME and CLAUDE_MEMORY_HOME, a
// store-built index of CARD rows and the real daemon over a fake embedder: the embedding model is never loaded.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmcp-'));
const VAULT = path.join(root, 'vault');
const HOME = path.join(root, 'home');
const MEM = path.join(root, 'mem');
fs.mkdirSync(HOME);
process.env.HOME = HOME;
process.env.CLAUDE_MEMORY_HOME = MEM;
process.env.CLAUDE_VAULT = VAULT;
delete process.env.MEMORY_SEMANTIC_MODEL;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

execFileSync(process.execPath, [
  path.join(here, '..', 'memory-synth-vault.mjs'),
  ...['--out', VAULT, '--notes', '20', '--seed', '7'],
]);

const { MODEL_KEY } = await import('./memory-semantic.mjs');
const { serveStdio, TOOL } = await import('./memory-mcp.mjs');
const { storeCards } = await import('./search-daemon-fixture.mjs');

const memDir = path.join(VAULT, 'Memory', 'bench');
const notes = fs
  .readdirSync(memDir)
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ note: f.slice(0, -3), text: fs.readFileSync(path.join(memDir, f), 'utf8') }));
storeCards(
  'bench',
  notes.map((n) => ({ ...n, layer: 'Memory' })),
);

/** @param {NodeJS.ReadableStream} out */
function reader(out) {
  const lines = readline.createInterface({ input: out })[Symbol.asyncIterator]();
  return async () => JSON.parse((await lines.next()).value ?? 'null');
}

const target = notes[0];
const query = target.note.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');

test('cold start: lists one tool, spawns the server, answers from the keyword arm', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let spawns = 0;
  /** @type {[string, string[]][]} */
  const used = [];
  serveStdio(input, output, {
    sockPath: path.join(root, 'absent.sock'),
    defaultSlug: () => 'bench',
    spawn: () => ++spawns === 1,
    onHits: (slug, shown) => used.push([slug, shown]),
  });
  const next = reader(output);
  const send = (/** @type {object} */ m) => input.write(JSON.stringify(m) + '\n');

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client' } },
  });
  assert.equal((await next()).result.protocolVersion, '2025-06-18');
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(
    (await next()).result.tools.map((/** @type {any} */ t) => t.name),
    ['memory_search'],
  );

  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: TOOL.name, arguments: { query } },
  });
  const hit = await next();
  assert.equal(hit.id, 3);
  const text = hit.result.content[0].text;
  assert.match(text, /^keyword only/);
  assert.ok(text.includes(`[Memory] ${target.note} — `), text);
  assert.ok(text.split('\n').length <= 6);
  assert.equal(spawns, 1);
  assert.equal(used.length, 1, 'what the tool returned is recorded as use');
  assert.equal(used[0][0], 'bench');
  assert.ok(used[0][1].includes(target.note) && text.split('\n').length - 1 === used[0][1].length);

  send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: TOOL.name, arguments: { query, slug: 'nope' } },
  });
  const miss = (await next()).result;
  assert.equal(miss.isError, true);
  assert.match(miss.content[0].text, /no index for nope\. Indexed: bench/);
  send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: TOOL.name, arguments: { query } },
  });
  assert.match(
    (await next()).result.content[0].text,
    /^keyword only: could not start search server/,
  );

  send({ jsonrpc: '2.0', id: null, method: 'ping' });
  assert.equal((await next()).error.code, -32600);
  input.write('{invalid JSON}\n');
  assert.equal((await next()).error.code, -32700);
  input.end();

  const logs = path.join(MEM, 'logs');
  const raw = fs
    .readdirSync(logs)
    .filter((f) => f.startsWith('actions-'))
    .map((f) => fs.readFileSync(path.join(logs, f), 'utf8'))
    .join('');
  const lines = raw
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => [l.kind, l.action, l.harness, l.outcome]),
    [
      ['mcp', 'memory_search', 'test-client', 'ran'],
      ['mcp', 'memory_search', 'test-client', 'error'],
      ['mcp', 'memory_search', 'test-client', 'ran'],
    ],
  );
  assert.equal(lines[1].slug, null);
  assert.ok(!raw.includes(query), 'the query is never logged (#278)');
});

test('entry over real stdio answers from the --serve socket', async () => {
  const { socketPath } = await import('./search-daemon.mjs');
  const { cardBundle, fakeEmbedder, startDaemon } = await import('./search-daemon-fixture.mjs');
  const embed = fakeEmbedder([[new RegExp(`${query}$`), [1]]]);
  const others = notes.filter((n) => n !== target).map((n) => ({ ...n, layer: 'Memory' }));
  const bundle = cardBundle(
    'bench',
    [{ ...target, layer: 'Memory', text: `${query}\nhit`, vec: [1] }, ...others],
    embed,
  );
  const d = await startDaemon({ sock: socketPath(MODEL_KEY, MEM), embed, index: () => bundle });
  const child = spawn(process.execPath, [path.join(here, '..', 'memory-mcp.mjs')], {
    cwd: root,
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const next = reader(child.stdout);
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_search', arguments: { query, k: 3, slug: 'bench' } },
    }) + '\n',
  );
  const res = await next();
  child.stdin.end();
  await d.stop();
  assert.equal(
    res.result.content[0].text.split('\n')[0],
    `1 [Memory] ${target.note} — ${query} hit`,
  );
  assert.deepEqual(d.requests, [{ q: query, k: 3, slug: 'bench', v: 1 }]);
});

test('entry keeps invalid model diagnostics off protocol stdout', () => {
  const child = spawnSync(process.execPath, [path.join(here, '..', 'memory-mcp.mjs')], {
    env: { ...process.env, MEMORY_SEMANTIC_MODEL: 'not-a-real-model' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /unknown MEMORY_SEMANTIC_MODEL/);
});
