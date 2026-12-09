// Tests for scripts/lib/index-store.mjs. Real SQLite in a temp CLAUDE_MEMORY_HOME; never the real one.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CARD } from './lexical.mjs';
import { MODELS } from './models.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-store-'));
process.env.CLAUDE_MEMORY_HOME = root;
delete process.env.MEMORY_SEMANTIC_MODEL;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const store = await import('./index-store.mjs');
const KEY = 'bge-small-en';
const { id: MODEL, dim: DIM } = MODELS[KEY];

/** @param {number} axis */
const unit = (axis) => {
  const v = new Float32Array(DIM);
  v[axis] = 1;
  return v;
};

/** @param {string} slug @param {{ model?: string }} [o] */
function build(slug, { model = KEY } = {}) {
  const w = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex(slug, { model, write: true })
  );
  w.setModel();
  w.replaceFile('/v/a.md', [
    {
      note: 'a',
      layer: 'Patterns',
      heading: CARD,
      text: 'card a',
      vec: unit(0),
      mtime: 5,
      hash: 'h',
    },
    {
      note: 'a',
      layer: 'Patterns',
      heading: 'Body',
      text: 'body a',
      vec: unit(1),
      mtime: 5,
      hash: 'h',
    },
  ]);
  w.replaceFile('/v/b.md', [
    {
      note: 'b',
      layer: 'Insights',
      heading: CARD,
      text: 'card b',
      vec: unit(2),
      mtime: 7,
      hash: 'k',
    },
  ]);
  w.close();
}

test('rows written through the writer read back through vectors() and cards()', () => {
  build('round');
  const idx = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('round', { model: KEY })
  );
  assert.equal(idx.storedModel, MODEL);
  assert.equal(idx.schemaStale, false);
  const vecs = idx.vectors();
  assert.equal(vecs.length, 3);
  const body = vecs.find((r) => r.heading === 'Body');
  assert.ok(body?.vec instanceof Float32Array);
  assert.deepEqual(Array.from(body.vec), Array.from(unit(1)));
  assert.equal(body.file, '/v/a.md');
  assert.equal(body.mtime, 5);
  assert.deepEqual(
    idx.vectors({ cardsOnly: true }).map((r) => r.note),
    ['a', 'b'],
  );
  assert.deepEqual(idx.cards(), [
    { note: 'a', layer: 'Patterns', file: '/v/a.md', text: 'card a' },
    { note: 'b', layer: 'Insights', file: '/v/b.md', text: 'card b' },
  ]);
  assert.deepEqual(idx.counts(), { chunks: 3, notes: 2 });
  assert.deepEqual(idx.notes().sort(), ['a', 'b']);
  assert.deepEqual(store.indexedSlugs(KEY), ['round']);
  assert.equal(store.isIndexedSlug('round', KEY), true);
  assert.equal(store.isIndexedSlug('..', KEY), false);
});

test('the writer replaces, deletes, restamps and clears by file', () => {
  build('writer');
  const w = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('writer', { model: KEY, write: true })
  );
  assert.deepEqual(Object.fromEntries(w.fileStamps()), {
    '/v/a.md': { file: '/v/a.md', mtime: 5, hash: 'h' },
    '/v/b.md': { file: '/v/b.md', mtime: 7, hash: 'k' },
  });
  w.replaceFile('/v/a.md', [
    { note: 'a', layer: 'Patterns', heading: CARD, text: 'new', vec: unit(3), mtime: 9, hash: 'z' },
  ]);
  w.deleteFile('/v/b.md');
  w.stampFiles([{ file: '/v/a.md', mtime: 11, hash: 'y' }]);
  assert.deepEqual(w.cards(), [{ note: 'a', layer: 'Patterns', file: '/v/a.md', text: 'new' }]);
  assert.deepEqual(w.fileStamps().get('/v/a.md'), { file: '/v/a.md', mtime: 11, hash: 'y' });
  w.clear();
  assert.deepEqual(w.counts(), { chunks: 0, notes: 0 });
  w.close();
});

