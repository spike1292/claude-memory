import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COMMANDS, resolve, versionWarning } from './claude-memory.mjs';
import { tsvLines } from './memory-semantic.mjs';

const scriptsDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const env = { scriptsDir, node: 'node', version: '9.9.9' };

test('every subcommand points at a script that exists', () => {
  for (const [name, c] of Object.entries(COMMANDS))
    assert.ok(fs.existsSync(path.join(scriptsDir, c.script)), `${name} -> ${c.script}`);
});

test('search joins the words into one query and defaults to TSV', () => {
  const r = resolve(['search', 'why', 'batch', 'one', '-k', '3'], env);
  assert.deepEqual(r, {
    cmd: 'node',
    args: [
      path.join(scriptsDir, 'memory-semantic.mjs'),
      '--query',
      'why batch one',
      '-k',
      '3',
      '--tsv',
    ],
  });
});

test('search --json asks for JSON instead of TSV', () => {
  const r = resolve(['search', 'x', '--json'], env);
  assert.ok('args' in r);
  assert.deepEqual(r.args.slice(-1), ['--json']);
  assert.ok(!r.args.includes('--tsv'));
});

test('search with no query is a usage error, not a spawn', () => {
  const r = resolve(['search'], env);
  assert.ok('print' in r && r.code === 1 && /usage: claude-memory search/.test(r.print));
});

test('search with a trailing flag and no value is a usage error', () => {
  for (const f of ['-k', '--slug', '--vault']) {
    for (const tail of [[], ['--json']]) {
      const r = resolve(['search', 'q', f, ...tail], env);
      assert.ok('print' in r && r.code === 1 && r.print.includes(`${f} needs a value`), f);
    }
  }
});

test('doctor runs under bash, the rest under node', () => {
  const d = resolve(['doctor', '--hooks'], env);
  assert.deepEqual(d, { cmd: 'bash', args: [path.join(scriptsDir, 'doctor.sh'), '--hooks'] });
  const m = resolve(['mark', '--unmark', 'a'], env);
  assert.deepEqual(m, {
    cmd: 'node',
    args: [path.join(scriptsDir, 'memory-mark.mjs'), '--unmark', 'a'],
  });
});

test('--help lists every command; <cmd> --help prints its usage; unknown fails', () => {
  const top = resolve(['--help'], env);
  assert.ok('print' in top && top.code === 0);
  for (const k of Object.keys(COMMANDS)) assert.match(top.print, new RegExp(`^  ${k} `, 'm'));
  const sub = resolve(['merge', '--help'], env);
  assert.ok('print' in sub && sub.code === 0 && sub.print.startsWith('usage: claude-memory merge'));
  for (const name of ['nope', 'constructor', '__proto__']) {
    const bad = resolve([name], env);
    assert.ok('print' in bad && bad.code === 1 && bad.print.includes(`unknown command: ${name}`));
  }
});

test('the entry prints help without touching state', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(scriptsDir, 'claude-memory.mjs'), '--help'],
    {
      encoding: 'utf8',
    },
  );
  assert.match(out, /^claude-memory \d+\.\d+\.\d+/);
  assert.match(out, /^ {2}search /m);
});

test('versionWarning fires once per version pair and never when they match', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ver-'));
  try {
    assert.equal(versionWarning(home, '1.0.0'), null, 'no plugin-root: silent');
    const root = path.join(home, 'plugin');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"1.0.0"}');
    fs.writeFileSync(path.join(home, 'plugin-root'), root);
    assert.equal(versionWarning(home, '1.0.0'), null);
    assert.match(
      versionWarning(home, '1.1.0') ?? '',
      /CLI is 1\.1\.0, installed plugin is 1\.0\.0/,
    );
    assert.equal(versionWarning(home, '1.1.0'), null, 'second call is silent');
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":{"toString":null}}');
    assert.equal(versionWarning(home, '1.2.0'), null, 'invalid version is ignored');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('search treats a mode flag as query text and passes through the child failure', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-search-'));
  try {
    const child = spawnSync(
      process.execPath,
      [
        path.join(scriptsDir, 'claude-memory.mjs'),
        'search',
        '--slug',
        'synthetic',
        '--',
        '--index',
      ],
      { encoding: 'utf8', env: { ...process.env, CLAUDE_MEMORY_HOME: home, CLAUDE_VAULT: home } },
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /no index for synthetic/);
    assert.equal(fs.existsSync(path.join(home, 'db')), false, 'a read created state');
    const logs = path.join(home, 'logs');
    const [file] = fs.readdirSync(logs).filter((f) => f.startsWith('actions-'));
    const line = fs.readFileSync(path.join(logs, file), 'utf8');
    const rec = JSON.parse(line);
    assert.equal(rec.kind, 'cli');
    assert.equal(rec.action, 'search');
    assert.equal(rec.outcome, 'error');
    assert.equal(rec.reason, 'exit 1');
    assert.ok(!line.includes('--index'), 'the query is never logged (#278)');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('tsvLines uses the indexed path and escapes field and row delimiters', () => {
  const lines = tsvLines([
    {
      r: {
        note: 'a',
        layer: 'Mistakes',
        heading: 'h',
        text: 'one\ttwo\r\nthree  ',
        file: '/custom/a\tb\r\nc\\d.md',
      },
      s: 0.51234,
    },
    { r: { note: 'gone', layer: 'Memory', heading: 'h', text: 'x' }, s: 0.1 },
  ]);
  assert.deepEqual(lines, [
    ['0.512', 'Mistakes', '/custom/a\\tb\\r\\nc\\\\d.md', 'one two three'].join('\t'),
    ['0.100', 'Memory', 'gone', 'x'].join('\t'),
  ]);
});
