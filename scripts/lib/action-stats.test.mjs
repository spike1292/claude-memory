import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { report, summarize, render } from './action-stats.mjs';

const line = (/** @type {Record<string, unknown>} */ o) => ({
  kind: 'cli',
  action: 'search',
  outcome: 'ran',
  slug: 'p',
  harness: 'claude',
  host: 'a',
  ...o,
});

test('summarize counts per action, scoped to the project, child runs left out', () => {
  const s = summarize(
    [
      line({ ms: 100 }),
      line({ ms: 300, outcome: 'error', harness: 'unknown', host: 'b' }),
      line({ kind: 'command', action: 'save' }),
      line({ child: true }),
      line({ slug: 'other' }),
    ],
    'p',
  );
  assert.deepEqual(
    s.rows.map((r) => [r.key, r.runs, r.errors, r.ms.length]),
    [
      ['cli search', 2, 1, 2],
      ['command save', 1, 0, 0],
    ],
  );
  assert.deepEqual(s.harnesses, [
    ['claude', 2],
    ['unknown', 1],
  ]);
  assert.equal(s.hosts, 2);
  assert.equal(s.left, 1);
  const out = render(s);
  assert.match(out, /cli search\s+2\s+1\s+100\s+300/);
  assert.match(out, /command save\s+1\s+0\s+-\s+-/);
  assert.match(out, /from 2 hosts/);
});

test('render tells an empty log from a log with only other projects', () => {
  assert.match(render(summarize([])), /not measured/);
  assert.match(render(summarize([line({ slug: 'x' })], 'p')), /none belong to p/);
});

test('report reads the actions family only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-'));
  fs.writeFileSync(path.join(dir, 'actions-2026-12-01.jsonl'), JSON.stringify(line({})) + '\n');
  fs.writeFileSync(path.join(dir, 'hooks-2026-12-01.jsonl'), JSON.stringify(line({})) + '\n');
  const out = report({ logDir: dir, slug: 'p' });
  assert.match(out, /^\naction analytics\n {2}1 log file/);
  assert.match(out, /cli search\s+1/);
  assert.match(report({ logDir: path.join(dir, 'none') }), /no action logs/);
});
