import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  foldUsage,
  hostName,
  injectedNotes,
  parseUseFile,
  useFile,
  usageKey,
  usageFromLogs,
} from './usage.mjs';

/** @param {import('node:test').TestContext} t */
function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(vault);
  fs.mkdirSync(logs);
  return { vault, logs };
}

/** @param {string} file @param {object[]} lines */
const jsonl = (file, lines) =>
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

test('a key is slug-qualified once, whether the log line held a bare or a cross-project note', () => {
  assert.equal(usageKey('proj', 'a-note'), 'proj/a-note');
  assert.equal(usageKey('proj', 'other/a-note'), 'other/a-note');
  assert.equal(usageKey(null, 'a-note'), null, 'a bare note with no slug names no file');
});

test('recall counts only what reached the prompt; old lines name their top hit', () => {
  assert.deepEqual(injectedNotes({ abstained: true, notes: ['a'] }), []);
  assert.deepEqual(injectedNotes({ notes: ['a', 'b', 'c'], injected: 2 }), ['a', 'b']);
  assert.deepEqual(injectedNotes({ top: 'a' }), ['a']);
});

test('the host name is one stable, file-safe word', () => {
  assert.equal(hostName('Henks-MacBook.local'), 'henks-macbook');
  assert.equal(hostName('Henks-MacBook'), 'henks-macbook', 'macOS drops .local off-network');
  assert.equal(hostName('a b/c'), 'a-b-c');
  assert.equal(hostName(''), 'unknown');
});

test('recall and search logs fold into one map of last use', (t) => {
  const { logs } = tmp(t);
  jsonl(path.join(logs, 'recall-2026-12-01.jsonl'), [
    { t: '2026-12-01T09:00:00Z', slug: 'p', notes: ['a', 'b', 'c'], injected: 1 },
    { t: '2026-12-01T09:01:00Z', slug: 'p', abstained: true, notes: ['z'] },
  ]);
  jsonl(path.join(logs, 'search-2026-12-03.jsonl'), [
    { t: '2026-12-03T10:00:00Z', slug: 'p', notes: ['b', 'q/x'] },
    { t: '2026-12-03T11:00:00Z', slug: 'p', notes: ['y', 'g'], projects: ['q', null] },
  ]);
  fs.writeFileSync(path.join(logs, 'recall-2026-12-04.jsonl'), '{"t":"2026-12-04T1'); // torn
  jsonl(path.join(logs, 'hooks-2026-12-05.jsonl'), [{ t: '2026-12-05T00:00:00Z', notes: ['h'] }]);
  const used = usageFromLogs(logs);
  assert.deepEqual(
    Object.fromEntries(used),
    {
      'p/a': '2026-12-01',
      'p/b': '2026-12-03',
      'q/x': '2026-12-03',
      'q/y': '2026-12-03',
      'p/g': '2026-12-03',
    },
    'hooks lines are not use, abstained candidates are not use',
  );
});

test('the use file only moves forward and survives the logs it came from', (t) => {
  const { vault, logs } = tmp(t);
  jsonl(path.join(logs, 'recall-2026-12-01.jsonl'), [
    { t: '2026-12-01T09:00:00Z', slug: 'p', notes: ['a', 'b'], injected: 2 },
  ]);
  assert.equal(foldUsage({ vault, logsDir: logs, host: 'm1' }), 2);
  const file = useFile(vault, 'm1');
  assert.equal(
    fs.readFileSync(file, 'utf8'),
    'note\tlast_used\np/a\t2026-12-01\np/b\t2026-12-01\n',
  );

  // Retention deleted the old log; a newer one names `a` again and an older line names `b`.
  fs.rmSync(path.join(logs, 'recall-2026-12-01.jsonl'));
  jsonl(path.join(logs, 'search-2026-11-20.jsonl'), [
    { t: '2026-11-20T09:00:00Z', slug: 'p', notes: ['b', 'late'] },
  ]);
  jsonl(path.join(logs, 'recall-2026-12-09.jsonl'), [
    { t: '2026-12-09T09:00:00Z', slug: 'p', notes: ['a'], injected: 1 },
  ]);
  assert.equal(foldUsage({ vault, logsDir: logs, host: 'm1' }), 2);
  assert.deepEqual(Object.fromEntries(parseUseFile(fs.readFileSync(file, 'utf8'))), {
    'p/a': '2026-12-09',
    'p/b': '2026-12-01',
    'p/late': '2026-11-20',
  });
  const before = fs.statSync(file).mtimeMs;
  assert.equal(foldUsage({ vault, logsDir: logs, host: 'm1' }), 0, 'nothing new, no write');
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('a fold never overwrites a malformed use file or another host file', (t) => {
  const { vault, logs } = tmp(t);
  jsonl(path.join(logs, 'recall-2026-12-01.jsonl'), [
    { t: '2026-12-01T09:00:00Z', slug: 'p', notes: ['a'], injected: 1 },
  ]);
  const file = useFile(vault, 'm1');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'note\tlast_used\nconflict marker\n');
  const other = useFile(vault, 'm2');
  fs.writeFileSync(other, 'note\tlast_used\np/a\t2026-12-05\n');
  assert.throws(() => foldUsage({ vault, logsDir: logs, host: 'm1' }), /invalid usage row/);
  assert.match(fs.readFileSync(file, 'utf8'), /conflict marker/);
  fs.rmSync(file);
  foldUsage({ vault, logsDir: logs, host: 'm1' });
  assert.equal(fs.readFileSync(other, 'utf8'), 'note\tlast_used\np/a\t2026-12-05\n');
});

test('the first fold records coverage even when every recall abstained', (t) => {
  const { vault, logs } = tmp(t);
  jsonl(path.join(logs, 'recall-2026-12-01.jsonl'), [{ t: '2026-12-01', abstained: true }]);
  assert.equal(foldUsage({ vault, logsDir: logs, host: 'm1' }), 0);
  assert.equal(fs.readFileSync(useFile(vault, 'm1'), 'utf8'), 'note\tlast_used\n');
});
