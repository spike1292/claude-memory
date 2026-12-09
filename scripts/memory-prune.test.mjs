import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('CLI dry run leaves cold state and an older index untouched', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-prune-cli-'));
  const logs = path.join(vault, 'Logs', 'repo');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, '2020-01-01-old.md'), 'log');
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const home = path.join(vault, 'state');
  const cwd = path.join(vault, 'repo');
  fs.mkdirSync(cwd);
  assert.equal(spawnSync('git', ['init', cwd]).status, 0);
  const cli = fileURLToPath(new URL('./claude-memory.mjs', import.meta.url));
  const run = () =>
    spawnSync(process.execPath, [cli, 'prune', '--dry-run'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        CLAUDE_MEMORY_HOME: home,
        CLAUDE_VAULT: vault,
        MEMORY_SEMANTIC_MODEL: 'bge-m3',
      },
    });
  const cold = run();
  assert.equal(cold.status, 1, cold.stderr);
  assert.match(cold.stdout, /no index for repo/);
  assert.ok(!fs.existsSync(home));

  const plugin = path.join(vault, 'plugin');
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, 'package.json'), '{"version":"1.0.0-test"}');
  const dir = path.join(home, 'db');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'plugin-root'), plugin);
  const file = path.join(dir, 'semantic-repo-bge-m3.db');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE chunks (file TEXT, heading TEXT, note TEXT, layer TEXT, text TEXT, vec BLOB, mtime INTEGER)',
  );
  db.close();
  const before = fs.readFileSync(file);
  const warm = run();
  assert.equal(warm.status, 0, warm.stdout + warm.stderr);
  assert.match(warm.stdout, /would archive 1/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(home), ['db', 'plugin-root']);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  assert.ok(fs.existsSync(path.join(vault, 'Logs', 'repo', '2020-01-01-old.md')));

  const wal = new DatabaseSync(file);
  wal.exec('PRAGMA journal_mode = WAL');
  wal.close();
  const walBefore = fs.readFileSync(file);
  const refused = run();
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /WAL-mode index/);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  assert.deepEqual(fs.readFileSync(file), walBefore);
});
