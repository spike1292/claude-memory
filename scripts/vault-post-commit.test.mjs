// Run: node --test scripts/vault-post-commit.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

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
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(stale, old, old);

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
  fs.writeFileSync(
    path.join(bin, 'flock'),
    '#!/bin/sh\nls -l /dev/fd/9 > "$STUB_REC" 2>&1\n[ -f .git/vault-sync.lock ] && echo lockfile-exists >> "$STUB_REC"\n[ "$1" = -n ] && exit 1\nexit 0\n',
    {
      mode: 0o755,
    },
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: tmp,
    CLAUDE_MEMORY_HOME: state,
    VAULT_SYNC_FG: '1',
    STUB_REC: path.join(tmp, 'rec'),
  };
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmp, env });
    execFileSync('sh', [HOOK], { cwd: tmp, env });
    const rec = fs.readFileSync(path.join(tmp, 'rec'), 'utf8');
    assert.match(
      rec,
      /lockfile-exists/,
      'the lock is .git/vault-sync.lock, opened before flock runs',
    );
    assert.ok(fs.existsSync(path.join(tmp, '.git', 'vault-sync.lock')));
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

const HAS_FLOCK = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v flock'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

/** A bare repo plus a clone with one local commit; returns what a hook test needs. */
function vaultWithLocalCommit() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const state = path.join(tmp, 'state');
  const remote = path.join(tmp, 'remote.git');
  const vault = path.join(tmp, 'vault');
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    CLAUDE_MEMORY_HOME: state,
    VAULT_SYNC_FG: '1',
  };
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...a) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  fs.mkdirSync(vault);
  git(vault, 'init', '-q', '-b', 'main');
  git(vault, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(vault, 'remote', 'add', 'origin', remote);
  git(vault, 'push', '-q', '-u', 'origin', 'main');
  git(vault, 'commit', '-q', '--allow-empty', '-m', 'local');
  const log = () => {
    try {
      return fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8');
    } catch {
      return '';
    }
  };
  return { tmp, vault, remote, env, git, log };
}

test('hook leaves a rebase-apply and any non-autostash rebase-merge alone and skips the sync', () => {
  const w = vaultWithLocalCommit();
  try {
    for (const [name, files] of [
      ['rebase-apply', []],
      ['rebase-merge', ['git-rebase-todo']],
      ['rebase-merge', ['head-name', 'autostash']],
    ]) {
      const dir = path.join(w.vault, '.git', name);
      fs.mkdirSync(dir);
      for (const f of files) fs.writeFileSync(path.join(dir, f), 'x\n');
      execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
      assert.ok(fs.existsSync(dir), `${name} ${files} must survive`);
      assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'base', 'no push');
      fs.rmSync(dir, { recursive: true });
    }
    assert.match(w.log(), /skipped: a rebase or am is in progress/);
    assert.doesNotMatch(w.log(), /rebase --abort|git pull/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('hook keeps the stale folder and skips when the autostash cannot be saved', () => {
  const w = vaultWithLocalCommit();
  try {
    const dir = path.join(w.vault, '.git', 'rebase-merge');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'autostash'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(dir, old, old);
    assert.throws(() => execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env, stdio: 'pipe' }));
    assert.ok(fs.existsSync(dir), 'folder kept');
    assert.match(w.log(), /skipped: stale .* could not be saved/);
    assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'base');
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('doctor reports rebase-apply as in progress, with no delete advice', () => {
  const w = vaultWithLocalCommit();
  try {
    fs.mkdirSync(path.join(w.vault, '.git', 'rebase-apply'));
    const out = execFileSync('bash', [DOCTOR], {
      env: { ...w.env, CLAUDE_VAULT: w.vault },
      encoding: 'utf8',
    });
    assert.match(out, /FAIL vault git: a rebase or am is in progress \(rebase-apply\)/);
    assert.doesNotMatch(out, /rm -rf [^\n]*rebase-apply/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('with the real flock, a held .git/vault-sync.lock makes the hook skip', (t) => {
  if (!HAS_FLOCK) return t.skip('no flock on PATH');
  const w = vaultWithLocalCommit();
  const holder = spawn('flock', [path.join(w.vault, '.git', 'vault-sync.lock'), 'sleep', '10'], {
    detached: true,
  });
  // flock's child (sleep) inherits the lock, so release it by killing the whole group.
  const release = () => {
    try {
      process.kill(-(/** @type {number} */ (holder.pid)));
    } catch {}
  };
  try {
    execFileSync('sleep', ['1']);
    execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
    assert.match(w.log(), /skipped: .*vault-sync\.lock is held/);
    assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'base', 'no push');
    release();
    execFileSync('sleep', ['0.5']);
    execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
    assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'local', 'lock free');
  } finally {
    release();
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('hook leaves a fresh autostash-only rebase-merge alone (a pull may be starting)', () => {
  const w = vaultWithLocalCommit();
  try {
    const dir = path.join(w.vault, '.git', 'rebase-merge');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'autostash'), 'x\n');
    execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
    assert.ok(fs.existsSync(dir));
    assert.match(w.log(), /skipped: a rebase or am is in progress/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('an offline pull logs one error, not a second one for rebase --abort', () => {
  const w = vaultWithLocalCommit();
  try {
    w.git(w.vault, 'remote', 'set-url', 'origin', path.join(w.tmp, 'gone.git'));
    assert.throws(() => execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env, stdio: 'pipe' }));
    assert.doesNotMatch(w.log(), /rebase --abort/);
    assert.match(w.log(), /failed \(exit \d+\): git pull/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});
