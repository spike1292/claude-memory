// The distiller's two ports and their adapters. distill() takes one of each and builds neither:
// docs/decisions/2026-12-05-distiller-adapters.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as paths from './paths.mjs';
import { dupe } from '../../scripts/lib/search-daemon.mjs';
import {
  copilotHome,
  findClaude,
  findCodex,
  findCopilot,
  harness,
  headlessArgv,
} from './hook-io.mjs';

/**
 * @typedef {{ text: string, usage?: Record<string, number> | null, failed: boolean }} Attempt
 * @typedef {{ call: 'extract' | 'judge', prompt: string, usable?: (text: string) => boolean }} Completion
 * @typedef {{ complete: (req: Completion) => Promise<Attempt[]> }} Llm
 * @typedef {{ card: string, slug: string, layer: string }} DupeRequest
 * @typedef {{ best: { note: string, s: number } | null, vec: number[] | null }} DupeAnswer
 * @typedef {{
 *   dupe: (req: DupeRequest) => Promise<DupeAnswer | null>,
 *   refresh: (req: { cwd: string, slug: string }) => Promise<void>,
 * }} Index
 */

// ---------------------------------------------------------------- LLM

// ponytail: one fixed model; a config key when an account's Copilot catalog lacks it.
export const COPILOT_MODEL = 'claude-haiku-5.5';

/** @typedef {{ bin: string, argv: (...rest: string[]) => string[], done: () => void }} HeadlessCli */

/**
 * `codex exec` on the user's own model, reading the prompt from stdin. `--ephemeral` writes no
 * rollout, `--disable hooks` keeps every hook out of the child, and it has no `--output-format`:
 * stdout is the answer alone and there is no cost figure.
 */
export const CODEX_ARGV = [
  'exec',
  '--ephemeral',
  '--disable',
  'hooks',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
  '--color',
  'never',
  '-c',
  'model_reasoning_effort=low',
  '-',
];

/**
 * The headless CLI of the harness the session ran in. Copilot has no `--no-session-persistence`, so
 * every call gets a fresh session id (reusing one would resume it) and done() deletes them (#201).
 * `--sync-session=off` keeps the transcript out of the account's history.
 *
 * @returns {HeadlessCli | null}
 */
export function headlessCli() {
  if (harness() === 'copilot') {
    const bin = findCopilot();
    if (!bin) return null;
    /** @type {string[]} */
    const ids = [];
    return {
      bin,
      argv: (...rest) => {
        const id = crypto.randomUUID();
        ids.push(id);
        return [
          '-s',
          '--no-color',
          '--model',
          COPILOT_MODEL,
          '--session-id',
          id,
          '--sync-session=off',
          // An unknown name leaves the model no tools; an empty list leaves it all of them.
          '--available-tools=none',
          '--disable-builtin-mcps',
          ...rest,
        ];
      },
      done: () => {
        for (const id of ids)
          fs.rmSync(path.join(copilotHome(), 'session-state', id), {
            recursive: true,
            force: true,
          });
      },
    };
  }
  if (harness() === 'codex') {
    const bin = findCodex();
    if (!bin) return null;
    return { bin, argv: () => CODEX_ARGV, done: () => {} };
  }
  const bin = findClaude();
  if (!bin) return null;
  return { bin, argv: (...rest) => headlessArgv('--model', 'haiku', ...rest), done: () => {} };
}

/**
 * @param {HeadlessCli} cli
 * @param {string[]} argv
 * @param {string} input
 */
const exec = (cli, argv, input) =>
  execFileSync(cli.bin, argv, {
    input,
    encoding: 'utf8',
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
    // Never the target project's cwd: a worktree torn down under a detached worker makes the CLI
    // refuse to start at all. The call only reads stdin, so any real directory does.
    cwd: os.tmpdir(),
    env: { ...process.env, CLAUDE_DISTILL_CHILD: '1' }, // guard against recursive Stop hook
  });

/**
 * @param {string} out
 * @param {boolean} threw
 * @returns {Attempt}
 */
function attempt(out, threw) {
  const envelope = parseEnvelope(out);
  return {
    text: envelope ? envelope.text : out,
    usage: envelope?.usage ?? null,
    failed: threw || Boolean(envelope?.isError),
  };
}

/**
 * @param {HeadlessCli} cli
 * @param {Completion} req
 * @returns {Attempt[]}
 */
