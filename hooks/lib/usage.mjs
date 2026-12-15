// Which vault notes this machine used, and when last — the input `claude-memory curate` reads.
// Recall and search logs are per machine and age out after `logRetentionDays`; the use file
// `<vault>/.usage/<host>.tsv` is what outlives them and what the other machines see through git.
// Each machine writes only its own file, so the files never conflict.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEADER = 'note\tlast_used';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const USE_LOG = /^(recall|search)-(\d{4}-\d{2}-\d{2})\.jsonl$/;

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

/** @param {string} raw @returns {Map<string, string>} */
export function parseUseFile(raw) {
  const out = new Map();
  const lines = raw.split(/\r?\n/);
  if (lines.shift() !== HEADER) throw new Error('invalid usage header');
  for (const line of lines) {
    if (!line) continue;
    const [note, date, extra] = line.split('\t');
    if (extra === undefined && note && date && DATE.test(date) && Number.isFinite(Date.parse(date)))
      bump(out, note, date);
    else throw new Error('invalid usage row');
  }
  return out;
}

/**
 * Last use per note from this machine's recall and search logs. A torn line is skipped.
 * @param {string} logsDir
 * @param {boolean} [strict] report log read failures
 */
export function usageFromLogs(logsDir, strict = false) {
  /** @type {Map<string, string>} */
  const out = new Map();
  let names;
  try {
    names = fs.readdirSync(logsDir);
  } catch (e) {
    if (strict && /** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
    return out;
  }
  for (const name of names) {
    const m = USE_LOG.exec(name);
    if (!m) continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(logsDir, name), 'utf8');
    } catch (e) {
      if (strict) throw e;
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
      const notes = m[1] === 'recall' ? injectedNotes(l) : l.notes;
      if (!Array.isArray(notes)) continue;
      for (const [i, n] of notes.entries()) {
        const key = typeof n === 'string' ? usageKey(l.projects?.[i] ?? l.slug, n) : null;
        if (key) bump(out, key, l.t.slice(0, 10));
      }
    }
  }
  return out;
}

/**
 * Fold retained logs, including late arrivals, into this machine's use file.
 *
 * @param {{ vault: string, logsDir: string, host?: string }} o
 * @returns {number} notes whose last use moved
 */
export function foldUsage({ vault, logsDir, host = hostName() }) {
  const file = useFile(vault, host);
  let map;
  let exists = true;
  try {
    map = parseUseFile(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
    /** @type {Map<string, string>} */
    map = new Map();
    exists = false;
  }
  let moved = 0;
  for (const [k, d] of usageFromLogs(logsDir, true)) if (bump(map, k, d)) moved++;
  if (exists && !moved) return 0;
  const body = [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, [HEADER, ...body.map((e) => e.join('\t'))].join('\n') + '\n');
  fs.renameSync(tmp, file);
  return moved;
}
