import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeConfig, parseSetupArgs, setup } from './memory-setup.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mem-setup-'));

/** @param {string} home @param {{ failOn?: string }} [o] */
function deps(home, { failOn } = {}) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[][]} */
  const runs = [];
  return {
    lines,
    runs,
    deps: {
      home,
      nodeVersion: '22.12.0',
      pluginInstall: false,
      resolveVault: (/** @type {{ vault?: string }} */ c) =>
        c.vault ?? path.join(home, 'no-default'),
      /** @param {string} script @param {string[]} args */
      run: (script, args) => {
        runs.push([script, ...args]);
        if (failOn && [script, ...args].includes(failOn)) return { code: 1, out: 'boom\n' };
        if (args[0] === '--check-embedding')
          return { code: 0, out: 'model bge-m3  batch=1\n  OK\n' };
        if (args[0] === '--index') return { code: 0, out: 'indexed 2 notes\n' };
        return { code: 0, out: '' };
      },
      /** @param {string} l */
      print: (l) => lines.push(l),
    },
  };
}

test('setup twice: same config, every step ok, second run writes nothing', () => {
  const home = tmp();
  const vault = path.join(home, 'vault');
  const opts = { vault, model: 'bge-m3', force: false };
  const a = deps(home);
  assert.equal(setup(opts, a.deps), 0);
  const first = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
  assert.deepEqual(JSON.parse(first), { vault, model: 'bge-m3' });
  for (const d of ['db', 'models', 'logs', 'run', 'eval'])
    assert.ok(fs.statSync(path.join(home, d)).isDirectory());
  assert.ok(fs.existsSync(vault));
  assert.deepEqual(a.runs, [
    ['slim-install.mjs'],
    ['memory-semantic.mjs', '--check-embedding'],
    ['memory-semantic.mjs', '--index', '--vault', vault],
  ]);

  const b = deps(home);
  assert.equal(setup(opts, b.deps), 0);
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), first);
  assert.match(b.lines.find((l) => l.includes('config')) ?? '', /unchanged/);
  assert.ok(
    b.lines.every((l) => !l.startsWith('FAIL')),
    b.lines.join('\n'),
  );
});

test('an existing key is kept unless --force', () => {
  const home = tmp();
  const cfg = path.join(home, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ vault: home, recall: true }));
  const d = deps(home);
  assert.equal(setup({ vault: path.join(home, 'other'), force: false }, d.deps), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')), { vault: home, recall: true });
  assert.match(d.lines.at(-1) ?? '', /^FAIL .*--force/);
  assert.deepEqual(d.runs, []);

  assert.equal(setup({ vault: path.join(home, 'other'), force: true }, deps(home).deps), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')), {
    vault: path.join(home, 'other'),
    recall: true,
  });
});

test('a missing vault that was not named on the command line fails', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  const d = deps(home);
  assert.equal(setup({ force: false }, d.deps), 1);
  assert.match(d.lines.at(-1) ?? '', /^FAIL\s+vault .*--vault/);
});

test('a failed model check stops before the index', () => {
  const home = tmp();
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, '{"model":"bge-m3","recall":true}');
  const d = deps(home, { failOn: '--check-embedding' });
  assert.equal(setup({ vault: path.join(home, 'v'), model: 'e5-multi', force: true }, d.deps), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"model":"bge-m3","recall":true}');
  assert.match(d.lines.at(-1) ?? '', /^FAIL\s+model\s+boom/);
  assert.ok(!d.runs.some((r) => r.includes('--index')));
});

test('unparseable config.json is never overwritten', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'config.json'), '{ nope');
  assert.equal(setup({ vault: home, force: true }, deps(home).deps), 1);
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), '{ nope');
});

test('valid JSON that is not an object is preserved', () => {
  const home = tmp();
  const file = path.join(home, 'config.json');
  for (const text of ['17', 'null', '[]']) {
    fs.writeFileSync(file, text);
    assert.equal(setup({ vault: home, force: false }, deps(home).deps), 1);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('a failed slim process stops before embedding', () => {
  const home = tmp();
  const d = deps(home, { failOn: 'slim-install.mjs' });
  assert.equal(setup({ vault: home, force: false }, d.deps), 1);
  assert.match(d.lines.at(-1) ?? '', /^FAIL\s+slim\s+boom/);
  assert.deepEqual(d.runs, [['slim-install.mjs']]);
});

test('old node fails first', () => {
  const home = tmp();
  const d = deps(home);
  assert.equal(setup({ force: false }, { ...d.deps, nodeVersion: '22.4.0' }), 1);
  assert.match(d.lines[0], /^FAIL\s+node/);
});

test('parseSetupArgs', () => {
  assert.deepEqual(parseSetupArgs(['--vault', 'v', '--force'], '/x'), {
    vault: '/x/v',
    force: true,
  });
  assert.ok('error' in parseSetupArgs(['--vault'], '/x'));
  assert.ok('error' in parseSetupArgs(['--model', 'nope'], '/x'));
  assert.ok('error' in parseSetupArgs(['stray'], '/x'));
});

test('mergeConfig', () => {
  assert.deepEqual(mergeConfig({ a: 1 }, { b: 'x' }, false), {
    config: { a: 1, b: 'x' },
    changed: ['b=x'],
    conflicts: [],
  });
  assert.deepEqual(mergeConfig({ b: 'y' }, { b: 'x' }, false).conflicts, ['b="y"']);
});
