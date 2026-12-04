#!/usr/bin/env node
// Set up machine-local state, the embedding model and the index. Usage: memory-setup.mjs --help
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as paths from '../hooks/lib/paths.mjs';
import { isPluginInstall } from './lib/share-modules.mjs';
import { USAGE, parseSetupArgs, setup } from './lib/memory-setup.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`usage: ${USAGE}`);
  process.exit(0);
}
const opts = parseSetupArgs(argv, process.cwd());
if ('error' in opts) {
  console.error(`${opts.error}\nusage: ${USAGE}`);
  process.exit(1);
}
process.exitCode = setup(opts, {
  home: paths.memoryHome(),
  nodeVersion: process.versions.node,
  pluginInstall: isPluginInstall(paths.pluginRoot),
  resolveVault: paths.vault,
  run: (script, args, model) => {
    const r = spawnSync(process.execPath, [path.join(paths.scriptsDir, script), ...args], {
      env: { ...process.env, MEMORY_SEMANTIC_MODEL: process.env.MEMORY_SEMANTIC_MODEL || model },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    return { code: r.status ?? 1, out: r.stdout ?? '' };
  },
  print: (l) => console.log(l),
});
