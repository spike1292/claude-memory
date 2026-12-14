import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('./session-context.mjs', import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
process.env.CLAUDE_MEMORY_HOME = HOME;
const run = (/** @type {string} */ input, /** @type {string[]} */ args = []) =>
  execFileSync(process.execPath, [ENTRY, ...args], { input, encoding: 'utf8' });
const hookLines = () =>
  fs
    .readdirSync(path.join(HOME, 'logs'))
    .filter((f) => f.startsWith('hooks-'))
    .flatMap((f) => fs.readFileSync(path.join(HOME, 'logs', f), 'utf8').split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('session-context wraps plain stdout as context both Claude Code and Copilot CLI inject (#217)', () => {
  const out = JSON.parse(run('# Memory (plugin: /x)\nrules\n'));
  assert.strictEqual(out.additionalContext, '# Memory (plugin: /x)\nrules');
  assert.deepStrictEqual(out.hookSpecificOutput, {
    hookEventName: 'SessionStart',
    additionalContext: '# Memory (plugin: /x)\nrules',
  });
});

test('session-context prints nothing for empty input', () => {
  assert.strictEqual(run('\n'), '');
});

test('session-context drops the top-level field for Codex CLI, which rejects unknown fields', () => {
  const codex = JSON.stringify({ transcript_path: '/h/.codex/sessions/rollout-2026-x.jsonl' });
  const out = execFileSync(process.execPath, [ENTRY, codex], {
    input: 'rules\n',
    encoding: 'utf8',
  });
  assert.deepStrictEqual(JSON.parse(out), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'rules' },
  });
});

test('session-context drops the top-level field for an ephemeral Codex session (null transcript)', () => {
  const codex = JSON.stringify({
    session_id: '01a23d9a-40af-7eb1-8b1d-80ff83758a1f',
    transcript_path: null,
    cwd: '/w',
    hook_event_name: 'SessionStart',
    model: 'gpt-6.2-sol',
    permission_mode: 'bypassPermissions',
    source: 'startup',
  });
  const out = execFileSync(process.execPath, [ENTRY, codex], {
    input: 'rules\n',
    encoding: 'utf8',
  });
  assert.deepStrictEqual(JSON.parse(out), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'rules' },
  });
});

test('session-context logs the sync script as a hook: bytes when it printed, an error when not (#278)', () => {
  fs.rmSync(path.join(HOME, 'logs'), { recursive: true, force: true });
  run('rules\n', [JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' })]);
  run('\n', [JSON.stringify({ session_id: 's2' })]);
  const [ok, empty] = hookLines();
  assert.strictEqual(ok.hook, 'vault-memory-sync');
  assert.strictEqual(ok.outcome, 'ran');
  assert.strictEqual(ok.bytes, 5);
  assert.strictEqual(ok.session, 's1');
  assert.strictEqual(empty.outcome, 'error');
  assert.ok(!('bytes' in empty));
});
