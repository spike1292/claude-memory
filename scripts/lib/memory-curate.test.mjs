// Tests for scripts/lib/memory-curate.mjs. A git vault in a temp dir, dated commits; never the real one.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CARD } from './lexical.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curate-'));
process.env.CLAUDE_MEMORY_HOME = path.join(root, 'home');
// curate() commits with the ambient git: no signing, no user config.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { curate, coldNotes, isPinned, ARCHIVE, COLD_DAYS } = await import('./memory-curate.mjs');
const store = await import('./index-store.mjs');

const NOW = new Date('2026-12-11T12:00:00Z');
const DAY = 86400000;
/** @param {number} n */
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY);
/** @param {number} n */
const dateAgo = (n) => daysAgo(n).toISOString().slice(0, 10);

const NOTE = '---\nname: n\ntype: insight\n---\n\n## n\n\nbody\n';

/** @param {string} vault @param {string[]} args @param {Date} [when] */
function git(vault, args, when = NOW) {
  const iso = when.toISOString();
  return execFileSync('git', ['-C', vault, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_DATE: iso,
    },
  });
}

/** @param {string} vault @param {Record<string, string>} files @param {Date} when */
function commit(vault, files, when) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), text);
  }
  git(vault, ['add', '-A'], when);
  git(vault, ['commit', '-qm', `seed ${when.toISOString()}`], when);
}

const M = 'Insights/p/Mistakes';
const P = 'Insights/p/Patterns';

/** A vault where every rule has one note that tests it. */
function fixture(name = 'vault') {
  const vault = path.join(root, name);
  fs.mkdirSync(vault, { recursive: true });
  git(vault, ['init', '-q', '-b', 'main']);
  commit(
    vault,
    {
      [`${M}/old-unused.md`]: NOTE,
      [`${M}/old-used-long-ago.md`]: NOTE,
      [`${P}/old-used-here.md`]: NOTE,
      [`${P}/old-used-on-b.md`]: NOTE,
      [`${P}/REFLECTIONS.md`]: NOTE,
      'Insights/p/Decisions/old-decision.md': NOTE,
      'Memory/p/old-fact.md': NOTE,
      'permanent/old-permanent.md': NOTE,
      [`${M}/manual.md`]: NOTE.replace(
        'type: insight',
        'type: insight\nmanual: True # protected',
      ).replaceAll('\n', '\r\n'),
      [`${P}/reconcile-manual.md`]: NOTE.replace('type: insight', 'reconcile: manual'),
      'Insights/q/Patterns/returned.md': NOTE,
    },
    daysAgo(100),
  );
  fs.mkdirSync(path.join(vault, 'Archive'));
  git(vault, ['mv', 'Insights/q/Patterns/returned.md', 'Archive/returned.md'], daysAgo(90));
  git(vault, ['commit', '-qm', 'archive'], daysAgo(90));
  git(vault, ['mv', 'Archive/returned.md', 'Insights/q/Patterns/returned.md'], daysAgo(20));
  git(vault, ['commit', '-qm', 'bring back'], daysAgo(20));
  commit(vault, { [`${M}/young.md`]: NOTE }, daysAgo(10));
  commit(
    vault,
    {
      '.usage/b.tsv': `note\tlast_used\np/old-used-on-b\t${dateAgo(5)}\np/old-used-long-ago\t${dateAgo(COLD_DAYS + 10)}\n`,
    },
    daysAgo(COLD_DAYS * 2 + 10),
  );
  const logsDir = path.join(root, `${name}-logs`);
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, `recall-${dateAgo(10)}.jsonl`),
    JSON.stringify({ t: daysAgo(10).toISOString(), slug: 'p', notes: ['old-used-here'] }) + '\n',
  );
  return { vault, logsDir };
}

/** @param {string} vault */
const state = (vault) => ({
  head: git(vault, ['rev-parse', 'HEAD']),
  status: git(vault, ['status', '--porcelain', '--untracked-files=all']),
  files: fs.readdirSync(vault, { recursive: true }).map(String).sort(),
});

test('a note is pinned by manual: true or reconcile: manual in its frontmatter, not its prose', () => {
  assert.equal(isPinned(NOTE.replace('type: insight', 'manual: true')), true);
  assert.equal(isPinned(NOTE.replace('type: insight', 'reconcile: manual')), true);
  assert.equal(isPinned(NOTE.replace('body', 'manual: true')), false);
  assert.equal(isPinned(NOTE), false);
});

test('cold is older than COLD_DAYS and unused on every machine during the cold window', () => {
  const added = new Map([
    ['Insights/p/Mistakes/a.md', daysAgo(COLD_DAYS + 1).getTime()],
    ['Insights/p/Mistakes/b.md', daysAgo(COLD_DAYS).getTime()],
    ['Insights/p/Mistakes/c.md', daysAgo(COLD_DAYS + 1).getTime()],
  ]);
  const usage = new Map([['p/c', dateAgo(COLD_DAYS)]]);
  const cands = [...added.keys()].map((rel) => ({ rel, key: `p/${path.basename(rel, '.md')}` }));
  const { cold, kept } = coldNotes(cands, added, usage, NOW);
  assert.deepEqual(cold, [
    { rel: 'Insights/p/Mistakes/a.md', age: COLD_DAYS + 1, lastUsed: null },
  ]);
  assert.equal(kept, 2);
  assert.equal(coldNotes(cands, new Map(), usage, NOW).cold.length, 0, 'untracked is new');
});

