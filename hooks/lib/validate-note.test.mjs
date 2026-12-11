// Tests for hooks/lib/validate-note.mjs. Run: node --test hooks/lib/validate-note.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  frontmatter,
  duplicateKeys,
  noteBody,
  isCheckable,
  warnings,
  report,
  patchFiles,
} from './validate-note.mjs';

const V = '/v';

test('frontmatter needs a line-1 fence and tolerates an unterminated one', () => {
  assert.strictEqual(frontmatter('---\na: 1\n---\nbody'), 'a: 1');
  assert.strictEqual(frontmatter('no fence\n---\n'), null, 'fence must be on line 1');
  // An unterminated fence must not swallow the check — it reports as frontmatter, not as absent.
  assert.strictEqual(frontmatter('---\na: 1\nb: 2'), 'a: 1\nb: 2');
});

test('noteBody falls back to the whole file when unfenced', () => {
  // Body = after the SECOND fence, but the whole file when unfenced, so body checks still fire.
  assert.strictEqual(noteBody('---\na: 1\n---\nhello'), 'hello');
  assert.strictEqual(noteBody('plain note'), 'plain note');
});

test('isCheckable covers Memory notes only', () => {
  assert.ok(isCheckable(`${V}/Memory/p/a.md`, V));
  assert.ok(!isCheckable(`${V}/Logs/p/a.md`, V), 'Logs are an operating surface');
  assert.ok(!isCheckable(`${V}/Graph/p/a.md`, V));
  assert.ok(!isCheckable(`${V}/Memory/p/MEMORY.md`, V), 'the MOC is not a note');
  assert.ok(!isCheckable(`${V}/Memory/p/REFLECTIONS.md`, V));
  assert.ok(!isCheckable('/elsewhere/a.md', V), 'outside the vault');
  assert.ok(!isCheckable(`${V}/Memory/p/a.txt`, V));
});

test('a well-formed Memory note warns about nothing', () => {
  const good = '---\nname: a\nconfidence: high\n---\n\nbody\n\n_Also asked as: one, two._\n';
  assert.deepStrictEqual(warnings(`${V}/Memory/p/a.md`, good, V), []);
});

test('status: accepts open and closed, warns on anything else (#228)', () => {
  const note = (/** @type {string} */ s) =>
    `---\nname: a\nconfidence: high\nstatus: ${s}\n---\n\nbody\n\n_Also asked as: one, two._\n`;
  assert.deepStrictEqual(warnings(`${V}/Memory/p/a.md`, note('open'), V), []);
  assert.deepStrictEqual(warnings(`${V}/Memory/p/a.md`, note('"closed"'), V), []);
  assert.deepStrictEqual(warnings(`${V}/Memory/p/a.md`, note('wip'), V), [
    'status: wip — a fork is status: open or closed; anything else is never surfaced',
  ]);
  const staging = '---\ntype: promotion-candidate\nstatus: proposed\n---\n\n_Also asked as: a._\n';
  assert.deepStrictEqual(warnings(`${V}/Staging/p/x.md`, staging, V), [], 'L1 notes only');
});

test('name mismatch, missing confidence and missing aliases each warn', () => {
  const w1 = warnings(`${V}/Memory/p/a.md`, '---\nname: WRONG\n---\n\nx\n', V);
  assert.ok(w1.some((w) => w.includes('name: must equal the filename')));
  assert.ok(w1.some((w) => w.includes('no confidence:')));
  assert.ok(w1.some((w) => w.includes('_Also asked as:')));
});

test('Insights notes are exempt from name: and confidence:', () => {
  const w2 = warnings(
    `${V}/Insights/p/Mistakes/a.md`,
    '---\ntitle: x\n---\n\nx\n\n_Also asked as: q._\n',
    V,
  );
  assert.deepStrictEqual(w2, []);
});

test('a Personal/Research note that follows the protocol warns about nothing (#113)', () => {
  const file = `${V}/Personal/Research/rust-async-runtimes.md`;
  assert.ok(isCheckable(file, V));
  const note =
    '---\ntitle: Rust async runtimes\nsource: https://example.com\n---\n\n' +
    'tokio vs smol, see [[rust-ownership]].\n\n_Also asked as: which async executor? tokio or smol?_\n';
  assert.deepStrictEqual(warnings(file, note, V), []);
});

