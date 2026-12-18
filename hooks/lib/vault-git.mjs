// Git helpers shared by every path that commits to, or reports on, a git-backed vault.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/**
 * True only when `dir` is the root of its own repo. A vault nested in an unrelated repo (a
 * whole-home dotfiles checkout) is not: committing there writes private notes into that history.
 * @param {string} dir
 * @param {number} timeout ms
 */
export function isRepoRoot(dir, timeout) {
  try {
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
    }).trim();
    return fs.realpathSync(top) === fs.realpathSync(dir);
  } catch {
    return false;
  }
}

/**
 * The first line of what git said when it failed.
 * @param {unknown} e an execFileSync error
 */
export const gitError = (e) => {
  const err = /** @type {{ stderr?: string | Buffer, message?: string }} */ (e);
  const text = String(err?.stderr ?? '').trim() || String(err?.message ?? e);
  return text.split('\n').find((l) => l.trim()) ?? text;
};
