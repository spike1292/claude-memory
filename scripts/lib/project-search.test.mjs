// Tests for scripts/lib/project-search.mjs: a store-built index and the real daemon over a fake
// embedder, so the model is never loaded.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-home-'));
process.env.CLAUDE_MEMORY_HOME = home;
delete process.env.MEMORY_SEMANTIC_MODEL;
// macOS caps a socket path at 104 bytes.
const sockDir = fs.mkdtempSync('/tmp/ps-');
test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(sockDir, { recursive: true, force: true });
});

const { cardBundle, fakeEmbedder, startDaemon, storeCards } = await import(
  './search-daemon-fixture.mjs'
);
const { searchProject } = await import('./project-search.mjs');

const CARDS = [
  {
    note: 'heap-cap',
    layer: 'Memory',
    text: 'heap-cap\nThe interpreter heap cap sits above the limit.',
  },
  { note: 'sourdough', layer: 'Memory', text: 'sourdough\nProof sourdough overnight.' },
];
storeCards('bench', CARDS);
const q = { q: 'interpreter heap cap', k: 5, slug: 'bench' };
const absent = path.join(sockDir, 'absent.sock');

test('semantic: a live daemon answers, with no reason', async (t) => {
  const embed = fakeEmbedder([[/heap/, [1]]]);
  const bundle = cardBundle('bench', CARDS, embed);
  const sock = path.join(sockDir, 'live.sock');
  const d = await startDaemon({ sock, embed, index: () => bundle });
  t.after(d.stop);
  const r = await searchProject(q, { timeoutMs: 2000, sock, spawn: () => assert.fail('spawned') });
  assert.equal(r.arm, 'semantic');
  assert.equal(r.reason, undefined);
  assert.equal(r.hits[0].note, 'heap-cap');
});

test('keyword: no daemon, spawn started: matches only, 4 decimals, server unavailable', async () => {
  const r = await searchProject(q, { timeoutMs: 200, sock: absent, spawn: () => true });
  assert.equal(r.arm, 'keyword');
  assert.equal(r.reason, 'search server unavailable');
  assert.deepEqual(
    r.hits.map((h) => h.note),
    ['heap-cap'],
  );
  assert.equal(r.hits[0].score, +r.hits[0].score.toFixed(4));
});

test('keyword: no daemon, spawn failed: could not start', async () => {
  const r = await searchProject(q, { timeoutMs: 200, sock: absent, spawn: () => false });
  assert.equal(r.reason, 'could not start search server');
  assert.equal(r.hits[0].note, 'heap-cap');
});

test('refused: a current daemon that refuses still yields keyword hits, with its error as reason', async (t) => {
  const sock = path.join(sockDir, 'refuse.sock');
  const d = await startDaemon({
    sock,
    index: (slug) => {
      throw new Error(`no index for ${slug} — run --index first`);
    },
  });
  t.after(d.stop);
  const r = await searchProject(q, { timeoutMs: 2000, sock, spawn: () => assert.fail('spawned') });
  assert.equal(r.arm, 'keyword');
  assert.match(String(r.reason), /^search server refused: no index for bench/);
  assert.equal(r.hits[0].note, 'heap-cap');
});
