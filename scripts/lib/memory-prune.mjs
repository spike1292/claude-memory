import fs from 'node:fs';
import path from 'node:path';
import { pruneLogs } from './prune-logs.mjs';

export const USAGE = 'memory-prune.mjs [--slug <key>] [--dry-run]';

/**
 * @param {string[]} argv
 * @returns {{ slug?: string, dryRun: boolean } | { error: string }}
 */
export function parsePruneArgs(argv) {
  /** @type {{ slug?: string, dryRun: boolean }} */
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--slug') {
      const v = argv[i + 1];
      if (!v || v.startsWith('-')) return { error: '--slug needs a value' };
      out.slug = argv[++i];
    } else return { error: `unknown argument: ${a}` };
  }
  return out;
}

/**
 * The mechanical half of /memory:prune: archive logs, refresh the index, list candidate
 * duplicates one per line. Merging and marking need judgment and stay in the command.
 *
 * @param {{ slug: string, dryRun: boolean }} opts
 * @param {{
 *   vault: string,
 *   days: number,
 *   run: (args: string[]) => { code: number, out: string },
 *   print: (line: string) => void,
 * }} deps
 * @returns {number} exit code
 */
export function prune({ slug, dryRun }, { vault, days, run, print }) {
  // eslint-disable-next-line no-control-regex -- Project keys cannot contain NUL.
  if (!slug || slug === '.' || slug === '..' || /[/\\\x00]/.test(slug))
    return (print('logs\tFAIL\tinvalid project key'), 1);
  if (!dryRun && !fs.statSync(vault, { throwIfNoEntry: false })?.isDirectory())
    return (print(`logs\tFAIL\tvault is not a directory: ${vault}`), 1);
  const root = path.join(vault, 'Logs');
  const logs = path.join(root, slug);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat && !rootStat.isDirectory())
    return (print(`logs\tFAIL\tnot a real directory: ${root}`), 1);
  const stat = fs.lstatSync(logs, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) return (print(`logs\tFAIL\tnot a real directory: ${logs}`), 1);
  if (!stat) print(`logs\tskip\tno logs dir ${logs}`);
  else {
    const verb = dryRun ? 'would archive' : 'archived';
    /** @param {import('./prune-logs.mjs').PruneResult} r */
    const report = (r) => {
      print(`logs\t${verb} ${r.moved.length}\t${logs}`);
      for (const n of r.moved) print(`log\t${verb}\t${n}`);
      for (const n of r.skipped) print(`log\tskipped, no date in name\t${n}`);
      for (const n of r.collisions) print(`log\tskipped, already in Archive/\t${n}`);
    };
    try {
      report(pruneLogs(logs, { days, dryRun }));
    } catch (err) {
      const e = /** @type {import('./prune-logs.mjs').PrunePartialError} */ (err);
      if (e.partial) report(e.partial);
      return (print(`logs\tFAIL\t${e.message}`), 1);
    }
  }

  if (dryRun) print('index\tskip\tdry run');
  else {
    const r = run(['--index', '--slug', slug]);
    const last = r.out.trim().split('\n').pop() ?? '';
    if (r.code) return (print(`index\tFAIL\t${last}`), 1);
    print(`index\tok\t${last}`);
  }

  for (const mode of ['--dupes', '--cross-dupes']) {
    const r = run([mode, '--tsv', '--slug', slug]);
    if (r.code) return (print(`${mode.slice(2)}\tFAIL\t${r.out.trim()}`), 1);
    if (r.out.trim()) print(r.out.trim());
  }
  return 0;
}
