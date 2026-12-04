#!/usr/bin/env node
// Archive old logs, refresh the index, list candidate duplicates. Usage: memory-prune.mjs --help
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as paths from '../hooks/lib/paths.mjs';
import { parseDays } from './lib/prune-logs.mjs';
import { USAGE, parsePruneArgs, prune } from './lib/memory-prune.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`usage: ${USAGE}\n\nPRUNE_DAYS=N changes the 90-day log window.`);
  process.exit(0);
}
const opts = parsePruneArgs(argv);
if ('error' in opts) {
  console.error(`${opts.error}\nusage: ${USAGE}`);
  process.exit(1);
}
const days = parseDays(process.env.PRUNE_DAYS ?? '');
if (!Number.isInteger(days)) {
  console.error(`PRUNE_DAYS must be a whole number of days, got: ${process.env.PRUNE_DAYS}`);
  process.exit(1);
}
const semantic = path.join(paths.scriptsDir, 'memory-semantic.mjs');
process.exitCode = prune(
  { slug: opts.slug || paths.projectKey(process.cwd()), dryRun: opts.dryRun },
  {
    vault: paths.vault(),
    days,
    exists: (d) => fs.existsSync(d) && fs.statSync(d).isDirectory(),
    run: (args) => {
      const r = spawnSync(process.execPath, [semantic, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: r.status ?? 1, out: (r.stdout ?? '') + (r.status ? (r.stderr ?? '') : '') };
    },
    print: (l) => console.log(l),
  },
);
