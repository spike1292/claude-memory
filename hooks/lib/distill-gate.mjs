// The distiller's gate: decide on a SessionEnd or Stop payload, then detach the worker. Kept apart
// from distill-session.mjs so the gate, which runs on every Stop, does not load the distiller.
import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.mjs';
import {
  countLines,
  detach,
  markerPath,
  nowSeconds,
  readMarker,
  requireHookCwd,
  withinDebounce,
  writeMarker,
  CHILD_RUN,
  isChildRun,
  copilotHome,
} from './hook-io.mjs';

/** project_key via paths.mjs, the one resolver. Falls back to the cwd-slug when git is
 *  unavailable — a hook must get an answer, never an exception.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function projectKey(cwd) {
  try {
    return paths.projectKey(cwd);
  } catch {
    return paths.legacyKey(cwd);
  }
}

/**
 * @typedef {{ run: false, reason: string, lines?: number }} SkipGate
 * @typedef {{ run: true, transcript: string, marker: string, linesMarker: string, now: number, lines: number }} RunGate
 * @typedef {SkipGate | (RunGate & { spawned?: boolean })} GatePlan
 */

/** Below this a session has no lesson in it; distilling would be noise with an LLM call attached. */
export const MIN_MESSAGES = 15;
/** Stop only distils a LONG session — a normal one ends via SessionEnd first. */
export const STOP_MIN_MESSAGES = 400;
/** …and at most this often, so a hard-killed long session loses at most two hours of lessons. */
export const STOP_DEBOUNCE_SECONDS = 7200;

// Constants because gateOutcome() decides on them. Two literals — one in the plan, one in the
// mapper — drift apart silently: reword one and a recursion guard starts reporting as a hook that
// ran, with every test still green.
export const GATE_REASONS = {
  child: CHILD_RUN,
  stopActive: 'stop_hook_active',
  debounced: 'stop: debounced',
  endCovered: 'session end: already distilled',
  stopShort: 'stop: session too short',
  trivial: 'trivial session',
  notAFile: 'transcript not a file',
  noTranscript: 'no transcript path',
  badTranscript: 'transcript missing',
  noPrompt: 'session end: no transcript (no prompt)',
  noCwd: 'no cwd',
};

/**
 * Copilot CLI's SessionEnd payload carries no `transcript_path`; its Stop payload shows where the
 * file lives (#217).
 *
 * @param {import('./hook-io.mjs').HookPayload | null | undefined} p
 * @returns {string | undefined}
 */
export function copilotTranscript(p) {
  const sid = String(p?.session_id ?? '');
  if (p?.hook_event_name !== 'SessionEnd' || !/^[\w-]+$/.test(sid)) return undefined;
  const file = path.join(copilotHome(), 'session-state', sid, 'events.jsonl');
  return fs.existsSync(file) ? file : undefined;
}

/**
 * Decide whether this event should distil, without spawning or writing.
 *
 * Dual trigger, and the two are not the same job:
 *   - SessionEnd is authoritative and always runs on a non-trivial session. Once per session keeps
 *     Insights signal-dense; distilling per turn would bury the lessons in churn.
 *   - Stop is a CRASH FALLBACK. It fires constantly during normal work, so it is gated hard.
 *
 * @param {import('./hook-io.mjs').HookPayload | null | undefined} p
 * @param {{ now?: number }} [options]
 * @returns {GatePlan}
 */