test('--dry-run lists exactly the cold notes and changes no file and no git state', () => {
  const { vault, logsDir } = fixture('dry');
  const before = state(vault);
  const r = curate({ vault, logsDir, machines: ['b'], now: NOW, dryRun: true });
  assert.deepEqual(r.cold, [
    { rel: `${M}/old-unused.md`, age: 100, lastUsed: null },
    { rel: `${M}/old-used-long-ago.md`, age: 100, lastUsed: dateAgo(COLD_DAYS + 10) },
  ]);
  assert.equal(r.archived, 0);
  assert.equal(r.kept, 6, 'here, on b, manual, reconcile, returned, young');
  assert.deepEqual(state(vault), before);
});

test('a real run moves the cold notes in one commit, out of the index, and a revert restores them', () => {
  const { vault, logsDir } = fixture('real');
  const live = (/** @type {string} */ rel) => path.join(vault, rel);
  const idx = /** @type {import('./index-store.mjs').Index} */ (
    store.openIndex('p', { write: true })
  );
  for (const note of ['old-unused', 'old-used-here'])
    idx.replaceFile(live(`${note.includes('here') ? P : M}/${note}.md`), [
      {
        note,
        layer: 'Mistakes',
        heading: CARD,
        text: note,
        vec: new Float32Array(4),
        mtime: 1,
        hash: 'h',
      },
    ]);
  idx.close();
  const inactive = store.openIndex('p', { model: 'e5-multi', write: true });
  inactive?.replaceFile(live(`${M}/old-unused.md`), [
    {
      note: 'old-unused',
      layer: 'Mistakes',
      heading: CARD,
      text: 'unused',
      vec: new Float32Array(4),
      mtime: 1,
      hash: 'h',
    },
  ]);
  assert.deepEqual(inactive?.notes(), ['old-unused']);
  inactive?.close();
  fs.writeFileSync(live('unrelated.md'), 'staged by someone else\n');
  git(vault, ['add', 'unrelated.md']);
  const head = git(vault, ['rev-parse', 'HEAD']).trim();

  const r = curate({ vault, logsDir, machines: ['b'], now: NOW });
  assert.equal(r.archived, 2);
  assert.deepEqual(store.openIndex('p', { model: 'e5-multi' })?.notes(), []);
  assert.equal(git(vault, ['rev-parse', 'HEAD~1']).trim(), head, 'exactly one commit');
  assert.deepEqual(
    git(vault, ['show', '--name-status', '-M', '--format=', 'HEAD']).trim().split('\n').sort(),
    [
      `R100\t${M}/old-unused.md\t${ARCHIVE}/${M}/old-unused.md`,
      `R100\t${M}/old-used-long-ago.md\t${ARCHIVE}/${M}/old-used-long-ago.md`,
    ],
  );
  assert.match(git(vault, ['status', '--porcelain']), /^A {2}unrelated\.md$/m, 'left staged');
  assert.deepEqual(
    store
      .openIndex('p')
      ?.cards()
      .map((c) => c.note),
    ['old-used-here'],
    'search and recall read the index; the archived note is gone from it',
  );
  assert.equal(
    curate({ vault, logsDir, machines: ['b'], now: NOW }).archived,
    0,
    'a second run finds nothing',
  );

  git(vault, ['commit', '-qm', 'the unrelated change']);
  git(vault, ['revert', '--no-edit', 'HEAD~1']);
  assert.ok(fs.existsSync(live(`${M}/old-unused.md`)));
  assert.ok(!fs.existsSync(live(`${ARCHIVE}/${M}/old-unused.md`)));
});

test('a real run with nothing cold makes no commit', () => {
  const { vault, logsDir } = fixture('none');
  const head = git(vault, ['rev-parse', 'HEAD']);
  const r = curate({ vault, logsDir, machines: ['b'], now: daysAgo(COLD_DAYS + 10) });
  assert.equal(r.archived, 0);
  assert.equal(git(vault, ['rev-parse', 'HEAD']), head);
});

test('curate refuses when a known machine has no use file or one younger than the window', () => {
  const { vault, logsDir } = fixture('guard');
  const before = git(vault, ['rev-parse', 'HEAD']);
  for (const dryRun of [true, false]) {
    const run = (/** @type {string[]} */ machines) => () =>
      curate({ vault, logsDir, machines, now: NOW, dryRun });
    assert.throws(run(['b', 'laptop']), /refusing.*laptop/);
    assert.throws(run([]), /no machines configured/);
    commit(vault, { '.usage/new.tsv': 'note\tlast_used\n' }, daysAgo(5));
    assert.throws(run(['b']), /refusing.*new/, 'a file inside the cold window is not coverage');
    git(vault, ['reset', '-q', '--hard', 'HEAD~1']);
  }
  assert.equal(git(vault, ['rev-parse', 'HEAD']), before, 'nothing archived');
  assert.equal(curate({ vault, logsDir, machines: ['b'], now: NOW }).archived, 2);
});

