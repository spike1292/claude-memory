#!/usr/bin/env node
// Pipe filter after vault-memory-sync.sh: its plain stdout becomes SessionStart context JSON, so
// Copilot CLI injects it too (#217). argv[2] is the hook payload, which the script consumed; it
// names the harness. The script stays unported; see docs/rules-explained.md.
import { readStdin, payload, standDown, sessionContext } from './lib/hook-io.mjs';

const p = payload(process.argv[2]);
const text = readStdin().trim();
if (!standDown('session-context', p) && text) console.log(sessionContext(text));
