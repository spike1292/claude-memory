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

const { execFileSync } = await import('node:child_process');
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

/** A git vault with one committed note per top-level folder. @param {import('node:test').TestContext} t */
function gitVault(t) {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-git-'));
  t.after(() => fs.rmSync(v, { recursive: true, force: true }));
  const git = (/** @type {string[]} */ ...a) =>
    execFileSync('git', ['-C', v, ...a], { stdio: 'pipe', env: GIT_ENV });
  git('init', '-q');
  for (const rel of ['Insights/p/Patterns/a.md', 'Memory/p/b.md']) {
    fs.mkdirSync(path.dirname(path.join(v, rel)), { recursive: true });
    fs.writeFileSync(path.join(v, rel), 'x\n');
  }
  git('add', '--', 'Insights', 'Memory');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  /** @param {string} rel @param {number} ageSeconds */
  const put = (rel, ageSeconds) => {
    const f = path.join(v, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'y\n');
    const at = wall - ageSeconds;
    fs.utimesSync(f, at, at);
  };
  const vaultRows = () =>
    checkRows({ vault: v, slug: 'x', state: home, model, now: wall }).filter((r) =>
      r.startsWith('vault\t'),
    );
  return { v, put, vaultRows };
}

const DAY = 24 * 3600;
// The fixed `now` above predates any mtime these files can have.
const wall = Math.floor(Date.now() / 1000);

test('vault git: a clean vault or a fresh untracked note warns nothing (#289)', (t) => {
  const { put, vaultRows } = gitVault(t);
  assert.deepEqual(vaultRows(), []);
  put('Insights/p/Patterns/new.md', 3600);
  put('.trash/pruned-x/old.md', 3 * DAY);
  put('Logs/p/notes.txt', 3 * DAY);
  assert.deepEqual(vaultRows(), []);
});

test('vault git: an old untracked note or a deleted tracked one warns, counted per folder (#289)', (t) => {
  const { v, put, vaultRows } = gitVault(t);
  put('Insights/p/Mistakes/old.md', 2 * DAY);
  put('Insights/p/Patterns/old2.md', 2 * DAY);
  fs.rmSync(path.join(v, 'Memory/p/b.md'));
  const out = vaultRows();
  assert.equal(out.length, 1);
  assert.match(
    out[0],
    /^vault\twarn\t3 uncommitted vault note change\(s\): Insights 2, Memory 1\t.*Commit.*restore/,
  );
});

test('vault git: only a deleted tracked note warns too (#289)', (t) => {
  const { v, vaultRows } = gitVault(t);
  fs.rmSync(path.join(v, 'Insights/p/Patterns/a.md'));
  assert.match(vaultRows().join(), /1 uncommitted vault note change\(s\): Insights 1/);
});

test('vault git: a vault that is not a repo root warns nothing (#289)', () => {
  assert.deepEqual(
    checkRows({ vault, slug: 'x', state: home, model, now }).filter((r) => r.startsWith('vault\t')),
    [],
  );
});
