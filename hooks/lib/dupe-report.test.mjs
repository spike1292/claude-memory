import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectKey, stateDir } from './paths.mjs';
import { dupeReport } from './dupe-report.mjs';
import { activeModel } from '../../scripts/lib/model-default.mjs';
import { MODELS } from '../../scripts/lib/models.mjs';
import { CARD } from '../../scripts/lib/lexical.mjs';
import { indexPath, openIndex } from '../../scripts/lib/index-store.mjs';

const KEY = activeModel();
const { dim: DIM } = MODELS[KEY];

/** A unit vector along `axis`, nudged toward axis+1 by `tilt` — same axis ⇒ near-duplicate. */
const vec = (/** @type {number} */ axis, tilt = 0, dim = DIM) => {
  const v = new Float32Array(dim);
  v[axis] = 1;
  v[axis + 1] = tilt;
  return v;
};

/**
 * A project dir, a vault folder of notes, and a real index of their CARD vectors built through the
 * store. `model` rewrites the recorded model afterwards, as an index built by another one reads.
 * @param {{ note: string, layer: string, axis: number, tilt?: number, manual?: boolean }[]} notes
 * @param {{ model?: string }} [opts]
 */
const project = (notes, { model } = {}) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dupe-proj-'));
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dupe-notes-'));
  const slug = projectKey(cwd);
  const key = activeModel();
  const w = /** @type {import('../../scripts/lib/index-store.mjs').Index} */ (
    openIndex(slug, { model: key, write: true })
  );
  w.setModel();
  for (const n of notes) {
    const file = path.join(notesDir, `${n.note}.md`);
    const fm = n.manual ? 'reconcile: manual\n' : '';
    fs.writeFileSync(file, `---\nname: ${n.note}\n${fm}---\n\nbody of ${n.note}\n`);
    w.replaceFile(file, [
      {
        note: n.note,
        layer: n.layer,
        heading: CARD,
        text: n.note,
        vec: vec(n.axis, n.tilt, MODELS[key].dim),
        mtime: 1,
        hash: null,
      },
    ]);
  }
  w.close();
  if (model) sql(cwd, 'UPDATE meta SET value = ? WHERE key = ?', model, 'model');
  return { cwd, notesDir };
};

/** @param {string} cwd @param {string} q @param {...any} args */
const sql = (cwd, q, ...args) => {
  const d = new DatabaseSync(indexPath(projectKey(cwd), KEY));
  d.prepare(q).run(...args);
  d.close();
};

/** @param {string} dir */
const snapshot = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]),
  );

/** @param {(t: import('node:test').TestContext) => Promise<void>} fn */
const isolated = (fn) => async (/** @type {import('node:test').TestContext} */ t) => {
  const prev = process.env.CLAUDE_MEMORY_HOME;
  process.env.CLAUDE_MEMORY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dupe-state-'));
  try {
    await fn(t);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_MEMORY_HOME;
    else process.env.CLAUDE_MEMORY_HOME = prev;
  }
};

const NOW = new Date('2026-10-10T09:00:00Z');

test(
  'an uncalibrated profile skips the hook scan and requires explicit CLI thresholds',
  isolated(async () => {
    const previous = process.env.MEMORY_SEMANTIC_MODEL;
    process.env.MEMORY_SEMANTIC_MODEL = 'qwen3-0.6b';
    try {
      const { cwd, notesDir } = project([
        { note: 'a', layer: 'P', axis: 0 },
        { note: 'b', layer: 'P', axis: 0 },
      ]);
      assert.equal(await dupeReport(cwd, NOW), '');
      assert.deepEqual(
        fs.readdirSync(stateDir('logs')).filter((f) => f.startsWith('.dupes-')),
        [],
      );
      const cli = fileURLToPath(new URL('../../scripts/memory-semantic.mjs', import.meta.url));
      /** @param {...string} args */
      const run = (...args) =>
        spawnSync(
          process.execPath,
          [cli, '--slug', projectKey(cwd), '--vault', notesDir, ...args],
          {
            encoding: 'utf8',
          },
        );
      for (const mode of ['--dupes', '--clusters', '--propose', '--cross-dupes', '--dupe-eval']) {
        const result = run(mode);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /qwen3-0.6b requires a finite cosine threshold/);
      }
      assert.match(run('--dupes', '--min', '0.9', '--tsv').stdout, /^dupe\t1\.000\tP\ta\tP\tb/m);
    } finally {
      if (previous === undefined) delete process.env.MEMORY_SEMANTIC_MODEL;
      else process.env.MEMORY_SEMANTIC_MODEL = previous;
    }
  }),
);

