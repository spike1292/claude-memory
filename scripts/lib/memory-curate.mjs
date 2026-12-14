// `claude-memory curate`: move cold lesson notes out of recall into `<vault>/Archive/`, keeping
// their vault path, in one git commit. Nothing is deleted and nothing is merged.
// The CLI entry is scripts/memory-curate.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { frontmatter, isMarked } from './memory-mark.mjs';
import { indexPath, openIndex } from './index-store.mjs';
import { readUsage, usageFromLogs } from '../../hooks/lib/usage.mjs';

export const ARCHIVE = 'Archive';
export const COLD_DAYS = 60;
const LAYERS = ['Mistakes', 'Patterns'];
const DAY = 86400000;

/** @typedef {{ rel: string, key: string, pinned?: boolean }} Candidate */
/** @typedef {{ rel: string, age: number, lastUsed: string | null }} Cold */

/**
 * `manual: true`, or the `reconcile: manual` mark — a human said hands off.
 * @param {string} raw
 */
export function isPinned(raw) {
  const fm = frontmatter(raw);
  return !!fm && (/^manual:[ \t]*true[ \t]*$/m.test(fm) || isMarked(raw));
}

/**
 * @param {string} vault
 * @param {string[]} args
 * @param {string} [input]
 */
function git(vault, args, input) {
  return execFileSync('git', ['-C', vault, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Every Mistake and Pattern note, vault-relative with `/`, keyed `slug/note` like the use files.
 * @param {string} vault
 * @returns {Candidate[]}
 */
export function candidates(vault) {
  const root = path.join(vault, 'Insights');
  /** @type {Candidate[]} */
  const out = [];
  let slugs;
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return out;
  }
  for (const { name: slug } of slugs)
    for (const layer of LAYERS) {
      let names;
      try {
        names = fs.readdirSync(path.join(root, slug, layer));
      } catch {
        continue;
      }
      for (const f of names) {
        if (!f.endsWith('.md') || f === 'REFLECTIONS.md') continue;
        const rel = `Insights/${slug}/${layer}/${f}`;
        let raw = '';
        try {
          raw = fs.readFileSync(path.join(vault, rel), 'utf8');
        } catch {
          continue;
        }
        out.push({ rel, key: `${slug}/${f.slice(0, -3)}`, pinned: isPinned(raw) });
      }
    }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/**
 * When each Insights path was last added AT THAT PATH, in ms. Renames count as an add, so a note
 * moved back out of `Archive/` starts its 60 days again. An untracked note has no entry.
 * @param {string} vault
 * @returns {Map<string, number>}
 */
export function addedDates(vault) {
  /** @type {Map<string, number>} */
  const out = new Map();
  let log;
  try {
    log = git(vault, [
      'log',
      '--no-renames',
      '--diff-filter=A',
      '--format=%x00%ct',
      '--name-only',
      '--',
      'Insights',
    ]);
  } catch {
    return out;
  }
  for (const chunk of log.split('\0').slice(1)) {
    const [ct, ...files] = chunk.split('\n');
    const t = Number(ct) * 1000;
    for (const f of files) if (f && t > (out.get(f) ?? -Infinity)) out.set(f, t);
  }
  return out;
}

/**
 * @param {readonly Candidate[]} cands
 * @param {ReadonlyMap<string, number>} added
 * @param {ReadonlyMap<string, string>} usage last use per `slug/note`, any machine
 * @param {Date} now
 * @returns {{ cold: Cold[], kept: number }}
 */
export function coldNotes(cands, added, usage, now) {
  const today = Date.parse(now.toISOString().slice(0, 10));
  /** @type {Cold[]} */
  const cold = [];
  for (const c of cands) {
    const t = added.get(c.rel);
    if (c.pinned || t === undefined) continue;
    const age = Math.floor((now.getTime() - t) / DAY);
    const lastUsed = usage.get(c.key) ?? null;
    const recent = lastUsed !== null && (today - Date.parse(lastUsed)) / DAY <= COLD_DAYS;
    if (age > COLD_DAYS && !recent) cold.push({ rel: c.rel, age, lastUsed });
  }
  return { cold, kept: cands.length - cold.length };
}

/**
 * The archived notes' rows, out of their project's index — recall and search read nothing else.
 * @param {string} vault
 * @param {readonly string[]} rels
 */
function forget(vault, rels) {
  /** @type {Map<string, string[]>} */
  const bySlug = new Map();
  for (const rel of rels) {
    const slug = rel.split('/')[1];
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), path.join(vault, rel)]);
  }
  for (const [slug, files] of bySlug) {
    if (!fs.existsSync(indexPath(slug))) continue;
    const idx = openIndex(slug, { write: true });
    try {
      for (const f of files) idx?.deleteFile(f);
    } finally {
      idx?.close();
    }
  }
}

