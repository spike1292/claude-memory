// Run: node --test scripts/vault-post-commit.test.mjs
// The 2026-12-03 failure: a pull died halfway and left .git/rebase-merge/autostash alone, after
// which every pull and `rebase --abort` failed, silently, for 7 days.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HOOK = fileURLToPath(new URL('./vault-post-commit.sh', import.meta.url));
const DOCTOR = fileURLToPath(new URL('./doctor.sh', import.meta.url));

test('hook clears a stale rebase-merge, keeps the autostash, pushes and logs; doctor fails on it', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const vault = path.join(tmp, 'vault');
  const remote = path.join(tmp, 'remote.git');
  const state = path.join(tmp, 'state');
  fs.mkdirSync(path.join(tmp, 'home', '.claude'), { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(tmp, 'home'),
    CLAUDE_VAULT: vault,
    CLAUDE_MEMORY_HOME: state,
  };
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    ).trim();
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
    fs.mkdirSync(vault);
    git(vault, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(vault, 'a.md'), 'one\n');
    git(vault, 'add', 'a.md');
    git(vault, 'commit', '-q', '-m', 'base');
    git(vault, 'remote', 'add', 'origin', remote);
    git(vault, 'push', '-q', '-u', 'origin', 'main');

    fs.writeFileSync(path.join(vault, 'a.md'), 'dirty\n');
    const stash = git(vault, 'stash', 'create');
    git(vault, 'checkout', '-q', 'a.md');
    fs.writeFileSync(path.join(vault, 'b.md'), 'two\n');
    git(vault, 'add', 'b.md');
    git(vault, 'commit', '-q', '-m', 'local');

    const stale = path.join(vault, '.git', 'rebase-merge');
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, 'autostash'), stash + '\n');

    const doctor = () => execFileSync('bash', [DOCTOR], { env, encoding: 'utf8' });
    assert.match(doctor(), /FAIL vault git: stale rebase-merge folder/);

    // git itself refuses to pull while the folder is there — the symptom this hook must cure.
    assert.throws(() => git(vault, 'pull', '-q', '--rebase', 'origin', 'main'));
    assert.ok(fs.existsSync(stale));

    execFileSync('sh', [HOOK], { cwd: vault, env: { ...env, VAULT_SYNC_FG: '1' } });

    assert.ok(!fs.existsSync(stale), 'stale folder removed');
    const kept = git(vault, 'for-each-ref', '--format=%(objectname)', 'refs/keep/');
    assert.strictEqual(kept, stash, 'autostash saved under refs/keep/autostash-*');
    assert.match(git(vault, 'for-each-ref', 'refs/keep/'), /refs\/keep\/autostash-\d{4}-\d\d-\d\d/);
    assert.strictEqual(git(remote, 'log', '-1', '--format=%s', 'main'), 'local', 'pushed');
    const log = fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8');
    assert.match(log, /^\d{4}-\d\d-\d\dT[\d:+-]+ cleared stale .*rebase-merge/m);
    assert.doesNotMatch(doctor(), /FAIL vault git/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hook logs a failed pull with a timestamp instead of discarding it', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const state = path.join(tmp, 'state');
  const env = { PATH: process.env.PATH, HOME: tmp, CLAUDE_MEMORY_HOME: state, VAULT_SYNC_FG: '1' };
  try {
    const run = (/** @type {string[]} */ ...a) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: tmp, env });
    run('init', '-q', '-b', 'main');
    run('remote', 'add', 'origin', path.join(tmp, 'nowhere.git'));
    assert.throws(() => execFileSync('sh', [HOOK], { cwd: tmp, env, stdio: 'pipe' }));
    const log = fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8');
    assert.match(log, /^\d{4}-\d\d-\d\dT\S+ git pull .*\n/m);
    assert.match(log, /failed \(exit \d+\): git push/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A stub `flock` on PATH, so the wiring is tested on machines (macOS) that have no real one.
test('hook skips quietly when flock says the sync lock is held', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const state = path.join(tmp, 'state');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'flock'), '#!/bin/sh\n[ "$1" = -n ] && exit 1\nexit 0\n', {
    mode: 0o755,
  });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: tmp,
    CLAUDE_MEMORY_HOME: state,
    VAULT_SYNC_FG: '1',
  };
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmp, env });
    execFileSync('sh', [HOOK], { cwd: tmp, env });
    const log = fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8');
    assert.match(log, /skipped: .*vault-sync\.lock is held/);
    assert.doesNotMatch(log, /git pull|git push/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hook refuses to push while paths are unmerged', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const state = path.join(tmp, 'state');
  const env = { PATH: process.env.PATH, HOME: tmp, CLAUDE_MEMORY_HOME: state };
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...a) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  try {
    const remote = path.join(tmp, 'remote.git');
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
    for (const d of [a, b]) fs.mkdirSync(d);
    git(a, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(a, 'n.md'), 'base\n');
    git(a, 'add', 'n.md');
    git(a, 'commit', '-q', '-m', 'base');
    git(a, 'remote', 'add', 'origin', remote);
    git(a, 'push', '-q', '-u', 'origin', 'main');
    git(b, 'clone', '-q', remote, '.');
    fs.writeFileSync(path.join(b, 'n.md'), 'from b\n');
    git(b, 'commit', '-qam', 'b');
    git(b, 'push', '-q');
    fs.writeFileSync(path.join(a, 'n.md'), 'from a\n');
    git(a, 'commit', '-qam', 'a');
    git(a, 'fetch', '-q');
    assert.throws(() => git(a, 'merge', 'origin/main'), 'setup: the merge must conflict');
    assert.throws(() =>
      execFileSync('sh', [HOOK], { cwd: a, env: { ...env, VAULT_SYNC_FG: '1' }, stdio: 'pipe' }),
    );
    assert.ok(git(a, 'ls-files', '-u'), 'setup must leave an unmerged path');
    assert.match(
      fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8'),
      /not pushing: unmerged paths/,
    );
    assert.notStrictEqual(git(remote, 'log', '-1', '--format=%s', 'main'), 'a');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
