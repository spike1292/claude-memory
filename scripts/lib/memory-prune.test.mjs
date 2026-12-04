import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePruneArgs, prune } from './memory-prune.mjs';

function fixture() {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-prune-'));
  const logs = path.join(vault, 'Logs', 'proj');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, '2020-01-01-old.md'), 'x');
  fs.writeFileSync(path.join(logs, `${new Date().toISOString().slice(0, 10)}-new.md`), 'x');
  return { vault, logs };
}

/** @param {string} vault */
function deps(vault) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[][]} */
  const runs = [];
  return {
    lines,
    runs,
    deps: {
      vault,
      days: 90,
      run: (/** @type {string[]} */ args) => {
        runs.push(args);
        if (args[0] === '--index') return { code: 0, out: 'indexed 3 notes\n' };
        if (args[0] === '--dupes')
          return { code: 0, out: 'dupe\t0.812\tPatterns\ta\tPatterns\tb\n' };
        return { code: 0, out: '' };
      },
      print: (/** @type {string} */ l) => lines.push(l),
    },
  };
}

test('dry run moves nothing, skips the index, still lists duplicates', () => {
  const { vault, logs } = fixture();
  const d = deps(vault);
  assert.equal(prune({ slug: 'proj', dryRun: true }, d.deps), 0);
  assert.ok(fs.existsSync(path.join(logs, '2020-01-01-old.md')));
  assert.ok(!fs.existsSync(path.join(logs, 'Archive')));
  assert.deepEqual(d.lines, [
    `logs\twould archive 1\t${logs}`,
    'log\twould archive\t2020-01-01-old.md',
    'index\tskip\tdry run',
    'dupe\t0.812\tPatterns\ta\tPatterns\tb',
  ]);
  assert.deepEqual(d.runs, [
    ['--dupes', '--tsv', '--slug', 'proj'],
    ['--cross-dupes', '--tsv', '--slug', 'proj'],
  ]);
});

test('a real run archives, re-indexes, then lists duplicates', () => {
  const { vault, logs } = fixture();
  const d = deps(vault);
  assert.equal(prune({ slug: 'proj', dryRun: false }, d.deps), 0);
  assert.ok(fs.existsSync(path.join(logs, 'Archive', '2020-01-01-old.md')));
  assert.equal(d.lines[2], 'index\tok\tindexed 3 notes');
  assert.deepEqual(d.runs[0], ['--index', '--slug', 'proj']);
  assert.equal(d.lines.filter((l) => l.startsWith('dupe\t')).length, 1);
});

test('a failed dupe scan exits 1', () => {
  const { vault } = fixture();
  const d = deps(vault);
  d.deps.run = () => ({ code: 1, out: 'no index for proj — run --index first' });
  assert.equal(prune({ slug: 'proj', dryRun: true }, d.deps), 1);
  assert.match(d.lines.at(-1) ?? '', /^dupes\tFAIL\tno index/);
});

test('no logs dir is a skip, not a failure', () => {
  const d = deps('/nonexistent');
  assert.equal(prune({ slug: 'proj', dryRun: true }, d.deps), 0);
  assert.match(d.lines[0], /^logs\tskip/);
});

test('parsePruneArgs', () => {
  assert.deepEqual(parsePruneArgs(['--slug', 'k', '--dry-run']), { slug: 'k', dryRun: true });
  assert.ok('error' in parsePruneArgs(['--slug']));
  assert.ok('error' in parsePruneArgs(['/some/logs']));
});

test('prune rejects traversal and symlinked log destinations', () => {
  const { vault, logs } = fixture();
  const d = deps(vault);
  assert.equal(prune({ slug: '../Insights', dryRun: false }, d.deps), 1);
  fs.symlinkSync(vault, path.join(logs, 'Archive'));
  assert.equal(prune({ slug: 'proj', dryRun: false }, d.deps), 1);
  assert.ok(fs.existsSync(path.join(logs, '2020-01-01-old.md')));
  assert.deepEqual(d.runs, []);
});
