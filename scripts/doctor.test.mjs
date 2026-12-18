// Tests for scripts/doctor.sh. Run: node --test scripts/doctor.test.mjs
//
// One round trip, not two halves: `capReport()` is unit-tested in
// hooks/lib/memory-link-lint.test.mjs, and doctor.sh parses its tab-separated lines in bash. Both
// sides can stay green while the seam between them breaks — rename the export, change a field
// order, and /memory:doctor silently stops reporting the one truncation nothing else reports.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DEFAULT_MODEL } from './lib/model-default.mjs';
import { MODELS } from './lib/models.mjs';
import { openIndex } from './lib/index-store.mjs';
import { DRIFT_LIMIT } from '../hooks/lib/vault-push-check.mjs';

const SCRIPT = fileURLToPath(new URL('./doctor.sh', import.meta.url));
const REAL_HOME = os.homedir();

/** A throwaway HOME + vault + state dir, and the built (never inherited) child env. */
function scratch() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-')));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'vault');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(vault, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_VAULT: vault,
    CLAUDE_MEMORY_HOME: path.join(tmp, 'state'),
  };
  assert.notStrictEqual(env.HOME, REAL_HOME, 'scratch HOME must not be the real one');
  return { tmp, vault, env };
}

/** @param {ReturnType<typeof scratch>} world */
const run = (world) =>
  execFileSync('bash', [SCRIPT], {
    env: world.env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

test('doctor reports an oversize MEMORY.md through capReport', () => {
  const world = scratch();
  try {
    // The slug is the normalised git remote of the cwd, and doctor.sh prints it. Read it back
    // rather than deriving it a second way here — a second derivation is a second thing to drift.
    const first = run(world);
    const slug = /^ {2}project: (\S+)/m.exec(first)?.[1];
    assert.ok(slug, `doctor did not print a project slug:\n${first}`);
    assert.match(first, /auto memory/, 'the section exists even with an empty vault');
    assert.match(first, /no MEMORY\.md in the vault yet/);

    const mem = path.join(world.vault, 'Memory', slug);
    fs.mkdirSync(mem, { recursive: true });
    fs.writeFileSync(path.join(mem, 'MEMORY.md'), 'x'.repeat(26 * 1024));
    fs.mkdirSync(path.join(world.vault, 'Memory', 'someone-elses-private-repo'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(world.vault, 'Memory', 'someone-elses-private-repo', 'MEMORY.md'),
      'small',
    );

    const out = run(world);
    const section = out.slice(out.indexOf('auto memory'), out.indexOf('\ncowork auto memory'));
    assert.match(section, /FAIL this project's MEMORY\.md is over the load cap/, section);
    assert.match(section, /26,624 bytes \/ 1 lines — 104%/, 'the measured size reaches the report');
    assert.match(section, /1 other MEMORY\.md all fit the cap — 0%/);
    assert.ok(
      !section.includes('someone-elses-private-repo'),
      'other projects must not be named — this report is pasted into issues',
    );

    // The WARN arm of doctor's own case statement, which the two runs above never reach: delete it
    // and the near-cap band — the one the whole feature exists for — prints nothing at all.
    fs.writeFileSync(path.join(mem, 'MEMORY.md'), 'x'.repeat(Math.round(25 * 1024 * 0.9)));
    const nearOut = run(world);
    assert.match(
      nearOut.slice(nearOut.indexOf('auto memory'), nearOut.indexOf('\ncowork auto memory')),
      /WARN this project's MEMORY\.md is near the load cap: 23,040 bytes \/ 1 lines — 90%/,
    );
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor warns when a git-backed vault is 20+ commits ahead of its upstream', () => {
  const world = scratch();
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd: world.vault, env: world.env, stdio: 'pipe' },
    );
  const vaultSection = () => {
    const out = run(world);
    return out.slice(out.indexOf('\nvault\n'), out.indexOf('vault writable'));
  };
  /** @param {number} n */
  const commits = (n) => {
    for (let i = 0; i < n; i++) git('commit', '-q', '--allow-empty', '-m', `c${i}`);
  };
  try {
    git('init', '-q', '-b', 'main');
    commits(1);
    assert.match(vaultSection(), /ok\s+vault git: no upstream, not pushed anywhere/);

    const remote = path.join(world.tmp, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { env: world.env, stdio: 'pipe' });
    git('remote', 'add', 'origin', remote);
    git('push', '-q', '-u', 'origin', 'main');
    commits(19);
    assert.match(vaultSection(), /ok\s+vault git: 19 commits ahead of upstream/);

    commits(1);
    assert.match(vaultSection(), /WARN vault git: 20 commits ahead of upstream/);
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor warns when a git-backed vault has diverged from its upstream', () => {
  const world = scratch();
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd, env: world.env, stdio: 'pipe' },
    );
  const vaultSection = () => {
    const out = run(world);
    return out.slice(out.indexOf('\nvault\n'), out.indexOf('vault writable'));
  };
  try {
    const remote = path.join(world.tmp, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], {
      env: world.env,
      stdio: 'pipe',
    });
    git(world.vault, 'init', '-q', '-b', 'main');
    git(world.vault, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(world.vault, 'remote', 'add', 'origin', remote);
    git(world.vault, 'push', '-q', '-u', 'origin', 'main');

    const other = path.join(world.tmp, 'other');
    git(world.tmp, 'clone', '-q', remote, other);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'from the other machine');
    git(other, 'push', '-q', 'origin', 'HEAD');

    git(world.vault, 'commit', '-q', '--allow-empty', '-m', 'local');
    assert.match(vaultSection(), /ok\s+vault git: 1 commits ahead of upstream/, 'no fetch yet');

    git(world.vault, 'fetch', '-q');
    assert.match(vaultSection(), /WARN vault git: diverged, 1 ahead and 1 behind upstream/);
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor warns on CLAUDE_COWORK_MEMORY_PATH_OVERRIDE, a third memory system', () => {
  const world = scratch();
  try {
    const out = run(world);
    const section = out.slice(out.indexOf('cowork auto memory'), out.indexOf('\nindex'));
    assert.match(section, /ok\s+CLAUDE_COWORK_MEMORY_PATH_OVERRIDE not set/, section);

    const env = { ...world.env, CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: '/tmp/somewhere-else' };
    const withOverride = run({ ...world, env });
    const warnSection = withOverride.slice(
      withOverride.indexOf('cowork auto memory'),
      withOverride.indexOf('\nindex'),
    );
    assert.match(
      warnSection,
      /WARN\s+CLAUDE_COWORK_MEMORY_PATH_OVERRIDE is set: \/tmp\/somewhere-else/,
      warnSection,
    );
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor counts path-shaped project folders without naming them, and moves nothing', () => {
  const world = scratch();
  try {
    const section = (/** @type {string} */ out) =>
      out.slice(out.indexOf('\nvault\n'), out.indexOf('\n', out.indexOf('plugin-root')));
    fs.mkdirSync(path.join(world.vault, 'Memory', 'github.com-x-y'), { recursive: true });
    assert.match(section(run(world)), /ok\s+no path-shaped project folders/);

    for (const d of ['Memory/-private-tmp', 'Insights/-private-tmp', 'Logs/-Users-me'])
      fs.mkdirSync(path.join(world.vault, d), { recursive: true });
    const out = section(run(world));
    assert.match(out, /WARN\s+2 path-shaped project folder\(s\)/, out);
    // The report is pasted into issues; a legacy slug is a flattened local path.
    assert.doesNotMatch(out, /-Users-me|-private-tmp/, out);
    assert.ok(fs.existsSync(path.join(world.vault, 'Memory', '-private-tmp')), 'nothing moved');
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor counts memory links in a `_` folder Claude Code never reads (#199)', () => {
  const world = scratch();
  try {
    const projects = path.join(world.env.HOME, '.claude', 'projects');
    const section = () => {
      const out = run(world);
      return out.slice(out.indexOf('auto memory'), out.indexOf('\ncowork auto memory'));
    };
    const ours = path.join(projects, '-tmp-a_b');
    const theirs = path.join(projects, '-tmp-a-b');
    fs.mkdirSync(ours, { recursive: true });
    fs.symlinkSync(world.vault, path.join(ours, 'memory'));
    assert.match(section(), /ok\s+every memory link sits where Claude Code reads/);

    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, 's.jsonl'), '{}\n');
    const out = section();
    assert.match(out, /WARN\s+1 memory link\(s\) in a folder Claude Code never reads/, out);
    assert.doesNotMatch(out, /-tmp-a/, 'a slug is a local path; this report is pasted into issues');
    assert.ok(fs.lstatSync(path.join(ours, 'memory')).isSymbolicLink(), 'nothing removed');
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor takes the model from activeModel(), so config.json reaches the index lookup (#257)', () => {
  const world = scratch();
  try {
    /** @param {string} out */
    const index = (out) => out.slice(out.indexOf('\nindex\n'), out.indexOf('graph-regen'));
    const state = String(world.env.CLAUDE_MEMORY_HOME);
    fs.mkdirSync(path.join(state, 'db'), { recursive: true });
    const slug = /^ {2}project: (\S+)/m.exec(run(world))?.[1];
    assert.ok(slug, 'doctor did not print a project slug');
    const saved = process.env.CLAUDE_MEMORY_HOME;
    process.env.CLAUDE_MEMORY_HOME = state;
    try {
      for (const model of ['e5-multi', 'bge-small-en']) {
        const w = /** @type {import('./lib/index-store.mjs').Index} */ (
          openIndex(slug, { model, write: true })
        );
        const vec = new Float32Array(MODELS[model].dim);
        w.replaceFile('/n.md', [
          { note: 'n', layer: 'Memory', heading: 'h', text: 't', vec, mtime: 1, hash: null },
        ]);
        w.close();
      }
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_MEMORY_HOME;
      else process.env.CLAUDE_MEMORY_HOME = saved;
    }

    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ model: 'e5-multi' }));
    let out = index(run(world));
    assert.match(out, /model: e5-multi\n/, out);
    assert.match(out, /ok\s+index has 1 chunks/, out);

    const env = Object.assign({}, world.env, { MEMORY_SEMANTIC_MODEL: 'bge-small-en' });
    out = index(run({ ...world, env }));
    assert.match(out, /model: bge-small-en\n/, 'the env var still wins over config.json');
    assert.match(out, /ok\s+index has 1 chunks/, out);

    fs.rmSync(path.join(state, 'config.json'));
    out = index(run(world));
    assert.match(out, new RegExp(`model: ${DEFAULT_MODEL}\\n`), out);
    assert.match(out, /WARN\s+no index for this project/, out);
    assert.ok(
      !fs.readFileSync(SCRIPT, 'utf8').includes(DEFAULT_MODEL),
      'doctor.sh must not carry its own copy of the default model',
    );
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

// #269: `merge=union` keeps both sides' lines, so two machines changing one frontmatter key leave it
// twice. Only this project's notes are named; other slugs are private remotes.
test("doctor names this project's notes with a duplicated frontmatter key", () => {
  const world = scratch();
  try {
    const slug = /^ {2}project: (\S+)/m.exec(run(world))?.[1];
    assert.ok(slug, 'doctor printed no project slug');
    assert.match(run(world), /ok\s+no duplicate frontmatter keys/);

    const mine = path.join(world.vault, 'Insights', slug, 'Patterns');
    const theirs = path.join(world.vault, 'Memory', 'someone-elses-private-repo');
    for (const d of [mine, theirs]) fs.mkdirSync(d, { recursive: true });
    const dup =
      '---\nname: n\nupdated: 2026-12-01\nupdated: 2026-12-02\n---\n\nupdated: in the body\n';
    fs.writeFileSync(path.join(mine, 'n.md'), dup);
    fs.writeFileSync(path.join(theirs, 'n.md'), dup);
    fs.writeFileSync(path.join(mine, 'ok.md'), '---\nname: ok\n---\n\nname: body only\n');

    const out = run(world);
    assert.match(out, /WARN 1 note\(s\) with a duplicate frontmatter key/);
    assert.match(
      out,
      new RegExp(`Insights/${slug.replace(/[.]/g, '\\.')}/Patterns/n\\.md \\(updated\\)`),
    );
    assert.ok(!out.includes('someone-elses-private-repo'), 'other projects are not named');
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor warns at the session-start bound behind, and FAILs above it', () => {
  const world = scratch();
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd, env: world.env, stdio: 'pipe' },
    );
  const vaultSection = () => {
    const out = run(world);
    return out.slice(out.indexOf('\nvault\n'), out.indexOf('vault writable'));
  };
  /** @param {number} n */
  const pushFromOther = (n) => {
    for (let i = 0; i < n; i++) git(other, 'commit', '-q', '--allow-empty', '-m', `o${i}`);
    git(other, 'push', '-q');
    git(world.vault, 'fetch', '-q');
  };
  const remote = path.join(world.tmp, 'remote.git');
  const other = path.join(world.tmp, 'other');
  try {
    git(world.tmp, 'init', '-q', '--bare', '-b', 'main', remote);
    git(world.vault, 'init', '-q', '-b', 'main');
    git(world.vault, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(world.vault, 'remote', 'add', 'origin', remote);
    git(world.vault, 'push', '-q', '-u', 'origin', 'main');
    git(world.tmp, 'clone', '-q', remote, other);
    pushFromOther(DRIFT_LIMIT);
    assert.match(vaultSection(), new RegExp(`WARN vault git: ${DRIFT_LIMIT} commits behind`));
    pushFromOther(1);
    assert.match(vaultSection(), /FAIL vault git: 0 ahead and \d+ behind/);
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});

test('doctor warns in its vault section on a deleted tracked note (#289)', () => {
  const world = scratch();
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd: world.vault, env: world.env, stdio: 'pipe' },
    );
  const vaultSection = () => {
    const out = run(world);
    return out.slice(out.indexOf('\nvault\n'), out.indexOf('vault writable'));
  };
  try {
    fs.mkdirSync(path.join(world.vault, 'Memory', 'p'), { recursive: true });
    fs.writeFileSync(path.join(world.vault, 'Memory', 'p', 'n.md'), 'x\n');
    git('init', '-q');
    git('add', '--', 'Memory');
    git('commit', '-q', '-m', 'base');
    assert.doesNotMatch(vaultSection(), /uncommitted/);
    fs.rmSync(path.join(world.vault, 'Memory', 'p', 'n.md'));
    assert.match(vaultSection(), /WARN 1 uncommitted vault note change\(s\): Memory 1\n\s+→ /);
  } finally {
    fs.rmSync(world.tmp, { recursive: true, force: true });
  }
});
