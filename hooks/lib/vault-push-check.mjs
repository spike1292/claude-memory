// SessionStart: one line when the git-backed vault has stopped pushing (#269). The post-commit hook
// logs its failures, but nobody reads a log until something else looks wrong; this is that something.
// Reads the last fetched tracking ref only: no network call at session start.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { vault, memoryHome } from './paths.mjs';

// Ahead alone warns from here. /memory:doctor grades the vault on its own thresholds in doctor.sh.
export const AHEAD_LIMIT = 20;

/**
 * @param {string} dir
 * @param {readonly string[]} args
 * @returns {string | null}
 */
const git = (dir, args) => {
  try {
    // A stalled mount or git lock must not hold the lint behind it until the hook timeout.
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 2000,
    }).trim();
  } catch {
    return null;
  }
};

/**
 * `vault push failing: …` when the vault is diverged or `AHEAD_LIMIT`+ commits ahead, else ''.
 * Only a vault that is its own repo root counts, as in distill-session's autoCommit().
 *
 * @param {string} [vaultDir]
 * @returns {string}
 */
export function pushWarning(vaultDir = vault()) {
  let real;
  try {
    real = fs.realpathSync(vaultDir);
    const top = git(real, ['rev-parse', '--show-toplevel']);
    if (!top || fs.realpathSync(top) !== real) return '';
  } catch {
    return '';
  }
  const counts = git(real, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
  if (!counts) return '';
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  if (!((ahead > 0 && behind > 0) || ahead >= AHEAD_LIMIT)) return '';
  const log = path.join(memoryHome(), 'logs', 'vault-sync.log');
  return `vault push failing: ${ahead} ahead, ${behind} behind upstream (last fetch), see ${log} and /memory:doctor`;
}
