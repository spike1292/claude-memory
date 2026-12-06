// Tests for scripts/lib/search-daemon.mjs: the real handler and serve() over a fake embedder, so the
// model is never loaded and no reply JSON is written by hand.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-home-'));
process.env.CLAUDE_MEMORY_HOME = home;
delete process.env.MEMORY_SEMANTIC_MODEL;

const { cardBundle, fakeEmbedder, startDaemon } = await import('./search-daemon-fixture.mjs');
const { V, createHandler, dupe, evictableSockets, liveness, probe, search, serve, socketPath } =
  await import('./search-daemon.mjs');

// macOS caps a socket path at 104 bytes, so these live under /tmp rather than a long TMPDIR.
/** @type {string[]} */
const dirs = [home];
const sockDir = () => {
  const d = fs.mkdtempSync('/tmp/sd-');
  dirs.push(d);
  return d;
};
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const embed = fakeEmbedder([
  [/heap/, [1, 0, 0]],
  [/sourdough/, [0, 1, 0]],
]);
const CARDS = [
  {
    note: 'heap-cap',
    layer: 'Memory',
    text: 'heap-cap\nThe interpreter heap cap sits above the limit.',
  },
  { note: 'sourdough', layer: 'Memory', text: 'sourdough\nProof sourdough overnight.' },
  { note: 'near-heap', layer: 'Patterns', text: 'near-heap\nx', vec: [0.6, 0.8, 0] },
];
const bundle = cardBundle('bench', CARDS, embed);
const index = (/** @type {string} */ slug) => {
  if (slug !== 'bench') throw new Error(`no index for ${slug} — run --index first`);
  return bundle;
};
const cards = () => CARDS.map(({ note, layer, text }) => ({ note, layer, text }));

/**
 * @param {import('node:test').TestContext} t
 * @param {Partial<Parameters<typeof startDaemon>[0]>} [o]
 */
async function daemon(t, o = {}) {
  const sock = o.sock ?? path.join(sockDir(), 'search-test.sock');
  const d = await startDaemon({ sock, index, embed, ...o });
  t.after(d.stop);
  return { ...d, sock };
}

// ---------------------------------------------------------------- handler

const handle = createHandler({ embed, index });

test('handler: a query answers with fused hits from the named project', async () => {
  const r = /** @type {any} */ (
    await handle({ v: V, q: 'what is the heap cap', k: 2, slug: 'bench' })
  );
  assert.equal(r.v, V);
  assert.equal(r.slug, 'bench');
  assert.equal(r.results[0].note, 'heap-cap');
  assert.equal(r.results[0].score, 1);
  assert.equal(r.results[0].text, CARDS[0].text, 'display text is the CARD');
});

test('handler: a dupe request answers raw same-layer cosine with mode: dupe', async () => {
  const r = /** @type {any} */ (
    await handle({ v: V, dupe: 'heap again', slug: 'bench', layer: 'Patterns', min: 0.5 })
  );
  assert.equal(r.mode, 'dupe');
  assert.deepEqual(r.best, { note: 'near-heap', s: r.best.s });
  assert.ok(Math.abs(r.best.s - 0.6) < 1e-6, 'raw cosine, not the fused query score');
  assert.equal(r.vec.length, (await embed(['x']))[0].length);
  const none = /** @type {any} */ (
    await handle({ v: V, dupe: 'heap again', slug: 'bench', layer: 'Patterns', min: 0.7 })
  );
  assert.equal(none.best, null, 'min is honoured');
});

test('handler: an unknown slug is an error reply, not a throw', async () => {
  const r = await handle({ v: V, q: 'heap', slug: 'nope' });
  assert.deepEqual(Object.keys(r), ['v', 'error']);
  assert.match(String(r.error), /no index for nope/);
});

test('handler: QUIT is acknowledged with the model it served', async () => {
  const r = await handle({ quit: 1, v: V });
  assert.deepEqual(r, { v: V, quitting: 'bge-m3' });
});

