import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commands,
  contextText,
  createPlugin,
  fire,
  runHook,
  toolName,
  writeTranscript,
} from './opencode.mjs';
import { transcriptToText } from './distill-session.mjs';

test('commands: the hooks.json entries for an event, matcher applied to the tool', () => {
  assert.ok(commands('SessionStart').some((h) => h.command.includes('session-context.mjs')));
  assert.ok(commands('PostToolUse', 'Write')[0].command.includes('validate-note.mjs'));
  assert.deepStrictEqual(commands('PostToolUse', 'Read'), []);
  assert.deepStrictEqual(commands('NoSuchEvent'), []);
});

test('fire degrades to no context when the manifest cannot be read', async (t) => {
  t.mock.method(fs, 'readFileSync', () => '{broken');
  assert.strictEqual(await fire('SessionStart', {}), '');
});

test('contextText reads both JSON output shapes and plain text', () => {
  const both = { additionalContext: 'A', hookSpecificOutput: { additionalContext: 'A' } };
  assert.strictEqual(contextText(JSON.stringify(both)), 'A');
  assert.strictEqual(contextText('{"additionalContext":"B"}'), 'B');
  assert.strictEqual(contextText('plain brief\n'), 'plain brief');
  assert.strictEqual(contextText('{"systemMessage":"x"}'), '');
  assert.strictEqual(contextText(''), '');
});

test('toolName maps opencode tool names onto the Claude names the matchers use', () => {
  assert.strictEqual(toolName('write'), 'Write');
  assert.strictEqual(toolName('opencode.tool.edit'), 'Edit');
});

test('runHook hands the payload on stdin and the plugin root in the env', async () => {
  const out = await runHook(
    { command: 'printf "%s|" "$CLAUDE_PLUGIN_ROOT"; cat' },
    { cwd: os.tmpdir(), harness: 'opencode' },
  );
  const [root, payload] = out.split('|');
  assert.ok(fs.existsSync(path.join(root, 'hooks/hooks.json')));
  assert.deepStrictEqual(JSON.parse(payload), { cwd: os.tmpdir(), harness: 'opencode' });
  assert.strictEqual(await runHook({ command: 'sleep 5', timeout: 0.2 }, {}), '');
  const t0 = Date.now();
  assert.strictEqual(
    await runHook(
      { command: 'printf \'{"additionalContext":"par\'; sleep 5 | cat', timeout: 0.3 },
      {},
    ),
    '',
    'a timed-out hook injects none of its partial JSON',
  );
  assert.ok(Date.now() - t0 < 2000, 'a grandchild holding stdout must not outlive the timeout');
  assert.strictEqual(
    await runHook({ command: 'echo half; exit 1' }, {}),
    '',
    'a failed hook is silent',
  );
});

test('runHook survives a failed spawn without signalling its own process group', async () => {
  const cwd = path.join(os.tmpdir(), 'oc-no-such-dir-x');
  assert.strictEqual(await runHook({ command: 'true', timeout: 0.1 }, { cwd }), '');
  await new Promise((r) => setTimeout(r, 300));
});

test('runHook keeps a UTF-8 character split across stdout chunks', async () => {
  const out = await runHook({ command: "printf '\\303'; sleep 0.1; printf '\\251'" }, {});
  assert.strictEqual(out, 'é');
});

/** A fake v2 plugin context: records hooks, replays events. */
function fakeCtx(/** @type {unknown[]} */ events = []) {
  /** @type {Record<string, (e: any) => Promise<void>>} */
  const hooks = {};
  let release = () => {};
  const done = new Promise((r) => (release = () => r(undefined)));
  return {
    hooks,
    done,
    ctx: {
      location: { directory: '/proj' },
      session: {
        hook: async (/** @type {string} */ n, /** @type {any} */ cb) => void (hooks[n] = cb),
        context: async () => [{ type: 'user', text: 'hi' }],
      },
      tool: {
        hook: async (/** @type {string} */ n, /** @type {any} */ cb) => void (hooks[n] = cb),
      },
      event: {
        async *subscribe() {
          yield* events;
          release();
        },
      },
    },
  };
}

