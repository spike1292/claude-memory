#!/usr/bin/env node
// Read-only stdio MCP server: one tool, memory_search. Usage: node scripts/memory-mcp.mjs
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as paths from '../hooks/lib/paths.mjs';
import { detach } from '../hooks/lib/hook-io.mjs';
import { CARD } from './lib/lexical.mjs';
import { MODEL_KEY } from './lib/memory-semantic.mjs';
import { serveStdio } from './lib/memory-mcp.mjs';

/** @param {string} dbFile */
function readCards(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return /** @type {import('./lib/vault-mcp.mjs').Card[]} */ (
      /** @type {unknown} */ (
        db.prepare('SELECT note, layer, text FROM chunks WHERE heading = ?').all(CARD)
      )
    );
  } finally {
    db.close();
  }
}

serveStdio(process.stdin, process.stdout, {
  dbDir: paths.stateDir('db'),
  sockPath: path.join(paths.stateDir('run'), `search-${MODEL_KEY}.sock`),
  defaultSlug: () => paths.projectKey(process.cwd()),
  readCards,
  spawn: () =>
    detach(process.execPath, [path.join(paths.scriptsDir, 'memory-semantic.mjs'), '--serve']) !==
    null,
  version: JSON.parse(fs.readFileSync(path.join(paths.pluginRoot, 'package.json'), 'utf8')).version,
});
