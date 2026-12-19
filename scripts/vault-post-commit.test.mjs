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

test('stale rebase-merge: hook skips and logs, doctor fails with the fix, nothing is deleted', () => {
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
    const out = doctor();
    assert.match(out, /FAIL vault git: rebase-merge folder found/);
    assert.match(out, /pgrep -x git/);
    assert.match(out, /hook now clears the autostash-only case/);

    execFileSync('sh', [HOOK], { cwd: vault, env: { ...env, VAULT_SYNC_FG: '1' } });

    assert.ok(fs.existsSync(path.join(stale, 'autostash')), 'nothing deleted');
    assert.strictEqual(git(vault, 'for-each-ref', 'refs/keep/'), '', 'no ref written');
    assert.strictEqual(git(remote, 'log', '-1', '--format=%s', 'main'), 'base', 'no push');
    const log = fs.readFileSync(path.join(state, 'logs', 'vault-sync.log'), 'utf8');
    assert.match(
      log,
      /^\d{4}-\d\d-\d\dT[\d:+-]+ rebase state found, not syncing; run \/memory:doctor/m,
    );
    assert.match(doctor(), /FAIL vault git: rebase-merge folder found/, 'still reported');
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

test('failed pull saves and clears an autostash-only rebase folder', () => {
  const w = vaultWithLocalCommit();
  const bin = path.join(w.tmp, 'bin');
  fs.mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = pull ]; then\n  d=$("${realGit}" rev-parse --git-path rebase-merge)\n  mkdir -p "$d"\n  printf '%s\\n' "$TEST_STASH" > "$d/autostash"\n  exit 128\nfi\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  const stash = w.git(w.vault, 'rev-parse', 'HEAD');
  try {
    const env = { ...w.env, PATH: `${bin}:${w.env.PATH}`, TEST_STASH: stash };
    execFileSync('sh', [HOOK], { cwd: w.vault, env });
    assert.ok(!fs.existsSync(path.join(w.vault, '.git', 'rebase-merge')));
    assert.strictEqual(
      w.git(w.vault, 'for-each-ref', '--format=%(objectname)', 'refs/keep/'),
      stash,
    );
    assert.match(
      w.log(),
      /cleared incomplete rebase state; saved autostash as refs\/keep\/autostash-/,
    );
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('invalid autostash and update-ref failure keep the folder and log', () => {
  for (const [label, stash] of /** @type {[string, string | null][]} */ ([
    ['invalid autostash', 'not-a-commit'],
    ['update-ref failure', null],
  ])) {
    const w = vaultWithLocalCommit();
    const bin = path.join(w.tmp, 'bin');
    fs.mkdirSync(bin);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = pull ]; then\n  d=$("${realGit}" rev-parse --git-path rebase-merge)\n  mkdir -p "$d"\n  printf '%s\\n' "$TEST_STASH" > "$d/autostash"\n  exit 128\nfi\nif [ "$1" = update-ref ]; then exit 1; fi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const validStash = w.git(w.vault, 'rev-parse', 'HEAD');
    try {
      execFileSync('sh', [HOOK], {
        cwd: w.vault,
        env: { ...w.env, PATH: `${bin}:${w.env.PATH}`, TEST_STASH: stash ?? validStash },
      });
      const dir = path.join(w.vault, '.git', 'rebase-merge');
      assert.ok(fs.existsSync(path.join(dir, 'autostash')), `${label}: folder kept`);
      assert.match(
        w.log(),
        label === 'invalid autostash' ? /invalid autostash/ : /failed .*update-ref/,
      );
    } finally {
      fs.rmSync(w.tmp, { recursive: true, force: true });
    }
  }
});

test('failed pull with head-name still runs rebase --abort', () => {
  const w = vaultWithLocalCommit();
  const bin = path.join(w.tmp, 'bin');
  fs.mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = pull ]; then\n  d=$("${realGit}" rev-parse --git-path rebase-merge)\n  mkdir -p "$d"; touch "$d/head-name"; exit 128\nfi\nif [ "$1" = rebase ] && [ "$2" = --abort ]; then echo abort-called >> "$ABORT_LOG"; echo abort >&2; exit 0; fi\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  try {
    const abortLog = path.join(w.tmp, 'abort.log');
    execFileSync('sh', [HOOK], {
      cwd: w.vault,
      env: { ...w.env, PATH: `${bin}:${w.env.PATH}`, ABORT_LOG: abortLog },
    });
    assert.match(fs.readFileSync(abortLog, 'utf8'), /abort-called/);
    assert.match(w.log(), /rebase --abort/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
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

test('hook skips the sync and deletes nothing for any rebase-apply or rebase-merge folder', () => {
  const w = vaultWithLocalCommit();
  try {
    for (const [name, files] of /** @type {[string, string[]][]} */ ([
      ['rebase-apply', []],
      ['rebase-merge', ['git-rebase-todo']],
      ['rebase-merge', ['head-name', 'autostash']],
    ])) {
      const dir = path.join(w.vault, '.git', name);
      fs.mkdirSync(dir);
      for (const f of files) fs.writeFileSync(path.join(dir, f), 'x\n');
      execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
      assert.ok(fs.existsSync(dir), `${name} ${files} must survive`);
      assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'base', 'no push');
      fs.rmSync(dir, { recursive: true });
    }
    assert.match(w.log(), /rebase state found, not syncing/);
    assert.doesNotMatch(w.log(), /rebase --abort|git pull/);
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('doctor reports rebase-apply and never deletes it', () => {
  const w = vaultWithLocalCommit();
  try {
    fs.mkdirSync(path.join(w.vault, '.git', 'rebase-apply'));
    const out = execFileSync('bash', [DOCTOR], {
      env: { ...w.env, CLAUDE_VAULT: w.vault },
      encoding: 'utf8',
    });
    assert.match(out, /FAIL vault git: rebase-apply folder found/);
    assert.ok(fs.existsSync(path.join(w.vault, '.git', 'rebase-apply')));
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

test('hook does nothing on a detached HEAD but log it', () => {
  const w = vaultWithLocalCommit();
  try {
    w.git(w.vault, 'checkout', '-q', '--detach');
    execFileSync('sh', [HOOK], { cwd: w.vault, env: w.env });
    assert.match(w.log(), /detached HEAD, not syncing/);
    assert.doesNotMatch(w.log(), /git pull|git push/);
    assert.strictEqual(w.git(w.remote, 'log', '-1', '--format=%s', 'main'), 'base', 'no push');
  } finally {
    fs.rmSync(w.tmp, { recursive: true, force: true });
  }
});

// #269: the README's `.gitattributes` lines, end to end through this hook. Both machines append to
// one note; without union the second pull conflicts, is aborted, and nothing pushes again.
test('union merge: two clones append to one note, both pushes land, both lines remain', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sync-')));
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    CLAUDE_MEMORY_HOME: path.join(tmp, 'state'),
    VAULT_SYNC_FG: '1',
    // The hook rebases, and a rebase commits: it needs an identity the isolated HOME lacks.
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...a) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...a], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  try {
    const remote = path.join(tmp, 'remote.git');
    const [a, b] = ['a', 'b'].map((d) => path.join(tmp, d));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
    fs.mkdirSync(a);
    git(a, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(a, '.gitattributes'), '*.md merge=union\n*.jsonl merge=union\n');
    fs.writeFileSync(path.join(a, 'n.md'), '---\nname: n\n---\n\n- base\n');
    git(a, 'add', '.gitattributes', 'n.md');
    git(a, 'commit', '-q', '-m', 'base');
    git(a, 'remote', 'add', 'origin', remote);
    git(a, 'push', '-q', '-u', 'origin', 'main');
    git(tmp, 'clone', '-q', remote, b);

    for (const [dir, line] of [
      [a, '- from a'],
      [b, '- from b'],
    ]) {
      fs.appendFileSync(path.join(dir, 'n.md'), `${line}\n`);
      git(dir, 'commit', '-qam', line);
    }
    for (const dir of [a, b]) execFileSync('sh', [HOOK], { cwd: dir, env, stdio: 'pipe' });

    const remoteNote = git(remote, 'show', 'main:n.md');
    assert.match(remoteNote, /- from a/);
    assert.match(remoteNote, /- from b/);
    assert.strictEqual(git(b, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'main'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