function attempts(cli, { call, prompt, usable }) {
  try {
    return [attempt(exec(cli, cli.argv('--output-format', 'json'), prompt), false)];
  } catch (e) {
    const err =
      /** @type {NodeJS.ErrnoException & { stdout?: string, stderr?: string, signal?: string }} */ (
        e
      );
    console.error(`distill: ${call} failed: ${err.message}`);
    // A billed run that fails still prints its envelope, and even plain text may hold the answer.
    const out = String(err.stdout ?? '');
    const first = attempt(out, true);
    // Retry only when nothing was salvaged and nothing proves the CLI understood the flag: either
    // proof means the call was billed, and a retry would double-bill it unrecorded. Codex takes no
    // --output-format, so its retry is the same call. Stub reproductions: docs/architecture.md.
    const billed =
      parseEnvelope(out) ||
      /total_cost_usd/.test(out) ||
      /total_cost_usd/.test(String(err.stderr ?? ''));
    if (!usable || usable(first.text) || billed || harness() === 'codex') return [first];
    if (err.code === 'ETIMEDOUT' || err.signal) return [first];
    try {
      console.error('distill: retrying without --output-format (no cost figure for this run)');
      return [first, attempt(exec(cli, cli.argv(), prompt), false)];
    } catch (e2) {
      console.error(`distill: retry failed: ${/** @type {Error} */ (e2).message}`);
      return [first];
    }
  }
}

/**
 * Production LLM: the session's own harness CLI, headless. `[]` when there is none.
 *
 * @returns {Llm}
 */
export function cliLlm() {
  return {
    async complete(req) {
      const cli = headlessCli();
      if (!cli) {
        console.error(`distill: ${harness()} CLI not found`);
        return [];
      }
      try {
        return attempts(cli, req);
      } finally {
        cli.done();
      }
    },
  };
}

/**
 * @typedef {string | Attempt[] | undefined} Reply
 * @typedef {Reply | ((prompt: string) => Reply)} Script
 */

/**
 * The fake: answers each call from a script and records every prompt. An unscripted call answers
 * `[]`, exactly as a missing CLI does.
 *
 * @param {{ extract?: Script, judge?: Script }} [script]
 */
export function scriptedLlm(script = {}) {
  /** @type {{ call: string, prompt: string }[]} */
  const prompts = [];
  return {
    prompts,
    /** @param {Completion} req @returns {Promise<Attempt[]>} */
    async complete({ call, prompt }) {
      prompts.push({ call, prompt });
      const s = script[call];
      const r = typeof s === 'function' ? s(prompt) : s;
      if (r === undefined) return [];
      return typeof r === 'string' ? [{ text: r, usage: null, failed: false }] : r;
    },
  };
}

/** `--dry-run`: three fixed insights, and no judge, so every merge pair merges. */
export const cannedLlm = () =>
  scriptedLlm({
    extract: JSON.stringify({
      patterns: [{ title: 'Dry run pattern', description: 'canned' }],
      mistakes: [{ title: 'Dry run mistake', error: 'e', fix: 'f' }],
      decisions: [{ title: 'Dry run decision', decision: 'd', why: 'w' }],
    }),
  });

// ---------------------------------------------------------------- index

// Nothing waits on a detached distillation, and the first one after a reboot is the one most likely
// to restate old lessons, so it waits for a cold daemon far longer than recall's 700 ms.
const SERVER_WAIT_MS = 60_000;
const SERVER_REQ_MS = 10_000;

/**
 * Production index: the search daemon's dupe request, and a `--index` run for refresh. A null
 * answer is final for that slug for the adapter's life: one slow start is one slow start.
 *
 * @returns {Index}
 */
export function daemonIndex() {
  /** @type {Set<string>} */
  const dead = new Set();
  return {
    async dupe({ card, slug, layer }) {
      // Lazy: the store loads node:sqlite, which the SessionEnd gate never needs. No index file
      // means nothing to compare against, and a daemon spawned to load it would buy a minute's
      // wait for a guaranteed null.
      const { indexPath } = await import('../../scripts/lib/index-store.mjs');
      if (!fs.existsSync(indexPath(slug))) dead.add(slug);
      if (dead.has(slug)) return null;
      // Any positive score, gated by the caller, so a written note still logs how close it came.
      const r = await dupe(
        { dupe: card, slug, layer, min: Number.MIN_VALUE },
        { waitMs: SERVER_WAIT_MS, reqMs: SERVER_REQ_MS },
      );
      if (!r) {
        dead.add(slug);
        return null;
      }
      return { best: r.best ?? null, vec: r.vec ?? null };
    },
    // --index is idempotent, exits before loading the model when nothing changed, and takes its
    // own lock, so racing the SessionStart refresh is safe.
    async refresh({ cwd, slug }) {
      const script = path.join(paths.scriptsDir, 'memory-semantic.mjs');
      if (!fs.existsSync(script)) return;
      try {
        execFileSync(process.execPath, [script, '--index', cwd, '--slug', slug], {
          encoding: 'utf8',
          timeout: 600_000,
          stdio: 'pipe',
          cwd: os.tmpdir(),
        });
        console.error('distill: refreshed the plugin semantic index');
      } catch (e) {
        console.error(
          `distill: semantic index refresh failed: ${/** @type {Error} */ (e).message}`,
        );
      }
    },
  };
}