test('serve: a QUIT from a newer client is obeyed, or that client could never take over', async (t) => {
  let quit = false;
  const d = await daemon(t, { onQuit: () => (quit = true) });
  const reply = await new Promise((resolve) => {
    const c = net.createConnection(d.sock);
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify({ quit: 1, v: V + 1 }) + '\n'));
    c.on('data', (b) => (buf += b));
    c.on('end', () => resolve(JSON.parse(buf)));
  });
  assert.deepEqual(reply, { v: V, quitting: 'bge-m3' });
  assert.ok(quit && d.closed());
});

test('handler: a request from a newer protocol is refused, so its client takes over', async () => {
  const r = await handle({ v: V + 1, q: 'heap', slug: 'bench' });
  assert.equal(r.v, V);
  assert.match(String(r.error), /protocol/);
  assert.ok(!('results' in r));
});

// A change to either shape must come with a bump of V and a new row here.
test('the reply shapes are pinned to the protocol version', async () => {
  const q = /** @type {any} */ (await handle({ v: V, q: 'heap', k: 1, slug: 'bench' }));
  const d = await handle({ v: V, dupe: 'heap', slug: 'bench', layer: 'Memory' });
  const shapes = {
    1: {
      query: ['v', 'slug', 'results'],
      hit: ['note', 'project', 'layer', 'heading', 'text', 'score'],
      dupe: ['v', 'mode', 'slug', 'best', 'vec'],
    },
  };
  assert.deepEqual(
    { query: Object.keys(q), hit: Object.keys(q.results[0]), dupe: Object.keys(d) },
    shapes[/** @type {1} */ (V)],
  );
});

// ---------------------------------------------------------------- client

test('search: a current daemon answers with arm semantic and nothing is spawned', async (t) => {
  const d = await daemon(t);
  let spawns = 0;
  const r = await search(
    { q: 'heap cap', k: 2, slug: 'bench' },
    { timeoutMs: 1500, cards, sock: d.sock, spawn: () => ++spawns },
  );
  assert.equal(r.arm, 'semantic');
  assert.equal(r.results[0].note, 'heap-cap');
  assert.equal(spawns, 0);
  assert.deepEqual(d.requests, [{ q: 'heap cap', k: 2, slug: 'bench', v: V }]);
});

test('search: no socket spawns the daemon and answers from BM25, ungated', async () => {
  let spawns = 0;
  const r = await search(
    { q: 'interpreter heap cap', slug: 'bench' },
    { timeoutMs: 100, cards, sock: path.join(sockDir(), 'absent.sock'), spawn: () => ++spawns },
  );
  assert.deepEqual([r.arm, r.spawned, spawns], ['keyword', true, 1]);
  assert.equal(r.results[0].note, 'heap-cap');
  assert.equal(r.results.length, 3, 'zero scores are the caller’s to drop');
});

test('search: a current daemon that refuses the project is not respawned', async (t) => {
  const d = await daemon(t);
  let spawns = 0;
  const r = await search(
    { q: 'heap', slug: 'nope' },
    { timeoutMs: 1500, cards, sock: d.sock, spawn: () => ++spawns },
  );
  assert.equal(r.arm, 'keyword');
  assert.match(String(r.error), /no index for nope/);
  assert.equal(spawns, 0);
});

/** @type {[string, (r: Record<string, unknown>) => Record<string, unknown>][]} */
const OUTDATED = [
  ['no v', ({ v, ...pre }) => pre],
  ['a lower v', (r) => ({ ...r, v: V - 1 })],
];
for (const [kind, wrap] of OUTDATED)
  test(`search: an outdated daemon (${kind}) is told to QUIT and replaced; keyword answers`, async (t) => {
    let quit = false;
    const d = await daemon(t, { wrap, onQuit: () => (quit = true) });
    let spawns = 0;
    const r = await search(
      { q: 'interpreter heap cap', slug: 'bench' },
      { timeoutMs: 1500, cards, sock: d.sock, spawn: () => ++spawns },
    );
    assert.deepEqual([r.arm, r.spawned, spawns], ['keyword', true, 1]);
    assert.equal(r.results[0].note, 'heap-cap');
    assert.ok(quit && d.closed(), 'the outdated daemon exited');
    assert.ok(!fs.existsSync(d.sock), 'and freed the socket for ours');
  });

