#!/usr/bin/env node
// The `claude-memory` command (npm bin). Usage: claude-memory --help
import fs from 'node:fs';
import path from 'node:path';
import { constants } from 'node:os';
import { spawnSync } from 'node:child_process';
import * as paths from '../hooks/lib/paths.mjs';
import { logAction } from '../hooks/lib/hook-io.mjs';
import { resolve, versionWarning } from './lib/claude-memory.mjs';

const version = JSON.parse(
  fs.readFileSync(path.join(paths.pluginRoot, 'package.json'), 'utf8'),
).version;
const argv = process.argv.slice(2);
const r = resolve(argv, {
  scriptsDir: paths.scriptsDir,
  node: process.execPath,
  version,
});
if ('print' in r) {
  (r.code ? process.stderr : process.stdout).write(r.print + '\n');
  process.exitCode = r.code;
} else {
  const dryRun = ['prune', 'curate'].includes(argv[0]) && argv.includes('--dry-run');
  const warn = dryRun ? null : versionWarning(paths.memoryHome(), version);
  if (warn) process.stderr.write(warn + '\n');
  const child = spawnSync(r.cmd, r.args, { stdio: 'inherit' });
  if (child.error) {
    process.stderr.write(`claude-memory: ${child.error.message}\n`);
  }
  process.exitCode = child.signal ? 128 + constants.signals[child.signal] : (child.status ?? 1);
  if (!dryRun && argv[0] !== 'doctor')
    logAction({
      kind: 'cli',
      action: argv[0],
      cwd: process.cwd(),
      ms: performance.now(),
      outcome: process.exitCode === 0 ? 'ran' : 'error',
      reason: process.exitCode === 0 ? undefined : `exit ${process.exitCode}`,
    });
}
