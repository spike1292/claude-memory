// Tests for hooks/lib/distill-adapters.mjs. Run: node --test hooks/lib/distill-adapters.test.mjs
// cliLlm() is driven against a stub CLI on PATH: a second stub call is a second BILLED call.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_ARGV,
  COPILOT_MODEL,
  cliLlm,
  copilotAnswer,
  daemonIndex,
  fakeIndex,
  headlessCli,
  parseEnvelope,
  scriptedLlm,
  silentIndex,
} from './distill-adapters.mjs';
import { extractJson } from './distill-session.mjs';

/**
 * A stand-in CLI named `bin` first on PATH, under `harness`. Every call appends to `calls`.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} body shell after the shebang
 * @param {{ bin?: string, harness?: string, env?: Record<string, string> }} [o]
 */
const stub = (t, body, { bin = 'claude', harness = 'claude', env = {} } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-cli-'));
  fs.mkdirSync(path.join(root, 'bin'));
  const calls = path.join(root, 'calls');
  fs.writeFileSync(path.join(root, 'bin', bin), `#!/bin/sh\necho x >> ${calls}\n${body}\n`, {
    mode: 0o755,
  });
  /** @type {Record<string, string>} */
  const set = {
    PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
    MEMORY_HARNESS: harness,
    ...env,
  };
  const prev = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  t.after(() => {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const count = () =>
    fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  return { root, count };
};

const ANSWER = '{"patterns":[{"title":"P","description":"d"}],"mistakes":[],"decisions":[]}';
const usable = (/** @type {string} */ text) => text.includes('"patterns"');
const extract = { call: /** @type {const} */ ('extract'), prompt: 'the prompt', usable };

test('cliLlm runs the CLI in os.tmpdir(), never the worker cwd that may be gone', async (t) => {
  const s = stub(t, `pwd -P > "$(dirname "$0")/../pwd"\ncat > /dev/null\nprintf '%s' '${ANSWER}'`);
  const [a] = await cliLlm().complete(extract);
  assert.strictEqual(a.text, ANSWER);
  const pwd = fs.readFileSync(path.join(s.root, 'pwd'), 'utf8').trim();
  assert.strictEqual(pwd, fs.realpathSync(os.tmpdir()));
});

test('a CLI too old for --output-format is retried once without it', async (t) => {
  const s = stub(
    t,
    'for a in "$@"; do [ "$a" = "--output-format" ] && { echo "unknown option" >&2; exit 2; }; done\n' +
      `cat > /dev/null\nprintf '%s' '${ANSWER}'`,
  );
  const attempts = await cliLlm().complete(extract);
  assert.strictEqual(s.count(), 2, 'the flagged attempt, then the retry without it');
  assert.deepStrictEqual(
    attempts.map((a) => [a.failed, a.text, a.usage]),
    [
      [true, '', null],
      [false, ANSWER, null],
    ],
    'no cost figure exists on that path, and none is invented',
  );
});

test('billed means no retry, whatever shape the bill was printed in', async (t) => {
  /** @type {[string, string, number | undefined][]} */
  const shapes = [
    [
      'envelope',
      `printf '%s' '{"type":"result","is_error":true,"result":"Error: rate limited","total_cost_usd":0.02,"usage":{"input_tokens":9}}'`,
      0.02,
    ],
    [
      'truncated',
      `printf '%s' '{"type":"result","total_cost_usd":0.02,"usage":{"input_tokens":9'`,
      undefined,
    ],
    [
      'on stderr',
      `printf '%s' '{"type":"result","total_cost_usd":0.02,"usage":{"input_tokens":9}}' >&2`,
      undefined,
    ],
  ];
  for (const [name, body, usd] of shapes) {
    const s = stub(t, `cat > /dev/null\n${body}\nexit 1`);
    const attempts = await cliLlm().complete(extract);
    assert.strictEqual(s.count(), 1, `${name}: billed once, called once`);
    assert.strictEqual(attempts.length, 1, name);
    assert.strictEqual(attempts[0].failed, true, name);
    assert.strictEqual(attempts[0].usage?.usd, usd, name);
  }
});

test('salvageable means no retry: a failed run whose output holds the answer', async (t) => {
  const s = stub(t, `cat > /dev/null\nprintf '%s' '${ANSWER}'\nexit 1`);
  const attempts = await cliLlm().complete(extract);
  assert.strictEqual(s.count(), 1);
  assert.deepStrictEqual(
    attempts.map((a) => [a.failed, a.text]),
    [[true, ANSWER]],
  );
});

test('a call without `usable` (the judge) is never retried', async (t) => {
  const s = stub(t, 'cat > /dev/null\nexit 1');
  const attempts = await cliLlm().complete({ call: 'judge', prompt: 'p' });
  assert.strictEqual(s.count(), 1);
  assert.deepStrictEqual(attempts, [{ text: '', usage: null, failed: true }]);
});

test('codex never retries: it takes no --output-format, so a retry is the same billed call', async (t) => {
  const s = stub(t, 'cat > /dev/null\nexit 1', { bin: 'codex', harness: 'codex' });
  const attempts = await cliLlm().complete(extract);
  assert.strictEqual(s.count(), 1);
  assert.strictEqual(attempts.length, 1);
});

test('an envelope behind a prefix keeps both its cost and its answer', async (t) => {
  const inner = JSON.stringify(ANSWER);
  const s = stub(
    t,
    'cat > /dev/null\n' +
      `printf 'Warning: noise\\n%s' '{"type":"result","is_error":false,"result":${inner},"total_cost_usd":0.03,"usage":{"input_tokens":9}}'`,
  );
  const [a, ...rest] = await cliLlm().complete(extract);
  assert.strictEqual(s.count(), 1);
  assert.deepStrictEqual(rest, []);
  assert.strictEqual(a.text, ANSWER);
  assert.strictEqual(a.usage?.usd, 0.03);
  assert.strictEqual(a.failed, false);
});

test('under Copilot every attempt gets its own session, and complete() deletes them all', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = stub(
    t,
    // Make the session dir the real CLI would, from its own --session-id; reject the flag so the
    // retry makes a second one.
    'while [ $# -gt 0 ]; do case "$1" in --session-id) mkdir -p "$COPILOT_HOME/session-state/$2"; shift ;; ' +
      '--output-format) of=1 ;; esac; shift; done\ncat > /dev/null\n' +
      `[ -n "$of" ] && exit 2\nprintf '%s' '${ANSWER}'`,
    { bin: 'copilot', harness: 'copilot', env: { COPILOT_HOME: home } },
  );
  const attempts = await cliLlm().complete(extract);
  assert.strictEqual(s.count(), 2);
  assert.strictEqual(attempts.at(-1)?.text, ANSWER);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'session-state')), []);
});