/**
 * Move each note with `git mv` and commit only those paths, so anything else staged stays staged.
 * A failed move puts back the ones already made.
 * @param {string} vault
 * @param {readonly string[]} rels
 */
function archive(vault, rels) {
  /** @type {[string, string][]} */
  const moved = [];
  try {
    for (const rel of rels) {
      const to = `${ARCHIVE}/${rel}`;
      if (fs.existsSync(path.join(vault, to))) throw new Error(`already archived: ${to}`);
      fs.mkdirSync(path.dirname(path.join(vault, to)), { recursive: true });
      git(vault, ['mv', '--', rel, to]);
      moved.push([rel, to]);
    }
    const msg = `curate: archive ${rels.length} cold note${rels.length === 1 ? '' : 's'}`;
    git(
      vault,
      [
        '--literal-pathspecs',
        'commit',
        '-q',
        '-m',
        msg,
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      moved.flat().join('\0'),
    );
  } catch (e) {
    for (const [rel, to] of moved.reverse()) {
      try {
        git(vault, ['mv', '--', to, rel]);
      } catch {
        /* reported below: the error that stopped the run */
      }
    }
    throw e;
  }
}

/**
 * Refuse unless every known machine has a use file added at least COLD_DAYS ago: a machine with
 * none, or a younger one, has not been counted over the whole idle window (#267). Known machines
 * are the configured `machines` plus every host that already has a file.
 * @param {string} vault
 * @param {readonly string[]} machines
 * @param {Date} now
 */
export function assertUsageCovered(vault, machines, now) {
  if (!machines.length)
    throw new Error('no machines configured: set "machines" in config.json to every host you use');
  /** @type {string[]} */
  let files = [];
  try {
    files = fs.readdirSync(path.join(vault, '.usage')).filter((n) => n.endsWith('.tsv'));
  } catch {
    /* none yet: every machine fails below */
  }
  const hosts = new Set([...machines, ...files.map((n) => n.slice(0, -4))]);
  /** @type {string[]} */
  const bad = [];
  for (const h of [...hosts].sort()) {
    let log = '';
    try {
      log = git(vault, ['log', '--format=%ct', '--', `.usage/${h}.tsv`]).trim();
    } catch {
      /* not a repo: uncovered */
    }
    const first = Number(log.split('\n').pop()) * 1000;
    if (!log || !(now.getTime() - first >= COLD_DAYS * DAY)) bad.push(h);
  }
  if (bad.length)
    throw new Error(
      `refusing: no .usage/<host>.tsv at least ${COLD_DAYS} days old for ${bad.join(', ')}; notes only they use would look cold`,
    );
}

/**
 * @param {{ vault: string, logsDir: string, machines: readonly string[], now?: Date, dryRun?: boolean }} o
 * @returns {{ cold: Cold[], kept: number, archived: number }}
 */
export function curate({ vault, logsDir, machines, now = new Date(), dryRun = false }) {
  assertUsageCovered(vault, machines, now);
  const usage = readUsage(vault);
  for (const [k, d] of usageFromLogs(logsDir)) if (d > (usage.get(k) ?? '')) usage.set(k, d);
  const { cold, kept } = coldNotes(candidates(vault), addedDates(vault), usage, now);
  if (dryRun || !cold.length) return { cold, kept, archived: 0 };
  const rels = cold.map((c) => c.rel);
  archive(vault, rels);
  forget(vault, rels);
  return { cold, kept, archived: rels.length };
}