test('vectors() refuses another model, cards() still answers', () => {
  build('other', { model: KEY });
  // Same file, read as if another model's profile were active: the stored id no longer matches.
  fs.copyFileSync(store.indexPath('other', KEY), store.indexPath('other', 'e5-multi'));
  const idx = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('other', { model: 'e5-multi' })
  );
  assert.throws(() => idx.vectors(), /built with .*bge-small-en.* run --index/);
  assert.equal(idx.cards().length, 2);
  assert.deepEqual(idx.counts(), { chunks: 3, notes: 2 });
});

test('vectors() refuses a vector of the wrong width, cards() still answers', () => {
  build('wide');
  const d = new DatabaseSync(store.indexPath('wide', KEY));
  d.prepare('UPDATE chunks SET vec = ? WHERE note = ?').run(new Uint8Array(8), 'b');
  d.close();
  const idx = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('wide', { model: KEY })
  );
  assert.throws(() => idx.vectors(), /1\/3 vectors are 8 bytes, expected 1536/);
  assert.equal(idx.cards().length, 2);
});

test('checkVectorWidth names a missing vector instead of dying on a TypeError', () => {
  assert.throws(() => store.checkVectorWidth([{}], 4, 'probe'), /1\/1 vectors are missing bytes/);
  assert.doesNotThrow(() => store.checkVectorWidth([{ vec: new Float32Array(4) }], 4));
});

test('schemaStale on a pre-hash table, and reading does not ALTER it', () => {
  const file = store.indexPath('old', KEY);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec(`CREATE TABLE chunks (id INTEGER PRIMARY KEY, note TEXT, layer TEXT, file TEXT,
    mtime INTEGER, heading TEXT, text TEXT, vec BLOB)`);
  d.close();
  const before = fs.readFileSync(file);
  const idx = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('old', { model: KEY })
  );
  assert.equal(idx.schemaStale, true);
  assert.deepEqual(idx.cards(), []);
  assert.deepEqual(idx.vectors(), []);
  assert.deepEqual(fs.readFileSync(file), before, 'a read open altered the file');

  const w = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('old', { model: KEY, write: true })
  );
  assert.equal(w.schemaStale, true, 'opening for write is not the migration either');
  w.addHashColumn();
  w.close();
  assert.equal(store.openIndex('old', { model: KEY })?.schemaStale, false);
});

test('opening a missing index for read returns null and creates nothing', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'index-store-empty-'));
  const prev = process.env.CLAUDE_MEMORY_HOME;
  process.env.CLAUDE_MEMORY_HOME = path.join(fresh, 'home');
  try {
    assert.equal(store.openIndex('nope', { model: KEY }), null);
    assert.deepEqual(store.indexedSlugs(KEY), []);
    assert.equal(fs.existsSync(path.join(fresh, 'home')), false);
  } finally {
    process.env.CLAUDE_MEMORY_HOME = prev;
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test('a WAL-mode index is refused when sidecars are not allowed, and left untouched', () => {
  build('wal');
  const file = store.indexPath('wal', KEY);
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL');
  d.close();
  const before = fs.readFileSync(file);
  assert.throws(() => store.openIndex('wal', { model: KEY, noSidecars: true }), /WAL-mode index/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.ok(!fs.existsSync(file + '-wal') && !fs.existsSync(file + '-shm'));
});

test('parseIndexName splits on the KNOWN model, not on the last dash', () => {
  const keys = Object.keys(MODELS);
  assert.deepEqual(store.parseIndexName('semantic-github.com-a-b-bge-m3.db', keys), {
    slug: 'github.com-a-b',
    model: 'bge-m3',
  });
  assert.deepEqual(store.parseIndexName('semantic-bench-bge-small-en.db', keys), {
    slug: 'bench',
    model: 'bge-small-en',
  });
  assert.equal(store.parseIndexName('semantic-bench-unknown.db', keys), null);
  assert.equal(store.parseIndexName('not-an-index.db', keys), null);
});
