#!/usr/bin/env node
// Pipe filter after vault-memory-sync.sh: its plain stdout becomes SessionStart context JSON, so
// Copilot CLI injects it too (#217). argv[2] is the hook payload, which the script consumed; it
// names the harness. The script stays unported; see docs/rules-explained.md.
//
// It also writes the script's hook line (#278). Both ends of a pipe start together, so this
// process's `ms` spans the script's run. Empty stdout is an error: the script prints its block on
// every path but the child guard, and a child run stands down here first.
import { readStdin, payload, standDown, sessionContext, logHook, hookCwd } from './lib/hook-io.mjs';

const HOOK = 'vault-memory-sync';
const p = payload(process.argv[2]);
const text = readStdin().trim();
if (!standDown(HOOK, p)) {
  if (text) console.log(sessionContext(text));
  logHook({
    hook: HOOK,
    event: String(p.hook_event_name ?? 'SessionStart'),
    cwd: hookCwd(p),
    session: /** @type {string | undefined} */ (p.session_id),
    outcome: text ? 'ran' : 'error',
    reason: text ? undefined : 'vault-memory-sync.sh printed nothing',
    extra: text ? { bytes: Buffer.byteLength(text) } : undefined,
  });
}