test('coverage uses canonical, distinct host names and current, valid tracked files', () => {
  const { vault, logsDir } = fixture('coverage');
  const run = (/** @type {string[]} */ machines) =>
    curate({ vault, logsDir, machines, now: NOW, dryRun: true });
  assert.equal(run([' B.local ']).cold.length, 2);
  assert.throws(() => run(['B.local', 'b']), /distinct/);
  assert.throws(() => run(['../b']), /invalid host/);
  const rel = '.usage/b.tsv';
  const file = path.join(vault, rel);
  fs.rmSync(file);
  assert.throws(() => run(['b']), /refusing.*b/);
  fs.writeFileSync(file, 'note\tlast_used\nconflict marker\n');
  assert.throws(() => run(['b']), /refusing.*b/);
  fs.writeFileSync(file, 'note\tlast_used\n');
  assert.throws(() => run(['b']), /refusing.*b/);
  git(vault, ['rm', '-f', rel]);
  git(vault, ['commit', '-qm', 'delete coverage'], daysAgo(8));
  commit(vault, { [rel]: 'note\tlast_used\n' }, daysAgo(5));
  assert.throws(() => run(['b']), /refusing.*b/);
});

test('coverage follows the first-parent add in a fresh clone and refuses shallow history', () => {
  const { vault, logsDir } = fixture('clone-source');
  git(vault, ['switch', '-qc', 'new-host']);
  commit(vault, { '.usage/c.tsv': 'note\tlast_used\n' }, daysAgo(80));
  git(vault, ['switch', '-q', 'main']);
  git(vault, ['merge', '--no-ff', '-qm', 'install host', 'new-host'], daysAgo(COLD_DAYS));
  for (const shallow of [false, true]) {
    const clone = path.join(root, shallow ? 'shallow' : 'full');
    git(root, ['clone', '-q', ...(shallow ? ['--depth=1'] : []), `file://${vault}`, clone]);
    const run = (now = NOW) =>
      curate({ vault: clone, logsDir, machines: ['b', 'c'], now, dryRun: true });
    if (shallow) assert.throws(run, /shallow clone/);
    else {
      assert.throws(() => run(daysAgo(1)), /refusing.*c/);
      assert.equal(run().cold.length, 2);
    }
  }
});

test('curate leaves staged and unstaged edits intact', () => {
  const { vault, logsDir } = fixture('dirty');
  const rel = `${M}/old-unused.md`;
  const file = path.join(vault, rel);
  fs.writeFileSync(file, NOTE + 'staged\n');
  git(vault, ['add', '--', rel]);
  fs.writeFileSync(file, NOTE + 'unstaged\n');
  assert.equal(curate({ vault, logsDir, machines: ['b'], now: NOW }).archived, 1);
  assert.equal(git(vault, ['show', `:${rel}`]), NOTE + 'staged\n');
  assert.equal(fs.readFileSync(file, 'utf8'), NOTE + 'unstaged\n');
});

test('the CLI dry run writes neither state nor vault files', () => {
  const { vault } = fixture('cli');
  const home = path.join(root, 'cli-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ machines: ['b'] }));
  const plugin = path.join(home, 'older-plugin');
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, 'package.json'), '{"version":"0.0.1"}');
  fs.writeFileSync(path.join(home, 'plugin-root'), plugin);
  const before = state(vault);
  const run = () =>
    execFileSync(process.execPath, ['scripts/claude-memory.mjs', 'curate', '--dry-run', '--json'], {
      env: { ...process.env, CLAUDE_MEMORY_HOME: home, CLAUDE_VAULT: vault },
      encoding: 'utf8',
    });
  assert.equal(JSON.parse(run()).archived, 0);
  assert.deepEqual(fs.readdirSync(home).sort(), ['config.json', 'older-plugin', 'plugin-root']);
  assert.deepEqual(state(vault), before);
});

test('curate keeps use when a concurrent fold prunes its source log', (t) => {
  const { vault, logsDir } = fixture('fold-race');
  const log = path.join(logsDir, `recall-${dateAgo(10)}.jsonl`);
  const file = path.join(vault, '.usage/b.tsv');
  const readFileSync = fs.readFileSync;
  // Simulate a fold publishing its TSV and pruning the source just after curate reads the TSV.
  const read = t.mock.method(
    fs,
    'readFileSync',
    (/** @type {string} */ name, /** @type {BufferEncoding} */ encoding) => {
      const raw = readFileSync(name, encoding);
      if (name === file && fs.existsSync(log)) {
        fs.appendFileSync(file, `p/old-used-here\t${dateAgo(10)}\n`);
        fs.unlinkSync(log);
      }
      return raw;
    },
  );
  assert.equal(curate({ vault, logsDir, machines: ['b'], now: NOW, dryRun: true }).cold.length, 2);
  assert.ok(read.mock.callCount() > 0);
  assert.ok(!fs.existsSync(log));
});
