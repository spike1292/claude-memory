// Tests for scripts/lib/index-refresh.mjs: a real index store in a temp home and a fake embed.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ir-home-'));
const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'ir-notes-'));
process.env.CLAUDE_MEMORY_HOME = home;
delete process.env.MEMORY_SEMANTIC_MODEL;
test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(notes, { recursive: true, force: true });
});

const { openIndex, indexPath } = await import('./index-store.mjs');
const { fakeEmbedder } = await import('./search-daemon-fixture.mjs');
const { refreshIndex } = await import('./index-refresh.mjs');

let n = 0;
function setup() {
  const slug = `p${++n}`;
  const dir = path.join(notes, slug);
  fs.mkdirSync(dir);
  const index = /** @type {import('./index-store.mjs').Index} */ (openIndex(slug, { write: true }));
  const fake = fakeEmbedder();
  const calls = /** @type {string[][]} */ ([]);
  /** @param {readonly string[]} texts */
  const embed = async (texts) => {
    calls.push([...texts]);
    return texts.map((t) => fake.vector(t));
  };
  /** @param {string} note @param {string} body @param {number} [mtime] */
  const write = (note, body, mtime = 1000) => {
    const full = path.join(dir, `${note}.md`);
    fs.writeFileSync(full, `# ${note}\n\n${body}\n`);
    return { full, layer: 'Memory', note, mtime };
  };
  const run = (/** @type {any[]} */ files, rebuild = false) =>
    refreshIndex({ files, index, embed, rebuild });
  return { slug, index, calls, write, run };
}

test('first run embeds every chunk, one text per embed call', async () => {
  const { index, calls, write, run } = setup();
  const plan = await run([write('a', 'alpha'), write('b', 'beta')]);
  assert.equal(plan.stale, 2);
  assert.equal(calls.length, plan.chunks);
  assert.ok(calls.every((c) => c.length === 1));
  assert.equal(index.counts().chunks, plan.chunks);
});

test('same mtime: the file is not read', async () => {
  const { write, run, calls } = setup();
  const a = write('a', 'alpha');
  await run([a]);
  calls.length = 0;
  fs.rmSync(a.full);
  const plan = await run([a]);
  assert.deepEqual([plan.stale, plan.touched, calls.length], [0, 0, 0]);
});

test('only the mtime moved: touched, not embedded, and stamped', async () => {
  const { write, run, calls, index } = setup();
  await run([write('a', 'alpha')]);
  calls.length = 0;
  const plan = await run([write('a', 'alpha', 2000)]);
  assert.deepEqual([plan.stale, plan.touched, calls.length], [0, 1, 0]);
  assert.equal([...index.fileStamps().values()][0].mtime, 2000);
});

test('changed content is embedded again', async () => {
  const { write, run, calls } = setup();
  await run([write('a', 'alpha')]);
  calls.length = 0;
  const plan = await run([write('a', 'gamma', 2000)]);
  assert.equal(plan.stale, 1);
  assert.ok(calls.flat().some((t) => t.includes('gamma')));
});

test('a deleted note loses its rows', async () => {
  const { write, run, index } = setup();
  const a = write('a', 'alpha');
  await run([a, write('b', 'beta')]);
  const plan = await run([a]);
  assert.equal(plan.dropped, 1);
  assert.deepEqual(index.notes(), ['a']);
});

test('a NULL hash is filled without embedding', async () => {
  const { write, run, calls, index } = setup();
  const a = write('a', 'alpha');
  index.setModel();
  index.replaceFile(a.full, [
    {
      note: 'a',
      layer: 'Memory',
      heading: '(card)',
      text: 'a',
      vec: await embedOne(),
      mtime: 1000,
      hash: null,
    },
  ]);
  const plan = await run([a]);
  assert.deepEqual([plan.backfilled, plan.stale, calls.length], [1, 0, 0]);
  assert.notEqual(index.fileStamps().get(a.full)?.hash, null);
});

test('another stored model clears the index and re-embeds', async () => {
  const { slug, write, run, calls, index } = setup();
  const a = write('a', 'alpha');
  await run([a]);
  const db = new DatabaseSync(indexPath(slug));
  db.prepare("UPDATE meta SET value = 'other/model' WHERE key = 'model'").run();
  db.close();
  calls.length = 0;
  const plan = await run([a]);
  assert.deepEqual([plan.rebuilt, plan.previousModel, plan.stale], ['model', 'other/model', 1]);
  assert.ok(calls.length > 0);
  assert.notEqual(index.storedModel, 'other/model');
});

test('--rebuild re-embeds an index that is current', async () => {
  const { write, run } = setup();
  const a = write('a', 'alpha');
  await run([a]);
  const plan = await run([a], true);
  assert.deepEqual([plan.rebuilt, plan.stale], ['flag', 1]);
});

async function embedOne() {
  return fakeEmbedder().vector('a');
}
