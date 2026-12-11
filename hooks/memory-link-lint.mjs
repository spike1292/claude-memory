#!/usr/bin/env node
// SessionStart entry: name the L1 notes reachable only from the MOC, once a day the duplicate pairs,
// and tell the user when the vault has stopped pushing.
//
// Thin on purpose: stdin, cwd and stdout. Logic and tests live in lib/.
// hooks.json points at this path, so it is a contract — keep it.
import { readStdin, payload, hookCwd, logHook, standDown, sessionContext } from './lib/hook-io.mjs';
import { lint } from './lib/memory-link-lint.mjs';
import { dupeReport } from './lib/dupe-report.mjs';
import { pushWarning } from './lib/vault-push-check.mjs';

// readStdin() and not `new Response(process.stdin)` — the web-streams path costs ~18 ms of runtime
// bootstrap per hook. See docs/decisions/2026-08-20-hook-startup-cost.md.
const p = payload(readStdin());
if (standDown('memory-link-lint', p)) process.exit(0);
const cwd = hookCwd(p);

// A SessionStart hook must never break a session.
/** @type {import('./lib/hook-io.mjs').HookOutcome} */
let outcome = 'ran';
/** @type {string | undefined} */
let reason;
/** @type {Record<string, number> | undefined} */
let extra;
try {
  const push = pushWarning();
  const text = [push, lint(cwd), await dupeReport(cwd)].filter(Boolean).join('\n\n');
  if (text) console.log(sessionContext(text, push));
  reason = text ? 'reported' : 'nothing to report';
  // What this hook COSTS the session, in bytes of context window. Omitted rather than logged as 0
  // when it injects nothing, so "injected nothing" and "was not measuring yet" stay distinguishable
  // — a week of older log files sits in the reader's window.
  if (text) extra = { bytes: Buffer.byteLength(text) };
} catch (e) {
  outcome = 'error';
  reason = String(/** @type {Error} */ (e)?.message ?? e);
}

// This hook is the one whose cost depends on the vault: 74 ms in this repo, 10.9 s on a 49-note
// project, against a 10 s timeout. Its duration is the reason the log exists.
logHook({
  hook: 'memory-link-lint',
  event: String(p.hook_event_name ?? ''),
  cwd,
  session: /** @type {string|undefined} */ (p.session_id),
  outcome,
  reason,
  extra,
});