test('missing fence and tabs in frontmatter warn', () => {
  assert.ok(
    warnings(`${V}/Memory/p/a.md`, 'no fence at all\n\n_Also asked as: q._\n', V).some((w) =>
      w.includes('no frontmatter fence'),
    ),
  );
  assert.ok(
    warnings(
      `${V}/Memory/p/a.md`,
      '---\nname: a\nconfidence: high\ntab:\there\n---\n\n_Also asked as: q._\n',
      V,
    ).some((w) => w.includes('tab inside frontmatter')),
  );
});

test('prose "superseded" warns unless it names a date and target', () => {
  const sup =
    '---\nname: a\nconfidence: high\n---\n\nThis is SUPERSEDED now.\n\n_Also asked as: q._\n';
  assert.ok(
    warnings(`${V}/Memory/p/a.md`, sup, V).some((w) => w.includes('says superseded in prose')),
  );
  const supOk =
    '---\nname: a\nconfidence: high\n---\n\nGone (superseded 2026-08-01 by [[b]]).\n\n_Also asked as: q._\n';
  assert.deepStrictEqual(warnings(`${V}/Memory/p/a.md`, supOk, V), []);
});

test('regex metacharacters in a filename match literally', () => {
  assert.doesNotThrow(() => warnings(`${V}/Memory/p/a+b(c).md`, '---\nname: a+b(c)\n---\n', V));
  assert.ok(
    !warnings(
      `${V}/Memory/p/a+b(c).md`,
      '---\nname: a+b(c)\nconfidence: low\n---\n\n_Also asked as: q._\n',
      V,
    ).some((w) => w.includes('name: must equal')),
    'metacharacters must match literally',
  );
});

test('a note written through the memory symlink is checked like one written to the vault (#144)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-'));
  const mem = path.join(tmp, 'vault', 'Memory', 'p');
  fs.mkdirSync(mem, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'proj'));
  fs.symlinkSync(mem, path.join(tmp, 'proj', 'memory'));
  fs.writeFileSync(path.join(mem, 'a.md'), '---\nname: a\n---\n\nbody\n');
  const prev = process.env.CLAUDE_VAULT;
  process.env.CLAUDE_VAULT = path.join(tmp, 'vault');
  try {
    const real = report(path.join(mem, 'a.md'));
    assert.ok(real.includes('no confidence:'), real);
    assert.strictEqual(report(path.join(tmp, 'proj', 'memory', 'a.md')), real);
    assert.strictEqual(report(path.join(tmp, 'proj', 'memory', 'gone.md')), '');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_VAULT;
    else process.env.CLAUDE_VAULT = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an L1 note no sibling links to warns until one does (#144)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-'));
  const mem = path.join(tmp, 'Memory', 'p');
  fs.mkdirSync(mem, { recursive: true });
  const good = (/** @type {string} */ n, body = '') =>
    `---\nname: ${n}\nmetadata:\n  type: project\n  confidence: high\n---\n\n${body}\n\n_Also asked as: one, two._\n`;
  fs.writeFileSync(path.join(mem, 'a.md'), good('a', 'see [[a]]'));
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [A](a.md) — hook\n- [[a]]\n');
  const prev = process.env.CLAUDE_VAULT;
  process.env.CLAUDE_VAULT = tmp;
  try {
    assert.match(report(path.join(mem, 'a.md')), /no sibling note links \[\[a\]\]/);
    fs.writeFileSync(path.join(mem, 'b.md'), good('b', 'related: [[a]]'));
    assert.strictEqual(report(path.join(mem, 'a.md')), '');
    fs.symlinkSync(mem, path.join(tmp, 'link'));
    assert.strictEqual(report(path.join(tmp, 'link', 'a.md')), '');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_VAULT;
    else process.env.CLAUDE_VAULT = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('patchFiles: the files a Codex apply_patch wrote, never the deleted ones', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: notes/a.md',
    '+x',
    '*** Update File: /abs/b.md',
    '*** Move to: c.md',
    '*** Delete File: gone.md',
    '*** End Patch',
  ].join('\n');
  assert.deepStrictEqual(patchFiles(patch, '/w'), ['/w/notes/a.md', '/abs/b.md', '/w/c.md']);
  assert.deepStrictEqual(patchFiles(undefined, '/w'), []);
});

test('duplicateKeys: a repeated top-level key, not a repeated list item or body line', () => {
  const raw = [
    '---',
    'name: n',
    'updated: 2026-12-01',
    'aliases:',
    '- name: a',
    '- name: b',
    'updated: 2026-12-02',
    '---',
    'name: in the body',
  ].join('\n');
  assert.deepStrictEqual(duplicateKeys(raw), ['updated']);
  assert.deepStrictEqual(duplicateKeys('no frontmatter\nname: a\nname: b\n'), []);
});
