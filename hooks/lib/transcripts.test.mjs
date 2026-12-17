// Tests for hooks/lib/transcripts.mjs. Run: node --test hooks/lib/transcripts.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectFormat, transcriptMessages } from './transcripts.mjs';

test('detectFormat names each harness from its first line', () => {
  assert.strictEqual(detectFormat({ type: 'session', id: 'x' }), 'omp');
  assert.strictEqual(detectFormat({ type: 'session.start' }), 'copilot');
  assert.strictEqual(detectFormat({ type: 'session_meta', payload: {} }), 'codex');
  assert.strictEqual(detectFormat({ type: 'user', message: {} }), 'claude');
  assert.strictEqual(detectFormat(null), 'claude');
});

const claudeFile = (/** @type {import('node:test').TestContext} */ t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 't.jsonl');
  const line = { type: 'user', message: { role: 'user', content: 'hi' } };
  fs.writeFileSync(file, `${JSON.stringify(line)}\nnot json\n\n`);
  return file;
};

const withHarness = (/** @type {string | undefined} */ value, /** @type {() => void} */ fn) => {
  const old = process.env.MEMORY_HARNESS;
  if (value === undefined) delete process.env.MEMORY_HARNESS;
  else process.env.MEMORY_HARNESS = value;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env.MEMORY_HARNESS;
    else process.env.MEMORY_HARNESS = old;
  }
};

test('transcriptMessages detects the format when MEMORY_HARNESS is unset or unknown', (t) => {
  const file = claudeFile(t);
  for (const value of [undefined, 'no-such-harness'])
    withHarness(value, () =>
      assert.deepStrictEqual(transcriptMessages(file), [{ role: 'user', content: 'hi' }]),
    );
});

test('MEMORY_HARNESS overrides detection', (t) => {
  const file = claudeFile(t);
  withHarness('omp', () =>
    assert.deepStrictEqual(transcriptMessages(file), [{ role: 'user', content: undefined }]),
  );
});