test('the plugin maps opencode hooks onto the hooks.json events, payload tagged opencode', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
  const prev = process.env.CLAUDE_MEMORY_HOME;
  process.env.CLAUDE_MEMORY_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_MEMORY_HOME;
    else process.env.CLAUDE_MEMORY_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** @type {{ event: string, payload: any, tool?: string }[]} */
  const calls = [];
  const plugin = createPlugin({
    fire: async (event, payload, tool) => {
      calls.push({ event, payload, tool });
      return { SessionStart: 'START', UserPromptSubmit: 'BRIEF', PostToolUse: 'WARN' }[event] ?? '';
    },
  });
  const { ctx, hooks, done } = fakeCtx([
    { type: 'session.status', data: { sessionID: 's1', status: { type: 'busy' } } },
    { type: 'session.status', data: { sessionID: 's1', status: { type: 'idle' } } },
    { type: 'session.idle', data: { sessionID: 's1' } },
  ]);
  const cleanup = await plugin.setup(ctx);
  assert.deepStrictEqual(Object.keys(hooks).sort(), ['context', 'execute.after', 'prompt']);

  const prompt = { sessionID: 's1', prompt: { text: 'what did we decide' } };
  await hooks.prompt(prompt);
  assert.strictEqual(prompt.prompt.text, 'what did we decide', 'a prompt edit would persist');

  const req = { sessionID: 's1', system: /** @type {any[]} */ ([]) };
  await hooks.context(req);
  await hooks.context(req);
  assert.deepStrictEqual(
    req.system.map((p) => p.text),
    ['START', 'BRIEF', 'START', 'BRIEF'],
    'pushed on every request',
  );
  assert.strictEqual(calls.filter((c) => c.event === 'SessionStart').length, 1, 'run once');

  const write = {
    sessionID: 's1',
    tool: 'write',
    status: 'completed',
    input: { path: 'notes/a.md' },
    result: { content: 'ok' },
  };
  await hooks['execute.after'](write);
  assert.deepStrictEqual(write.result.content, [
    { type: 'text', text: 'ok' },
    { type: 'text', text: 'WARN' },
  ]);
  await hooks['execute.after']({ ...write, status: 'error', result: undefined });

  await done;
  await new Promise((r) => setImmediate(r));
  await /** @type {() => Promise<void>} */ (cleanup)();

  const byEvent = Object.fromEntries(calls.map((c) => [c.event, c]));
  for (const c of calls) {
    assert.strictEqual(c.payload.harness, 'opencode');
    assert.strictEqual(c.payload.session_id, 's1');
    assert.strictEqual(c.payload.cwd, '/proj');
    assert.strictEqual(c.payload.hook_event_name, c.event);
  }
  assert.strictEqual(byEvent.UserPromptSubmit.payload.prompt, 'what did we decide');
  assert.deepStrictEqual(byEvent.PostToolUse.payload.tool_input, { file_path: '/proj/notes/a.md' });
  assert.strictEqual(byEvent.PostToolUse.tool, 'Write');
  assert.strictEqual(calls.filter((c) => c.event === 'PostToolUse').length, 1, 'errors skipped');
  assert.strictEqual(calls.filter((c) => c.event === 'Stop').length, 1, 'one Stop per idle turn');
  assert.strictEqual(
    byEvent.Stop.payload.transcript_path,
    byEvent.SessionEnd.payload.transcript_path,
  );
  assert.ok(
    fs.readFileSync(byEvent.Stop.payload.transcript_path, 'utf8').includes('"content":"hi"'),
  );
});

test('the distiller reads the transcript the plugin writes', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
  const prev = process.env.CLAUDE_MEMORY_HOME;
  process.env.CLAUDE_MEMORY_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_MEMORY_HOME;
    else process.env.CLAUDE_MEMORY_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = writeTranscript('ses_1/../x', [
    { id: 'msg_1', type: 'user', text: 'fix <private>secret</private> it', time: { created: 1 } },
    { id: 'msg_2', type: 'agent-switched', time: { created: 2 } },
    {
      id: 'msg_3',
      type: 'assistant',
      time: { created: 3 },
      content: [
        { type: 'reasoning', text: 'thinking' },
        {
          type: 'tool',
          id: 't1',
          name: 'bash',
          state: { status: 'completed', input: {}, content: [{ type: 'text', text: 'exit 0' }] },
        },
        { type: 'tool', id: 't2', name: 'read', state: { status: 'running', input: {} } },
        { type: 'text', text: 'done' },
      ],
    },
  ]);
  assert.strictEqual(path.dirname(file), path.join(home, 'run', 'opencode'), 'no path escape');
  assert.strictEqual(
    transcriptToText(file),
    '[user] fix [REDACTED] it\n[assistant:tool] bash\n[tool_result] exit 0\n' +
      '[assistant:tool] read\n[assistant] done',
  );
});

test('an opencode build with only session.idle still distills every idle turn', async () => {
  /** @type {string[]} */
  const calls = [];
  const plugin = createPlugin({ fire: async (event) => (calls.push(event), '') });
  const idle = { type: 'session.idle', data: { sessionID: 's1' } };
  const { ctx, done } = fakeCtx([idle, idle]);
  await plugin.setup(ctx);
  await done;
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(calls, ['Stop', 'Stop']);
});
