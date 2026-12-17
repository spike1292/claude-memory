#!/usr/bin/env node
// SessionEnd + Stop entry. Two modes, one file:
//
//   no argv  -> GATE. Reads the hook payload on stdin, decides, and detaches the worker below.
//   argv     -> WORKER. Distils one transcript into Obsidian Insight notes.
//               `--dry-run` first: canned insights, no LLM call, no index.
//
// The gate re-invokes this same path, so the argv form is a contract — keep it.
import { readStdin, payload, hookCwd, logHook } from './lib/hook-io.mjs';
import { gate, gateOutcome } from './lib/distill-gate.mjs';

const dryRun = process.argv[2] === '--dry-run';
const argv = process.argv.slice(dryRun ? 3 : 2);

if (argv.length >= 2) {
  // Loaded here, not at the top: the gate runs on every Stop and needs neither.
  const { distill, reconcileFields } = await import('./lib/distill-session.mjs');
  const { cannedLlm, cliLlm, daemonIndex, silentIndex } = await import(
    './lib/distill-adapters.mjs'
  );
  // WORKER. It logs its own line rather than being wrapped by a supervisor process: the gate's
  // duration is a decision and this one is the distillation, and `process.on('exit')` catches every
  // way this process can end short of a signal — including a throw, which exits non-zero.
  /** @type {import('./lib/hook-io.mjs').HookOutcome} */
  let outcome = 'error';
  /** @type {string | undefined} */
  let reason;
  /** @type {Awaited<ReturnType<typeof distill>> | undefined} */
  let r;
  process.on('exit', () =>
    logHook({
      hook: 'distill-session',
      event: 'worker',
      cwd: argv[1],
      session: process.env.MEMORY_HOOK_SESSION,
      outcome,
      reason,
      // appendJsonl() would re-derive the slug from argv[1], which may be gone (#138).
      extra: {
        ...(argv[2] ? { slug: argv[2] } : {}),
        ...(r ? reconcileFields(r) : {}),
        ...(r?.redacted ? { redacted: r.redacted } : {}),
      },
    }),
  );
  try {
    r = await distill(argv[0], argv[1], {
      key: argv[2],
      llm: dryRun ? cannedLlm() : cliLlm(),
      index: dryRun ? silentIndex() : daemonIndex(),
      session: process.env.MEMORY_HOOK_SESSION,
    });
  } catch (e) {
    // Caught only to RECORD it, then rethrown: the exit code and the stack in distill.log are
    // unchanged. Without this an `error` row printed no reason at all, in the same report round
    // that added the reason column so an error row could be read.
    reason = String(/** @type {Error} */ (e)?.message ?? e);
    throw e;
  }
  outcome = 'ran';
  reason = r
    ? `wrote ${r.written}, merged ${r.merged}` +
      (r.declined ? `, declined ${r.declined}` : '') +
      (r.capped ? `, capped ${r.capped}` : '') +
      (r.skipped ? `, skipped ${r.skipped}` : '')
    : 'nothing to distil';
  if (r)
    console.log(
      `distill: wrote ${r.written} note(s), merged ${r.merged} into existing` +
        // Omitted when zero, like every other optional field in this log: a mark that never fires
        // should not add a column, but a mark that fires must never be invisible.
        (r.declined ? `, declined ${r.declined} (reconcile: manual)` : '') +
        (r.capped ? `, dropped ${r.capped} over the per-session cap` : '') +
        (r.skipped ? `, skipped ${r.skipped} the harness enforces` : '') +
        `, for ${r.slug}`,
    );
} else if (argv.length === 1 || dryRun) {
  console.error(
    'usage: distill-session.mjs [--dry-run] <transcript> <cwd> [project-key]   (or no args to gate on stdin)',
  );
  process.exit(1);
} else {
  // GATE only. The worker half above writes the second line itself — same session id, carried in
  // MEMORY_HOOK_SESSION, and a duration that is the distillation rather than this decision.
  const p = payload(readStdin());
  const plan = gate(p);
  logHook({
    hook: 'distill-session',
    event: String(p.hook_event_name ?? ''),
    cwd: hookCwd(p),
    session: /** @type {string|undefined} */ (p.session_id),
    outcome: gateOutcome(plan),
    reason: plan.run ? `${plan.lines} lines` : plan.reason,
  });
}