/**
 * Never answers and never refreshes: `--dry-run`, and a machine without the semantic stack.
 *
 * @returns {Index}
 */
export function silentIndex() {
  return { dupe: async () => null, refresh: async () => {} };
}

/**
 * The fake. `answer` sees how many refreshes have happened, so it can model a stale snapshot.
 *
 * @param {(req: DupeRequest, refreshes: number) => DupeAnswer | null} [answer]
 */
export function fakeIndex(answer = () => null) {
  /** @type {DupeRequest[]} */
  const calls = [];
  /** @type {{ cwd: string, slug: string }[]} */
  const refreshes = [];
  return {
    calls,
    refreshes,
    /** @param {DupeRequest} req */
    async dupe(req) {
      calls.push(req);
      return answer(req, refreshes.length) ?? null;
    },
    /** @param {{ cwd: string, slug: string }} req */
    async refresh(req) {
      refreshes.push(req);
    },
  };
}

/**
 * Pull the result text and the usage figures out of a `--output-format json` envelope.
 *
 * Returns null for anything that is not an envelope, which is the FALLBACK signal: an older or
 * differently-configured CLI prints the model's answer as plain text, and losing every insight
 * because the wrapper shape changed would be a far worse trade than losing a cost figure.
 *
 * Cost is not estimated from the transcript, and this is why the issue's own estimation approach
 * was dropped: measured 2026-08-20, a headless run whose entire prompt was "Reply with only the
 * word ok." reported 9 input tokens but 18,078 cache-creation and 22,363 cache-read tokens, at
 * $0.0389. The bill is a near-fixed overhead of the headless session, so a character heuristic
 * over the transcript would have been wrong by orders of magnitude rather than merely imprecise.
 *
 * @param {string} raw
 * @returns {{ text: string, isError: boolean, usage: Record<string, number> | null } | null}
 */
export function parseEnvelope(raw) {
  // First brace to last, exactly as extractJson does, so a warning line printed before the envelope
  // does not hide it. Without this a prefixed envelope lost its cost figure AND handed the raw
  // envelope object back as "insights" — junk that only writeNotes' shape check discarded, having
  // first suppressed the retry by looking non-empty.
  const text = String(raw ?? '').trim();
  const copilot = copilotAnswer(text);
  if (copilot !== null) return { text: copilot, isError: false, usage: null };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) return null;
  let env;
  try {
    env = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  // `result` must be a STRING. The model's own answer is JSON too, so a bare object here is much
  // more likely to be the answer itself than an envelope, and treating it as one would hand the
  // brace extractor an empty string.
  if (!env || typeof env !== 'object' || typeof env.result !== 'string') return null;

  const u = env.usage;
  /** @type {Record<string, number>} */
  const usage = {};
  const put = (/** @type {string} */ k, /** @type {unknown} */ v) => {
    if (typeof v === 'number' && Number.isFinite(v)) usage[k] = v;
  };
  put('inTok', u?.input_tokens);
  put('cacheWriteTok', u?.cache_creation_input_tokens);
  put('cacheReadTok', u?.cache_read_input_tokens);
  put('outTok', u?.output_tokens);
  put('usd', env.total_cost_usd);
  // `is_error` is the CLI saying the run failed while still exiting 0 and still billing for it.
  // Reported so the cost line can say `error`: the money is real, the insights are not, and folding
  // it into the average of successful extractions would flatter both numbers.
  return {
    text: env.result,
    isError: env.is_error === true,
    usage: Object.keys(usage).length ? usage : null,
  };
}

/**
 * The last `assistant.message` of a Copilot `--output-format json` run, or null when `text` is not
 * one. No usage: Copilot bills in AI credits, not tokens or dollars, and a cost is never a guess.
 *
 * @param {string} text
 * @returns {string | null}
 */
export function copilotAnswer(text) {
  /** @type {string | null} */
  let answer = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"assistant.message"')) continue;
    try {
      const o = JSON.parse(line);
      if (o?.type === 'assistant.message' && typeof o.data?.content === 'string')
        answer = o.data.content;
    } catch {}
  }
  return answer;
}