test(
  'names the count and the top pairs once per project per day, and touches no note',
  isolated(async () => {
    const { cwd, notesDir } = project([
      { note: 'a', layer: 'Patterns', axis: 0 },
      { note: 'b', layer: 'Patterns', axis: 0, tilt: 0.05 },
      { note: 'c', layer: 'Decisions', axis: 0 }, // cross-folder twin: not a duplicate
      { note: 'd', layer: 'Patterns', axis: 10 },
    ]);
    const before = snapshot(notesDir);

    const text = await dupeReport(cwd, NOW);
    assert.match(text, /1 same-folder duplicate pair/);
    assert.match(text, /\[Patterns\] a \/ b/);
    assert.doesNotMatch(text, / c\b| d\b/);

    assert.equal(await dupeReport(cwd, NOW), '', 'second session, same day: already reported');
    assert.match(await dupeReport(cwd, new Date('2026-10-11T09:00:00Z')), /1 same-folder/);
    assert.deepEqual(snapshot(notesDir), before);
  }),
);

test(
  'a second project on the same day still gets its own report',
  isolated(async () => {
    const one = project([
      { note: 'a', layer: 'P', axis: 0 },
      { note: 'b', layer: 'P', axis: 0 },
    ]);
    const two = project([
      { note: 'x', layer: 'P', axis: 3 },
      { note: 'y', layer: 'P', axis: 3 },
    ]);
    assert.match(await dupeReport(one.cwd, NOW), /\[P\] a \/ b/);
    assert.match(await dupeReport(two.cwd, NOW), /\[P\] x \/ y/);
  }),
);

test(
  'a pair with either note marked reconcile: manual is neither shown nor counted',
  isolated(async () => {
    const { cwd } = project([
      { note: 'a', layer: 'P', axis: 0 },
      { note: 'b', layer: 'P', axis: 0, manual: true },
      { note: 'c', layer: 'P', axis: 5 },
      { note: 'd', layer: 'P', axis: 5 },
    ]);
    const text = await dupeReport(cwd, NOW);
    assert.match(text, /1 same-folder duplicate pair/);
    assert.match(text, /c \/ d/);
    assert.doesNotMatch(text, /a \/ b/);
  }),
);

test(
  'zero pairs adds nothing, and the day is still claimed',
  isolated(async () => {
    const { cwd } = project([
      { note: 'a', layer: 'P', axis: 0 },
      { note: 'b', layer: 'P', axis: 5 },
    ]);
    assert.equal(await dupeReport(cwd, NOW), '');
    assert.equal(
      fs.readdirSync(stateDir('logs')).filter((f) => f.startsWith('.dupes-')).length,
      1,
      'a clean scan still spends the day',
    );
  }),
);

test(
  'no index, or one built by another model, reports nothing and spends no claim',
  isolated(async () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'dupe-proj-'));
    assert.equal(await dupeReport(bare, NOW), '');

    const { cwd } = project(
      [
        { note: 'a', layer: 'P', axis: 0 },
        { note: 'b', layer: 'P', axis: 0 },
      ],
      { model: 'some/other-model' },
    );
    assert.equal(await dupeReport(cwd, NOW), '');
    assert.deepEqual(
      fs.readdirSync(stateDir('logs')).filter((f) => f.startsWith('.dupes-')),
      [],
    );
  }),
);

test(
  'a scan that fails after the index check spends no claim, so a later session still reports',
  isolated(async () => {
    const { cwd } = project([
      { note: 'a', layer: 'P', axis: 0 },
      { note: 'b', layer: 'P', axis: 0 },
    ]);
    const file = indexPath(projectKey(cwd), KEY);
    const good = fs.readFileSync(file);
    fs.writeFileSync(file, 'not a database');
    assert.equal(await dupeReport(cwd, NOW), '');
    fs.writeFileSync(file, good);
    assert.match(await dupeReport(cwd, NOW), /1 same-folder duplicate pair/);
  }),
);

test(
  'one vector of the wrong width reports nothing rather than a partial list',
  isolated(async () => {
    const { cwd } = project([
      { note: 'a', layer: 'P', axis: 0 },
      { note: 'b', layer: 'P', axis: 0 },
    ]);
    // Wider, not narrower: a too-short blob fails to decode anyway; a too-long one decodes "fine".
    sql(
      cwd,
      'INSERT INTO chunks (note, layer, file, heading, text, vec, mtime) VALUES (?,?,?,?,?,?,?)',
      ...['c', 'P', '', CARD, 'c', new Uint8Array(DIM * 4 + 4), 1],
    );
    assert.equal(await dupeReport(cwd, NOW), '');
  }),
);
