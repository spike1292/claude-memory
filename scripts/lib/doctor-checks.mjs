// The /memory:doctor checks that need node, as `section\tstatus\tmsg\tfix` rows for doctor.sh.
import fs from 'node:fs';
import path from 'node:path';
import { capReport } from '../../hooks/lib/memory-link-lint.mjs';
import { dupKeyReport } from '../../hooks/lib/validate-note.mjs';
import { LOCK_MAX_SECONDS } from '../../hooks/lib/graph-staleness-check.mjs';
import { costReport } from './hook-stats.mjs';
import { openIndex } from './index-store.mjs';
import { socketPath } from './search-daemon.mjs';

/**
 * @typedef {{ vault: string, slug: string, state: string, model: string, now?: number,
 *   alive?: (pid: number) => boolean }} Ctx
 */

/** @param {number} pid */
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** @param {Ctx} c @returns {string[]} */
function indexRows({ vault, slug, model }) {
  let n;
  try {
    n = openIndex(slug, { model })?.counts().chunks ?? null;
  } catch {
    return [
      `warn\tindex unreadable for ${slug} (${model})\trun /memory:prune to rebuild, or delete it and let the SessionStart hook re-index.`,
    ];
  }
  if (n === null)
    return [
      `warn\tno index for this project\trecall abstains silently. It builds on the next SessionStart if ${vault}/Memory/${slug} exists.`,
    ];
  if (n === 0)
    return [
      `warn\tindex is empty\tnothing to recall. Check Memory/${slug} exists in the vault, then start a new session.`,
    ];
  return [`ok\tindex has ${n} chunks`];
}

/** @param {Ctx} c @returns {string[]} */
function socketRows({ state, model }) {
  let listening = false;
  try {
    listening = fs.statSync(socketPath(model, state)).isSocket();
  } catch {}
  const rows = [
    listening
      ? 'ok\tresident search server listening'
      : 'warn\tsearch server not running\tfirst recall of the session spawns it (~1.5s), then answers take ~60ms. Not an error.',
  ];
  let names = /** @type {string[]} */ ([]);
  try {
    names = fs.readdirSync(path.join(state, 'run'));
  } catch {}
  const stale = names.filter(
    (n) => /^search-.*\.sock$/.test(n) && n !== `search-${model}.sock`,
  ).length;
  if (stale)
    rows.push(
      `warn\t${stale} leftover socket(s) in run/\tfrom the per-project scheme or another model. The next server start evicts them.`,
    );
  return rows;
}

/**
 * The graph-regen lock (#34). Read-only: never reclaim it here. A field that is not all digits
 * makes the owner unknown, so a lock cut to `123` reads as gone, not as 56 years old.
 * @param {Ctx} c
 * @returns {string[]}
 */
function lockRows({ state, now = Math.floor(Date.now() / 1000), alive = isAlive }) {
  let text;
  try {
    text = fs.readFileSync(path.join(state, 'run', 'graphgen.lock'), 'utf8');
  } catch {
    return [];
  }
  const [p, a] = text.trim().split(/\s+/);
  const digits = (/** @type {string | undefined} */ s) => /^\d+$/.test(s ?? '');
  const pid = digits(p) && digits(a) ? Number(p) : 0;
  const age = now - (digits(a) ? Number(a) : 0);
  if (pid <= 0 || !alive(pid))
    return [
      'warn\tstale graphgen lock in run/\tits owner is gone. The next stale session reclaims it; nothing to do.',
    ];
  if (age < LOCK_MAX_SECONDS)
    return [
      `ok\tgraph re-index running (pid ${pid}, ${age}s) — other sessions will not start a second one`,
    ];
  return [
    `warn\tstale graphgen lock in run/\theld for ${age}s, past the ${LOCK_MAX_SECONDS}s window. The next stale session reclaims it; nothing to do.`,
  ];
}

/** @type {[section: string, name: string, run: (c: Ctx) => string[]][]} */
const CHECKS = [
  [
    'auto-memory',
    'MEMORY.md cap',
    (c) => {
      const rows = capReport(c.vault, c.slug);
      return rows.length ? rows : ['ok\tno MEMORY.md in the vault yet'];
    },
  ],
  [
    'auto-memory',
    'MEMORY.md cost',
    (c) => costReport({ vaultDir: c.vault, slug: c.slug, logDir: path.join(c.state, 'logs') }),
  ],
  ['auto-memory', 'duplicate keys', (c) => dupKeyReport(c.vault, c.slug)],
  ['index', 'index', indexRows],
  ['index', 'socket', socketRows],
  ['index', 'graphgen lock', lockRows],
];

/**
 * Every check's rows. A check that throws gives one fail row naming it; the others still run.
 * @param {Ctx} ctx
 * @returns {string[]}
 */
export function checkRows(ctx) {
  return CHECKS.flatMap(([section, name, run]) => {
    try {
      return run(ctx).map((r) => `${section}\t${r}`);
    } catch (e) {
      return [
        `${section}\tfail\t${name} check threw: ${/** @type {Error} */ (e).message.replace(/\s+/g, ' ')}\tre-run: node scripts/doctor-perf.mjs --checks`,
      ];
    }
  });
}