test('search: a newer daemon is used as it is', async (t) => {
  const d = await daemon(t, { wrap: (r) => ({ ...r, v: V + 1, extra: 'from the future' }) });
  let spawns = 0;
  const r = await search(
    { q: 'heap cap', slug: 'bench' },
    { timeoutMs: 1500, cards, sock: d.sock, spawn: () => ++spawns },
  );
  assert.equal(r.arm, 'semantic');
  assert.equal(r.results[0].note, 'heap-cap');
  assert.equal(spawns, 0);
  assert.ok(!d.requests.some((m) => m.quit));
});

const DUPE = { dupe: 'heap again', slug: 'bench', layer: 'Patterns', min: 0.5 };

test('dupe: waits for a cold daemon that the spawn starts', async (t) => {
  const sock = path.join(sockDir(), 'search-test.sock');
  let spawns = 0;
  const r = await dupe(DUPE, {
    waitMs: 5000,
    reqMs: 1000,
    pollMs: 20,
    sock,
    spawn: () => {
      spawns++;
      setTimeout(() => daemon(t, { sock }), 100);
      return true;
    },
  });
  assert.equal(r?.mode, 'dupe');
  assert.equal(r.best.note, 'near-heap');
  assert.equal(spawns, 1);
});

test('dupe: an outdated daemon is replaced and the new one answers within the budget', async (t) => {
  const d = await daemon(t, { wrap: ({ v, ...pre }) => pre });
  const r = await dupe(DUPE, {
    waitMs: 5000,
    reqMs: 1000,
    pollMs: 20,
    sock: d.sock,
    spawn: () => (daemon(t, { sock: d.sock }), true),
  });
  assert.ok(d.closed());
  assert.equal(r?.mode, 'dupe');
});

test('dupe: a current daemon that refuses is final, and the budget is wall clock', async (t) => {
  const d = await daemon(t);
  assert.equal(
    await dupe({ ...DUPE, slug: 'nope' }, { waitMs: 5000, reqMs: 1000, sock: d.sock }),
    null,
  );
  const started = Date.now();
  const none = await dupe(DUPE, {
    waitMs: 150,
    reqMs: 100,
    pollMs: 20,
    sock: path.join(sockDir(), 'absent.sock'),
    spawn: () => true,
  });
  assert.equal(none, null);
  assert.ok(Date.now() - started < 1000);
});

test('probe: never spawns, and a missing socket is an answer', async () => {
  const r = await probe({ slug: 'x', sock: path.join(sockDir(), 'search.sock') });
  assert.deepEqual(r, { ok: false, reason: 'no socket' });
});

// A socket FILE outlives the process that bound it, so this is a routine state, not an error.
test('probe: reports an orphaned socket file', async () => {
  const f = path.join(sockDir(), 'search.sock');
  fs.writeFileSync(f, '');
  assert.deepEqual(await probe({ slug: 'x', sock: f, timeoutMs: 200 }), {
    ok: false,
    reason: 'socket file is orphaned',
  });
});

test('probe: times a real answer and counts its results', async (t) => {
  const d = await daemon(t);
  const r = await probe({ slug: 'bench', sock: d.sock });
  assert.ok(r.ok);
  assert.equal(r.hits, 3);
  assert.ok(r.ms >= 0 && r.ms < 3000);
});

