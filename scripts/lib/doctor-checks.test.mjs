// Tests for scripts/lib/doctor-checks.mjs: a real index store and lock file in a temp home.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-home-'));
const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-vault-'));
process.env.CLAUDE_MEMORY_HOME = home;
delete process.env.MEMORY_SEMANTIC_MODEL;
test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(vault, { recursive: true, force: true });
});

const { openIndex } = await import('./index-store.mjs');
const { activeModel } = await import('./model-default.mjs');
const { MODELS } = await import('./models.mjs');
const { LOCK_MAX_SECONDS } = await import('../../hooks/lib/graph-staleness-check.mjs');
const { checkRows } = await import('./doctor-checks.mjs');

const model = activeModel();
const now = 10_000;
/** @param {string} slug @param {(pid: number) => boolean} [alive] */
const rows = (slug, alive = (pid) => pid === 42) =>
  checkRows({ vault, slug, state: home, model, now, alive });

const lockFile = path.join(home, 'run', 'graphgen.lock');
/** @param {string | null} text @param {(pid: number) => boolean} [alive] */
const lockRows = (text, alive) => {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (text === null) fs.rmSync(lockFile, { force: true });
  else fs.writeFileSync(lockFile, text);
  return rows('nolock', alive).filter((r) => r.includes('graph'));
};

test('graphgen lock: none, live in window, live past window, dead pid, cut short', () => {
  assert.deepEqual(lockRows(null), []);
  assert.deepEqual(lockRows(`42 ${now - 5}\n`), [
    'index\tok\tgraph re-index running (pid 42, 5s) — other sessions will not start a second one',
  ]);
  assert.match(lockRows(`42 ${now - LOCK_MAX_SECONDS}\n`).join(), /past the 3600s window/);
  assert.match(lockRows(`7 ${now - 5}\n`).join(), /its owner is gone/);
  for (const cut of ['123', '0 9999', 'abc 9999', '42 x'])
    assert.match(lockRows(cut, () => true).join(), /its owner is gone/, cut);
  lockRows(null);
});

test('index: none, empty, N chunks', () => {
  const index = (/** @type {string} */ slug) => rows(slug).filter((r) => r.includes('index'));
  assert.match(index('noindex').join(), /warn\tno index for this project/);
  openIndex('empty', { model, write: true })?.close();
  assert.match(index('empty').join(), /warn\tindex is empty/);
  const w = /** @type {import('./index-store.mjs').Index} */ (
    openIndex('full', { model, write: true })
  );
  const vec = new Float32Array(MODELS[model].dim);
  w.replaceFile('/n.md', [
    { note: 'n', layer: 'Memory', heading: 'h', text: 't', vec, mtime: 1, hash: null },
  ]);
  w.close();
  assert.match(index('full').join(), /ok\tindex has 1 chunks/);
});

test('a check that throws gives one fail row naming it, and the rest still run', () => {
  const out = checkRows({
    vault: /** @type {any} */ (undefined),
    slug: 'x',
    state: home,
    model,
    now,
  });
  assert.match(out.join('\n'), /^auto-memory\tfail\tMEMORY\.md cap check threw: /m);
  assert.match(out.join('\n'), /^index\twarn\tno index for this project/m);
});