test('scriptedLlm records every prompt and answers an unscripted call as a missing CLI does', async () => {
  const llm = scriptedLlm({ extract: (p) => `echo ${p}` });
  assert.deepStrictEqual(await llm.complete({ call: 'extract', prompt: 'a' }), [
    { text: 'echo a', usage: null, failed: false },
  ]);
  assert.deepStrictEqual(await llm.complete({ call: 'judge', prompt: 'b' }), []);
  assert.deepStrictEqual(llm.prompts, [
    { call: 'extract', prompt: 'a' },
    { call: 'judge', prompt: 'b' },
  ]);
});

test('daemonIndex never dials a daemon for a slug with no index file', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-noindex-'));
  const prev = process.env.CLAUDE_MEMORY_HOME;
  process.env.CLAUDE_MEMORY_HOME = state;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_MEMORY_HOME;
    else process.env.CLAUDE_MEMORY_HOME = prev;
    fs.rmSync(state, { recursive: true, force: true });
  });
  const started = Date.now();
  assert.strictEqual(
    await daemonIndex().dupe({ card: 'c', slug: 'none', layer: 'Patterns' }),
    null,
  );
  assert.ok(Date.now() - started < 5_000, 'answered at once, without waiting on a spawn');
  assert.ok(!fs.existsSync(path.join(state, 'run')), 'no daemon socket was created');
});

test('silentIndex and fakeIndex answer null by default; fakeIndex counts refreshes', async () => {
  const req = { card: 'c', slug: 's', layer: 'Patterns' };
  assert.strictEqual(await silentIndex().dupe(req), null);
  const f = fakeIndex((_r, refreshes) => (refreshes ? { best: null, vec: [1] } : null));
  assert.strictEqual(await f.dupe(req), null);
  await f.refresh({ cwd: '/c', slug: 's' });
  assert.deepStrictEqual(await f.dupe(req), { best: null, vec: [1] });
  assert.deepStrictEqual(f.calls, [req, req]);
});

test('under Copilot the headless CLI is copilot, one fresh session per call, deleted after (#217)', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-'));
  const bin = path.join(home, 'copilot');
  fs.writeFileSync(bin, '', { mode: 0o755 });
  const prev = { ...process.env };
  Object.assign(process.env, { COPILOT_HOME: home, MEMORY_HARNESS: 'copilot', PATH: home });
  t.after(() => {
    for (const k of ['COPILOT_HOME', 'MEMORY_HARNESS', 'PATH'])
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    fs.rmSync(home, { recursive: true, force: true });
  });
  const cli = /** @type {import('./distill-adapters.mjs').HeadlessCli} */ (headlessCli());
  assert.strictEqual(cli.bin, bin);
  const a = cli.argv('--output-format', 'json');
  const b = cli.argv();
  const id = (/** @type {string[]} */ argv) => argv[argv.indexOf('--session-id') + 1];
  assert.notStrictEqual(id(a), id(b), 'a reused id resumes the earlier call');
  assert.ok(a.includes('--sync-session=off') && a.includes(COPILOT_MODEL));
  assert.ok(
    a.includes('--available-tools=none'),
    'a closed tool list, as the claude regen argv has',
  );
  assert.ok(!a.includes('-p'), 'the prompt goes in on stdin');
  for (const argv of [a, b])
    fs.mkdirSync(path.join(home, 'session-state', id(argv)), { recursive: true });
  cli.done();
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'session-state')), []);
});

