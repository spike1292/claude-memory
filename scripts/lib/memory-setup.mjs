import fs from 'node:fs';
import path from 'node:path';
import { readConfig } from '../../hooks/lib/paths.mjs';
import { MODELS } from './models.mjs';

export const USAGE = 'memory-setup.mjs [--vault <path>] [--model <name>] [--force]';
const STATE_DIRS = ['db', 'models', 'logs', 'run', 'eval'];

/**
 * @param {string[]} argv
 * @param {string} cwd
 * @returns {{ vault?: string, model?: string, force: boolean } | { error: string }}
 */
export function parseSetupArgs(argv, cwd) {
  /** @type {{ vault?: string, model?: string, force: boolean }} */
  const out = { force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') out.force = true;
    else if (a === '--vault' || a === '--model') {
      const v = argv[i + 1];
      if (!v || v.startsWith('-')) return { error: `${a} needs a value` };
      i++;
      if (a === '--vault') out.vault = path.resolve(cwd, v);
      else if (!Object.hasOwn(MODELS, v))
        return { error: `unknown model ${v} — one of: ${Object.keys(MODELS).join(', ')}` };
      else out.model = v;
    } else return { error: `unknown argument: ${a}` };
  }
  return out;
}

/**
 * Add the wanted keys to an existing config. A key already set to another value is a conflict
 * unless `force`.
 *
 * @param {Record<string, unknown>} existing
 * @param {Record<string, string>} wanted
 * @param {boolean} force
 */
export function mergeConfig(existing, wanted, force) {
  const config = { ...existing };
  const changed = [];
  const conflicts = [];
  for (const [k, v] of Object.entries(wanted)) {
    if (config[k] === v) continue;
    if (config[k] !== undefined && !force) {
      conflicts.push(`${k}=${JSON.stringify(config[k])}`);
      continue;
    }
    config[k] = v;
    changed.push(`${k}=${v}`);
  }
  return { config, changed, conflicts };
}

/**
 * @typedef {{ code: number, out: string }} RunResult
 * @typedef {{
 *   home: string,
 *   nodeVersion: string,
 *   pluginInstall: boolean,
 *   resolveVault: (settings: import('../../hooks/lib/paths.mjs').MemoryConfig) => string,
 *   run: (script: string, args: string[], model?: string) => RunResult,
 *   print: (line: string) => void,
 * }} SetupDeps
 */

/**
 * Every mechanical step of /memory:install after `npm ci`. Stops at the first failure.
 *
 * @param {{ vault?: string, model?: string, force: boolean }} opts
 * @param {SetupDeps} deps
 * @returns {number} exit code
 */
export function setup(opts, { home, nodeVersion, pluginInstall, resolveVault, run, print }) {
  /** @type {(status: string, step: string, detail: string) => void} */
  const line = (status, step, detail) => print(`${status.padEnd(4)}  ${step.padEnd(6)}  ${detail}`);
  /** @type {(step: string, detail: string) => number} */
  const fail = (step, detail) => (line('FAIL', step, detail), 1);
  /** @param {string} out */
  const last = (out) => out.trim().split('\n').pop() ?? '';

  const [major, minor] = nodeVersion.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5))
    return fail('node', `${nodeVersion} — need ≥ 22.5 for node:sqlite`);
  line('ok', 'node', nodeVersion);

  for (const d of STATE_DIRS) fs.mkdirSync(path.join(home, d), { recursive: true });
  line('ok', 'state', `${home}/{${STATE_DIRS.join(',')}}`);

  const file = path.join(home, 'config.json');
  let existing;
  try {
    existing = readConfig(file);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT')
      return fail('config', `${file}: ${/** @type {Error} */ (e).message}`);
  }
  /** @type {Record<string, string>} */
  const wanted = {};
  if (opts.vault) wanted.vault = opts.vault;
  if (opts.model) wanted.model = opts.model;
  const { config, changed, conflicts } = mergeConfig(existing ?? {}, wanted, opts.force);
  if (conflicts.length)
    return fail('config', `${file} already has ${conflicts.join(', ')} — pass --force to replace`);
  const resolved = resolveVault(config);
  const target = fs.statSync(resolved, { throwIfNoEntry: false });
  if (target && !target.isDirectory()) return fail('vault', `${resolved} is not a directory`);
  if (!target && resolved !== opts.vault)
    return fail('vault', `${resolved} does not exist — pass --vault <path>`);
  if (changed.length && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    return fail('config', `${file} is a symlink — edit its target directly`);

  if (pluginInstall) {
    const r = run('share-modules.mjs', []);
    if (r.code) return fail('share', last(r.out) || `share-modules.mjs exited ${r.code}`);
    line('ok', 'share', last(r.out));
  } else line('skip', 'share', 'not a plugin cache, node_modules stays in place');

  const slim = run('slim-install.mjs', []);
  if (slim.code) return fail('slim', last(slim.out) || `slim-install.mjs exited ${slim.code}`);
  line('ok', 'slim', last(slim.out) || 'complete');

  const check = run('memory-semantic.mjs', ['--check-embedding'], opts.model);
  if (check.code) return fail('model', last(check.out) || `--check-embedding exited ${check.code}`);
  line('ok', 'model', check.out.trim().split('\n')[0] ?? '');

  if (!target) fs.mkdirSync(resolved, { recursive: true });
  line('ok', 'vault', resolved);

  const index = run('memory-semantic.mjs', ['--index', '--vault', resolved], opts.model);
  if (index.code) return fail('index', last(index.out) || `--index exited ${index.code}`);
  line('ok', 'index', last(index.out));
  if (changed.length) {
    // Publish only after setup succeeds. The lock serializes config updates from concurrent setups.
    const lock = `${file}.lock`;
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (
        current?.isSymbolicLink() ||
        Boolean(current) !== (existing !== undefined) ||
        (current && JSON.stringify(readConfig(file)) !== JSON.stringify(existing))
      )
        return fail('config', `${file} changed during setup — retry`);
      const temp = fs.mkdtempSync(path.join(home, '.config-'));
      try {
        const next = path.join(temp, 'config.json');
        fs.writeFileSync(next, JSON.stringify(config, null, 2) + '\n', {
          mode: current?.mode ?? 0o600,
        });
        if (current) fs.renameSync(next, file);
        else fs.linkSync(next, file);
      } finally {
        fs.rmSync(temp, { recursive: true });
      }
    } catch (e) {
      return fail('config', /** @type {Error} */ (e).message);
    } finally {
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.unlinkSync(lock);
      }
    }
  }
  line('ok', 'config', changed.length ? `wrote ${changed.join(', ')}` : 'unchanged');
  return 0;
}
