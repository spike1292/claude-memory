// Which vault notes this machine used, and when last — the input `claude-memory curate` reads.
// Recall and search logs are per machine and age out after `logRetentionDays`; the use file
// `<vault>/.usage/<host>.tsv` is what outlives them and what the other machines see through git.
// Each machine writes only its own file, so the files never conflict.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEADER = 'note\tlast_used';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const USE_LOG = /^(recall|search)-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * @typedef {{
 *   t?: string, slug?: string | null, abstained?: boolean, top?: string | null,
 *   notes?: string[], injected?: number, projects?: (string | null)[],
 * }} UseLine
 */

/**
 * `slug/note`. A cross-project hit is logged already qualified; a bare one belongs to the line's slug.
 * @param {string | null | undefined} slug
 * @param {string} note
 * @returns {string | null}
 */
export function usageKey(slug, note) {
  if (note.includes('/')) return note;
  return slug ? `${slug}/${note}` : null;
}

/**
 * Which notes of a recall decision reached the prompt. `notes` is the candidate list in render
 * order and `injected` how many survived the character budget, so the injected set is a prefix.
 * Lines older than those fields carry only `top`, the first of them.
 *
 * @param {UseLine} l
 * @returns {string[]}
 */
export function injectedNotes(l) {
  if (l.abstained) return [];
  if (Array.isArray(l.notes)) return l.notes.slice(0, l.injected ?? l.notes.length);
  return typeof l.top === 'string' ? [l.top] : [];
}

/**
 * The short host name: macOS reports `name.local` on one network and `name` on another.
 * @param {string} [raw]
 */
export function hostName(raw = os.hostname()) {
  const h = raw
    .split('.')[0]
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  return h || 'unknown';
}

/** @param {string} vault @param {string} [host] */
export function useFile(vault, host = hostName()) {
  return path.join(vault, '.usage', `${host}.tsv`);
}

/**
 * Keep the later date per key.
 * @param {Map<string, string>} map @param {string} key @param {string} date
 */
function bump(map, key, date) {
  const cur = map.get(key);
  if (cur && cur >= date) return false;
  map.set(key, date);
  return true;
}

/**
 * @param {string} file
 * @returns {Map<string, string>}
 */
export function readUseFile(file) {
  /** @type {Map<string, string>} */
  const out = new Map();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    const [note, date, extra] = line.split('\t');
    if (extra === undefined && note && date && DATE.test(date)) bump(out, note, date);
  }
  return out;
}

/**
 * Last use per note across every machine's file.
 * @param {string} vault
 */
export function readUsage(vault) {
  const dir = path.join(vault, '.usage');
  /** @type {Map<string, string>} */
  const out = new Map();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names.filter((x) => x.endsWith('.tsv')))
    for (const [k, d] of readUseFile(path.join(dir, n))) bump(out, k, d);
  return out;
}

/**
 * Last use per note from this machine's recall and search logs. A torn line is skipped.
 * @param {string} logsDir
 * @param {string} [since] skip log files dated before this
 */
export function usageFromLogs(logsDir, since = '') {
  /** @type {Map<string, string>} */
  const out = new Map();
  let names;
  try {
    names = fs.readdirSync(logsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    const m = USE_LOG.exec(name);
    if (!m || m[2] < since) continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(logsDir, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      /** @type {UseLine} */
      let l;
      try {
        l = JSON.parse(line);
      } catch {
        continue;
      }
      if (!l || typeof l.t !== 'string') continue;
      const notes = m[1] === 'recall' ? injectedNotes(l) : (l.notes ?? []);
      for (const [i, n] of notes.entries()) {
        const key = typeof n === 'string' ? usageKey(l.projects?.[i] ?? l.slug, n) : null;
        if (key) bump(out, key, l.t.slice(0, 10));
      }
    }
  }
  return out;
}

/**
 * Fold this machine's logs into its use file. Reads only logs dated on or after the file's newest
 * entry, since older ones were folded on an earlier day. Writes nothing when nothing moved.
 *
 * @param {{ vault: string, logsDir: string, host?: string }} o
 * @returns {number} notes whose last use moved
 */
export function foldUsage({ vault, logsDir, host = hostName() }) {
  const file = useFile(vault, host);
  const map = readUseFile(file);
  const since = [...map.values()].reduce((a, b) => (b > a ? b : a), '');
  let moved = 0;
  for (const [k, d] of usageFromLogs(logsDir, since)) if (bump(map, k, d)) moved++;
  if (!moved) return 0;
  const body = [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, [HEADER, ...body.map((e) => e.join('\t'))].join('\n') + '\n');
  fs.renameSync(tmp, file);
  return moved;
}
