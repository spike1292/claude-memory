#!/usr/bin/env node
// The `claude-memory` command (npm bin). Usage: claude-memory --help
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as paths from '../hooks/lib/paths.mjs';
import { resolve, versionWarning } from './lib/claude-memory.mjs';

const version = JSON.parse(
  fs.readFileSync(path.join(paths.pluginRoot, 'package.json'), 'utf8'),
).version;
const r = resolve(process.argv.slice(2), {
  scriptsDir: paths.scriptsDir,
  node: process.execPath,
  version,
});
if ('print' in r) {
  (r.code ? process.stderr : process.stdout).write(r.print + '\n');
  process.exit(r.code);
}
const warn = versionWarning(paths.memoryHome(), version);
if (warn) process.stderr.write(warn + '\n');
const child = spawnSync(r.cmd, r.args, { stdio: 'inherit' });
if (child.error) {
  process.stderr.write(`claude-memory: ${child.error.message}\n`);
  process.exit(1);
}
process.exit(child.status ?? 1);
