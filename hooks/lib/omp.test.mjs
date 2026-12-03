import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExtension } from './omp.mjs';
import { transcriptToText } from './distill-session.mjs';
import { setHarness, harness } from './hook-io.mjs';

/** A fake omp ExtensionAPI: records handlers by event name. */
function fakePi() {
  /** @type {Record<string, (e: any, ctx: any) => Promise<any>>} */
  const on = {};
  return { on, pi: { on: (/** @type {string} */ n, /** @type {any} */ cb) => void (on[n] = cb) } };
}

/** @param {'main' | 'sub'} [kind] */
const ctx = (kind = 'main') => ({
  cwd: '/proj',
  agent: { kind },
  sessionManager: { getSessionId: () => 's1', getSessionFile: () => '/omp/s1.jsonl' },
});

test('the extension maps omp events onto the hooks.json events, payload tagged omp', async () => {
  /** @type {{ event: string, payload: any, tool?: string }[]} */
  const calls = [];
  const { on, pi } = fakePi();
  createExtension({
    fire: async (event, payload, tool) => {
      calls.push({ event, payload, tool });
      return { SessionStart: 'START', UserPromptSubmit: 'BRIEF', PostToolUse: 'WARN' }[event] ?? '';
    },
  })(pi);
  assert.deepStrictEqual(Object.keys(on).sort(), [
    'before_agent_start',
    'session_shutdown',
    'session_start',
    'session_stop',
    'session_switch',
    'tool_result',
  ]);

  await on.session_start({ type: 'session_start' }, ctx());
  const prompt = { type: 'before_agent_start', reason: 'prompt', prompt: 'what did we decide' };
  assert.deepStrictEqual(await on.before_agent_start(prompt, ctx()), {
    message: { customType: 'claude-memory', content: 'START\n\nBRIEF', display: false },
  });
  assert.strictEqual(
    (await on.before_agent_start(prompt, ctx())).message.content,
    'BRIEF',
    'session-start context is injected once',
  );
  assert.strictEqual(
    await on.before_agent_start({ ...prompt, reason: 'revive' }, ctx()),
    undefined,
  );

  const write = { toolName: 'write', input: { path: 'notes/a.md' }, isError: false };
  assert.deepStrictEqual(await on.tool_result(write, ctx()), { additionalContext: 'WARN' });
  assert.strictEqual(await on.tool_result({ ...write, isError: true }, ctx()), undefined);

  assert.strictEqual(await on.session_stop({ stop_hook_active: false }, ctx()), undefined);
  await on.session_shutdown({}, ctx());

  const n = calls.length;
  await on.session_start({}, ctx('sub'));
  await on.before_agent_start(prompt, ctx('sub'));
  await on.tool_result(write, ctx('sub'));
  await on.session_shutdown({}, ctx('sub'));
  assert.strictEqual(calls.length, n, 'subagents fire nothing');

  for (const c of calls) {
    assert.strictEqual(c.payload.harness, 'omp');
    assert.strictEqual(c.payload.session_id, 's1');
    assert.strictEqual(c.payload.cwd, '/proj');
    assert.strictEqual(c.payload.hook_event_name, c.event);
  }
  const by = Object.fromEntries(calls.map((c) => [c.event, c]));
  assert.strictEqual(by.UserPromptSubmit.payload.prompt, 'what did we decide');
  assert.deepStrictEqual(by.PostToolUse.payload.tool_input, { file_path: '/proj/notes/a.md' });
  assert.strictEqual(by.PostToolUse.tool, 'Write');
  assert.strictEqual(calls.filter((c) => c.event === 'PostToolUse').length, 1, 'errors skipped');
  assert.strictEqual(by.Stop.payload.transcript_path, '/omp/s1.jsonl');
  assert.strictEqual(by.Stop.payload.stop_hook_active, false);
  assert.strictEqual(by.SessionEnd.payload.transcript_path, '/omp/s1.jsonl');
});

test('a session switch ends the outgoing session before starting the incoming one', async () => {
  /** @type {{ event: string, payload: any }[]} */
  const calls = [];
  const { on, pi } = fakePi();
  createExtension({ fire: async (event, payload) => (calls.push({ event, payload }), '') })(pi);
  /** @param {string} id @param {string} cwd */
  const at = (id, cwd) => ({
    cwd,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => id, getSessionFile: () => `/omp/${id}.jsonl` },
  });
  await on.session_start({ type: 'session_start' }, at('s1', '/a'));
  await on.session_switch({ reason: 'new', previousSessionFile: '/omp/s1.jsonl' }, at('s2', '/b'));
  await on.session_shutdown({}, at('s2', '/b'));
  const ends = calls.filter((c) => c.event === 'SessionEnd').map((c) => c.payload);
  assert.deepStrictEqual(ends, [
    {
      harness: 'omp',
      session_id: 's1',
      cwd: '/a',
      hook_event_name: 'SessionEnd',
      transcript_path: '/omp/s1.jsonl',
    },
    {
      harness: 'omp',
      session_id: 's2',
      cwd: '/b',
      hook_event_name: 'SessionEnd',
      transcript_path: '/omp/s2.jsonl',
    },
  ]);
  assert.deepStrictEqual(
    calls.map((c) => c.event),
    ['SessionStart', 'SessionEnd', 'SessionStart', 'SessionEnd'],
  );
});

test('a payload naming omp sets the harness', () => {
  const prev = process.env.MEMORY_HARNESS;
  setHarness({ harness: 'omp' });
  assert.strictEqual(harness(), 'omp');
  setHarness({ harness: 'nope' });
  assert.strictEqual(harness(), 'claude');
  if (prev === undefined) delete process.env.MEMORY_HARNESS;
  else process.env.MEMORY_HARNESS = prev;
});

test('the distiller reads an omp session file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-sess-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.jsonl');
  const lines = [
    { type: 'session', version: 3, id: 's', cwd: '/proj' },
    { type: 'model_change', model: 'x' },
    {
      type: 'message',
      message: { role: 'user', content: [{ type: 'text', text: 'fix <private>k</private> it' }] },
    },
    { type: 'custom_message', customType: 'claude-memory', content: 'START' },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hm' },
          { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } },
        ],
      },
    },
    {
      type: 'message',
      message: {
        role: 'toolResult',
        toolName: 'bash',
        content: [{ type: 'text', text: 'exit 0' }],
      },
    },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.strictEqual(
    transcriptToText(file),
    '[user] fix [REDACTED] it\n[assistant:tool] bash\n[tool_result] exit 0\n[assistant] done',
  );
});
