#!/usr/bin/env node
// Read-only stdio MCP server: one tool, memory_search. Usage: node scripts/memory-mcp.mjs
import fs from 'node:fs';
import path from 'node:path';
import * as paths from '../hooks/lib/paths.mjs';
import { detach } from '../hooks/lib/hook-io.mjs';
import { MODEL_KEY } from './lib/memory-semantic.mjs';
import { readCards } from './lib/vault-mcp.mjs';
import { serveStdio } from './lib/memory-mcp.mjs';

serveStdio(process.stdin, process.stdout, {
  dbDir: paths.stateDir('db'),
  sockPath: path.join(paths.stateDir('run'), `search-${MODEL_KEY}.sock`),
  defaultSlug: () => paths.projectKey(process.cwd()),
  readCards,
  spawn: () =>
    detach(process.execPath, [path.join(paths.scriptsDir, 'memory-semantic.mjs'), '--serve']),
  version: JSON.parse(fs.readFileSync(path.join(paths.pluginRoot, 'package.json'), 'utf8')).version,
});