export function gatePlan(p, { now = nowSeconds() } = {}) {
  // The headless extractor runs as a `claude` session, whose Stop fires this hook again. Without
  // this the distiller distils its own distillation, recursively.
  if (isChildRun()) return { run: false, reason: GATE_REASONS.child };
  // Claude Code's own Stop-loop guard. Absent on SessionEnd, harmless there.
  if (p?.stop_hook_active === true) return { run: false, reason: GATE_REASONS.stopActive };
  // Same shape as a missing transcript: the payload is this hook's only source of scope, and
  // spawning the worker with a guessed cwd would write into whatever project happens to be
  // current rather than the one the session ran in. requireHookCwd() is the write-path check;
  // the gate itself still never blocks, it only declines to spawn.
  try {
    requireHookCwd(p);
  } catch {
    return { run: false, reason: GATE_REASONS.noCwd };
  }

  const transcript = p?.transcript_path || copilotTranscript(p);
  if (!transcript) return { run: false, reason: GATE_REASONS.noTranscript };
  try {
    if (!fs.statSync(transcript).isFile()) return { run: false, reason: GATE_REASONS.notAFile };
  } catch (e) {
    // Claude Code writes no transcript until the first prompt, so an empty session ends without one.
    if (
      p?.hook_event_name === 'SessionEnd' &&
      /** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT'
    )
      return { run: false, reason: GATE_REASONS.noPrompt };
    return { run: false, reason: GATE_REASONS.badTranscript };
  }

  const lines = countLines(transcript);
  if (lines < MIN_MESSAGES) return { run: false, reason: GATE_REASONS.trivial, lines };

  const sid = p?.session_id || 'nosession';
  const marker = markerPath(`distill-${sid}`);
  const linesMarker = markerPath(`distill-${sid}-lines`);

  if (p?.hook_event_name !== 'SessionEnd') {
    if (lines < STOP_MIN_MESSAGES) return { run: false, reason: GATE_REASONS.stopShort, lines };
    if (withinDebounce(readMarker(marker), STOP_DEBOUNCE_SECONDS, now))
      return { run: false, reason: GATE_REASONS.debounced, lines };
  } else {
    // A Stop run that already read all but a trivial tail: a second worker on it only writes
    // duplicates, since its reconcile cannot see notes the first has not indexed yet (#139).
    // Unknown coverage runs: no lines marker (a run that predates it), a shorter transcript than
    // the one marked, or no session id, whose marker every id-less session shares.
    const covered = p?.session_id ? readMarker(linesMarker) : 0;
    if (covered > 0 && lines >= covered && lines - covered < MIN_MESSAGES)
      return { run: false, reason: GATE_REASONS.endCovered, lines };
  }

  return { run: true, transcript, marker, linesMarker, now, lines };
}

/**
 * The worker's argv. The key is resolved HERE because the gate runs while `cwd` still exists; a
 * worktree tool may delete it before the detached worker gets to git (#138).
 *
 * @param {string} transcript
 * @param {string} cwd
 * @returns {string[]}
 */
export function workerArgs(transcript, cwd) {
  return [path.join(paths.hooksDir, 'distill-session.mjs'), transcript, cwd, projectKey(cwd)];
}

/** @param {RunGate} plan */
export function recordRun(plan) {
  writeMarker(plan.marker, plan.now);
  writeMarker(plan.linesMarker, plan.lines);
}

/**
 * Gate, then detach the worker.
 *
 * The worker is this module's own entry, re-invoked with argv — one file, two modes, because the
 * gate and the work are the same hook and splitting them into two entries would put the contract
 * in two places.
 *
 * @param {import('./hook-io.mjs').HookPayload | null | undefined} p
 * @returns {GatePlan}
 */
export function gate(p) {
  const plan = gatePlan(p);
  if (!plan.run) return plan;
  recordRun(plan);
  // gatePlan already refused to run without a cwd, so this never throws in practice.
  const cwd = requireHookCwd(p);
  const pid = detach(process.execPath, workerArgs(plan.transcript, cwd), {
    cwd,
    logFile: path.join(paths.stateDir('logs'), 'distill.log'),
    env: { MEMORY_HOOK_SESSION: p?.session_id },
  });
  // The spawn is the only part of this gate that can fail, and it fails ASYNCHRONOUSLY: a null pid
  // is the one signal there is. Ignoring it meant logging `spawned` for a run that never started —
  // a healthy-looking column with nothing anywhere to contradict it, which is the exact failure the
  // outcome field exists to end.
  return { ...plan, spawned: pid != null };
}

/**
 * The gate's outcome, for the hook log.
 *
 * `stop_hook_active` is Claude Code's own recursion guard and `child run` is ours (`isChildRun()`,
 * a headless `claude` any of our hooks started), so both are the same story: a recursion guard.
 *
 * Every value in GATE_REASONS is mapped, and a test proves gatePlan can emit nothing else — so the
 * trailing `ran` is unreachable for a skip today. It is the default for a reason ADDED without a
 * mapping here, which is precisely the drift that shipped once already; treat landing on it as the
 * bug, not as the intended behaviour of a new branch.
 *
 * @param {GatePlan} plan
 * @returns {import('./hook-io.mjs').HookOutcome}
 */
export function gateOutcome(plan) {
  // `spawned` is set by the acting wrapper from detach()'s pid. Absent means nobody acted, and the
  // loud reading is the right default: a false `error` is a question, a false `spawned` is the
  // silent lie this log exists to end.
  if (plan.run) return plan.spawned ? 'spawned' : 'error';
  if (plan.reason === GATE_REASONS.child || plan.reason === GATE_REASONS.stopActive)
    return 'child-guard';
  // Every stand-down on a line count or a timer is `debounced`. They fire on nearly every assistant
  // turn, and as `ran` — "did its work" — they made the busiest hook in the log look like the most
  // productive one while burying the SessionEnd run that does the work.
  if (
    plan.reason === GATE_REASONS.debounced ||
    plan.reason === GATE_REASONS.endCovered ||
    plan.reason === GATE_REASONS.stopShort ||
    plan.reason === GATE_REASONS.trivial ||
    plan.reason === GATE_REASONS.noPrompt
  )
    return 'debounced';
  // A transcript that is absent or unreadable is this hook's missing dependency: Claude Code hands
  // it the path, and if that stops arriving the distiller is permanently dead while exiting 0 and
  // printing nothing. Reporting it as `ran` would hide exactly the outage worth seeing.
  if (
    plan.reason === GATE_REASONS.noTranscript ||
    plan.reason === GATE_REASONS.badTranscript ||
    plan.reason === GATE_REASONS.notAFile ||
    plan.reason === GATE_REASONS.noCwd
  )
    return 'noop-missing-dep';
  return 'ran';
}
