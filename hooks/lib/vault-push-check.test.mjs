// Run: node --test hooks/lib/vault-push-check.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pushWarning, DRIFT_LIMIT } from './vault-push-check.mjs';

/** A vault clone of a bare remote, with `git` bound to it. */
function world() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'push-check-')));
  const vault = path.join(tmp, 'vault');
  const remote = path.join(tmp, 'remote.git');
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  fs.mkdirSync(vault);
  git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
  git(vault, 'init', '-q', '-b', 'main');
  git(vault, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(vault, 'remote', 'add', 'origin', remote);
  git(vault, 'push', '-q', '-u', 'origin', 'main');
  /** @param {string} cwd @param {number} n */
  const commits = (cwd, n) => {
    for (let i = 0; i < n; i++)
      git(cwd, 'commit', '-q', '--allow-empty', '-m', `${path.basename(cwd)} ${i}`);
  };
  return { tmp, vault, remote, git, commits };
}

test('pushWarning: silent when level, ahead under the limit, not a repo, or no upstream', (t) => {
  const w = world();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  assert.equal(pushWarning(w.vault), '', 'level');
  w.commits(w.vault, DRIFT_LIMIT - 1);
  assert.equal(pushWarning(w.vault), '', 'ahead, under the limit');
  const plain = path.join(w.tmp, 'plain');
  fs.mkdirSync(plain);
  assert.equal(pushWarning(plain), '', 'not a git repo');
  const nested = path.join(w.vault, 'sub');
  fs.mkdirSync(nested);
  assert.equal(pushWarning(nested), '', 'a folder inside a repo is not a git-backed vault');
  w.git(w.vault, 'branch', '--unset-upstream');
  assert.equal(pushWarning(w.vault), '', 'no upstream');
  assert.equal(pushWarning(path.join(w.tmp, 'missing')), '', 'no vault at all');
});

test('pushWarning: one line when diverged, even by one commit', (t) => {
  const w = world();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  w.commits(w.vault, 1);
  const other = path.join(w.tmp, 'other');
  w.git(w.tmp, 'clone', '-q', w.remote, other);
  w.commits(other, 2);
  w.git(other, 'push', '-q');
  assert.equal(pushWarning(w.vault), '', 'no network call: the unfetched remote is not seen');
  w.git(w.vault, 'fetch', '-q');
  const line = pushWarning(w.vault);
  assert.match(line, /^vault sync failing: 1 ahead, 2 behind upstream/);
  assert.match(line, /logs\/vault-sync\.log/);
  assert.doesNotMatch(line, /\n/, 'one line');
});

test('pushWarning: one line when ahead by the limit', (t) => {
  const w = world();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  w.commits(w.vault, DRIFT_LIMIT);
  assert.match(
    pushWarning(w.vault),
    new RegExp(`^vault sync failing: ${DRIFT_LIMIT} ahead, 0 behind`),
  );
});

test('pushWarning: one line when behind by the limit, since nothing is pulling either', (t) => {
  const w = world();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const other = path.join(w.tmp, 'other');
  w.git(w.tmp, 'clone', '-q', w.remote, other);
  w.commits(other, DRIFT_LIMIT - 1);
  w.git(other, 'push', '-q');
  w.git(w.vault, 'fetch', '-q');
  assert.equal(pushWarning(w.vault), '', 'under the limit');
  w.commits(other, 1);
  w.git(other, 'push', '-q');
  w.git(w.vault, 'fetch', '-q');
  assert.match(
    pushWarning(w.vault),
    new RegExp(`^vault sync failing: 0 ahead, ${DRIFT_LIMIT} behind`),
  );
});