test('probe: gives up rather than hanging the report', async () => {
  const f = path.join(sockDir(), 'search.sock');
  // Held so it can be destroyed here: server.close() waits for open connections.
  /** @type {net.Socket[]} */
  const open = [];
  const server = net.createServer((c) => open.push(c)); // accepts, never answers
  await /** @type {Promise<void>} */ (new Promise((r) => server.listen(f, r)));
  try {
    const r = await probe({ slug: 'x', sock: f, timeoutMs: 100 });
    assert.deepEqual(r, { ok: false, reason: 'no answer in 100ms' });
  } finally {
    for (const c of open) c.destroy();
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------- lifecycle

/** A socket file whose process was SIGKILLed: exactly what a crashed daemon leaves. */
function staleSocket() {
  const f = path.join(sockDir(), 'search-test.sock');
  spawnSync(process.execPath, [
    '-e',
    `require('net').createServer().listen(${JSON.stringify(f)}, () => process.kill(process.pid, 'SIGKILL'))`,
  ]);
  assert.ok(fs.existsSync(f), 'the killed listener left its socket file');
  return f;
}

test('serve: does not steal a live socket', async (t) => {
  const d = await daemon(t);
  const second = await serve({
    handle,
    sock: d.sock,
    idleMs: 60_000,
    log: () => {},
    exit: () => {},
  });
  assert.equal(second, null);
  const r = await search({ q: 'heap', slug: 'bench' }, { timeoutMs: 1500, cards, sock: d.sock });
  assert.equal(r.arm, 'semantic', 'the first daemon still answers');
});

test('serve: a stale socket (ECONNREFUSED) is unlinked and taken', async (t) => {
  const sock = staleSocket();
  assert.equal(await liveness(sock), 'refused');
  const d = await daemon(t, { sock });
  const r = await search({ q: 'heap', slug: 'bench' }, { timeoutMs: 1500, cards, sock: d.sock });
  assert.equal(r.arm, 'semantic');
});

test('serve: a socket that fails with anything but ECONNREFUSED is left alone', async (t) => {
  const sock = staleSocket();
  fs.chmodSync(sock, 0);
  t.after(() => fs.chmodSync(sock, 0o600));
  const state = await liveness(sock);
  if (state !== 'unknown') return t.skip(`connect gave ${state} here (root, or macOS)`);
  const d = await serve({ handle, sock, idleMs: 60_000, log: () => {}, exit: () => {} });
  assert.equal(d, null, 'the bind fails rather than deleting a file it cannot prove is stale');
  assert.ok(fs.existsSync(sock));
});

test('serve: evicts sibling daemons once it is listening', async (t) => {
  const dir = sockDir();
  let quit = false;
  await daemon(t, { sock: path.join(dir, 'search-other-model.sock'), onQuit: () => (quit = true) });
  await daemon(t, { sock: path.join(dir, 'search-test.sock') });
  assert.ok(quit, 'the leftover was told to QUIT');
});

test('serve: exits after idleMs with no connection', async () => {
  const sock = path.join(sockDir(), 'search-test.sock');
  /** @type {() => void} */
  let exited = () => {};
  const gone = new Promise((r) => (exited = () => r(null)));
  await serve({ handle, sock, idleMs: 50, log: () => {}, exit: exited });
  await gone;
  assert.ok(!fs.existsSync(sock));
});

test('evictableSockets: siblings only, never self, never strays', () => {
  const own = 'search-bge-m3.sock';
  const names = [
    own,
    'search-bge-small-en.sock', // another model's daemon
    'search-repo-a-bge-m3.sock', // per-slug names from before the rename
    'notes.db',
    'search-repo-d.sock.tmp',
  ];
  assert.deepEqual(evictableSockets(names, own).sort(), [
    'search-bge-small-en.sock',
    'search-repo-a-bge-m3.sock',
  ]);
  assert.deepEqual(evictableSockets([own], own), []);
});

test('socketPath is keyed by model under the state dir', () => {
  assert.equal(socketPath('m', '/s'), path.join('/s', 'run', 'search-m.sock'));
  assert.equal(socketPath(), path.join(home, 'run', 'search-bge-m3.sock'));
});