test('under Codex the headless CLI is codex exec: stdin prompt, no rollout, no hooks', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bin-'));
  const bin = path.join(home, 'codex');
  fs.writeFileSync(bin, '', { mode: 0o755 });
  const prev = { ...process.env };
  Object.assign(process.env, { MEMORY_HARNESS: 'codex', PATH: home });
  t.after(() => {
    for (const k of ['MEMORY_HARNESS', 'PATH'])
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    fs.rmSync(home, { recursive: true, force: true });
  });
  const cli = /** @type {import('./distill-adapters.mjs').HeadlessCli} */ (headlessCli());
  assert.strictEqual(cli.bin, bin);
  const argv = cli.argv('--output-format', 'json');
  assert.deepStrictEqual(argv, CODEX_ARGV, 'codex exec has no --output-format');
  assert.strictEqual(argv[0], 'exec');
  assert.strictEqual(argv.at(-1), '-', 'the prompt goes in on stdin');
  assert.ok(argv.includes('--ephemeral'), 'no rollout file per distillation');
  assert.strictEqual(argv[argv.indexOf('--disable') + 1], 'hooks', 'no hook fires in the child');
  assert.strictEqual(argv[argv.indexOf('--sandbox') + 1], 'read-only');
});

test('a Copilot --output-format json run yields its last assistant message, and no cost (#217)', () => {
  const out = [
    { type: 'user.message', data: { content: '{"not":"the answer"}' } },
    { type: 'assistant.message', data: { content: 'thinking' } },
    { type: 'assistant.message', data: { content: '{"patterns":[]}' } },
    { type: 'result', data: {} },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n');
  assert.deepStrictEqual(parseEnvelope(out), {
    text: '{"patterns":[]}',
    isError: false,
    usage: null,
  });
  assert.strictEqual(copilotAnswer(JSON.stringify({ type: 'result', result: 'x' })), null);
});

test('parseEnvelope reads the JSON output envelope, usage and all', () => {
  const env = parseEnvelope(
    JSON.stringify({
      type: 'result',
      is_error: false,
      result: '{"patterns":[],"mistakes":[],"decisions":[]}',
      total_cost_usd: 0.0389,
      usage: {
        input_tokens: 9,
        cache_creation_input_tokens: 18078,
        cache_read_input_tokens: 22363,
        output_tokens: 90,
      },
    }),
  );
  assert.deepStrictEqual(env?.usage, {
    inTok: 9,
    cacheWriteTok: 18078,
    cacheReadTok: 22363,
    outTok: 90,
    usd: 0.0389,
  });
  // The model's own answer is the `result` STRING, and the existing brace extractor reads it.
  assert.deepStrictEqual(extractJson(/** @type {string} */ (env?.text)), {
    patterns: [],
    mistakes: [],
    decisions: [],
  });
});

test('parseEnvelope returns null for plain stdout, which is the fallback signal', () => {
  // A CLI that does not wrap its output must cost a cost figure, never a night's insights. Null
  // here is what makes runExtractor hand the raw text to the brace extractor instead.
  assert.strictEqual(parseEnvelope('Here you go:\n```json\n{"patterns":[]}\n```'), null);
  assert.strictEqual(parseEnvelope(''), null);
  assert.strictEqual(parseEnvelope('not json at all'), null);
  // And the fallback really does still parse that stdout.
  assert.deepStrictEqual(extractJson('Here you go:\n```json\n{"patterns":[]}\n```'), {
    patterns: [],
  });
});

test('the model answering with a bare object is not mistaken for an envelope', () => {
  // The answer is itself JSON. Without the `typeof result === "string"` test, an answer that
  // happened to carry a `result` key would be read as a wrapper and the extractor handed nothing.
  const answer = '{"patterns":[{"title":"t","description":"d"}],"result":42}';
  assert.strictEqual(parseEnvelope(answer), null);
  assert.strictEqual(extractJson(answer).patterns?.length, 1);
});

test('an envelope with no usage block still yields its text', () => {
  // Insights first: a wrapper whose usage shape changed must not lose the notes, and a cost of
  // zero must never be invented for it.
  const env = parseEnvelope(JSON.stringify({ result: '{"mistakes":[]}' }));
  assert.strictEqual(env?.usage, null);
  assert.deepStrictEqual(extractJson(/** @type {string} */ (env?.text)), { mistakes: [] });
});
