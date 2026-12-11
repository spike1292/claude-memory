#!/usr/bin/env node
// Read-only stdio MCP server: one tool, memory_search. Usage: node scripts/memory-mcp.mjs
import fs from 'node:fs';
import path from 'node:path';
import * as paths from '../hooks/lib/paths.mjs';
import { appendJsonl } from '../hooks/lib/hook-io.mjs';
import { serveStdio } from './lib/memory-mcp.mjs';
// Exits on an unknown model, on stderr, before the protocol owns stdout.
import './lib/memory-semantic.mjs';

serveStdio(process.stdin, process.stdout, {
  defaultSlug: () => paths.projectKey(process.cwd()),
  onHits: (slug, notes) => appendJsonl('search', process.cwd(), { slug, notes }),
  version: JSON.parse(fs.readFileSync(path.join(paths.pluginRoot, 'package.json'), 'utf8')).version,
});
