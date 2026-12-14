#!/usr/bin/env node
// Archive cold lesson notes. Usage: node scripts/memory-curate.mjs [--dry-run] [--json]
// Entry only: argv, stdout, exit code. The logic and its tests live in lib/memory-curate.mjs.
import * as paths from '../hooks/lib/paths.mjs';
import { curate } from './lib/memory-curate.mjs';

const argv = process.argv.slice(2);
const unknown = argv.filter((a) => a !== '--dry-run' && a !== '--json');
if (unknown.length) {
  console.error(`unknown argument: ${unknown[0]}\nusage: memory-curate.mjs [--dry-run] [--json]`);
  process.exit(1);
}
const dryRun = argv.includes('--dry-run');

let r;
try {
  r = curate({
    vault: dryRun ? paths.vault() : paths.requireVault(),
    logsDir: paths.stateDir('logs'),
    machines: paths.config().machines ?? [],
    dryRun,
  });
} catch (e) {
  console.error(`curate: ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}

if (argv.includes('--json')) console.log(JSON.stringify({ dryRun, ...r }));
else {
  for (const c of r.cold) console.log([c.rel, c.age, c.lastUsed ?? 'never'].join('\t'));
  console.log(
    dryRun
      ? `would archive ${r.cold.length}, kept ${r.kept}`
      : `archived ${r.archived}, kept ${r.kept}`,
  );
}
