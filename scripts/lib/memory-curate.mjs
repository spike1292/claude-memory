// `claude-memory curate`: move cold lesson notes out of recall into `<vault>/Archive/`, keeping
// their vault path, in one git commit. Nothing is deleted and nothing is merged.
// The CLI entry is scripts/memory-curate.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { frontmatter, isMarked } from './memory-mark.mjs';
import { indexPath, openIndex } from './index-store.mjs';
import { MODELS } from './models.mjs';
import { hostName, parseUseFile, usageFromLogs } from '../../hooks/lib/usage.mjs';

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
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const fm = frontmatter(normalized.endsWith('\n') ? normalized : normalized + '\n');
  return (
    !!fm &&
    (/^(?:manual|'manual'|"manual")[ \t]*:[ \t]*(?:true|True|TRUE)(?:[ \t]+#.*)?[ \t]*$/m.test(
      fm,
    ) ||
      isMarked(normalized))
  );
}

/**
 * @param {string} vault
 * @param {string[]} args
 * @param {string} [input]
 */
function git(vault, args, input) {
  return execFileSync(
    'git',
    [
      '-C',
      vault,
      '-c',
      'core.quotePath=false',
      '--literal-pathspecs',
      '--no-optional-locks',
      ...args,
    ],
    {
      encoding: 'utf8',
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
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
    if (!fs.lstatSync(root).isDirectory()) return out;
    slugs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return out;
  }
  for (const { name: slug } of slugs)
    for (const layer of LAYERS) {
      let names;
      try {
        const dir = path.join(root, slug, layer);
        if (!fs.lstatSync(dir).isDirectory()) continue;
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of names) {
        if (!entry.isFile()) continue;
        const f = entry.name;
        if (/[\t\r\n]/.test(slug + f)) continue;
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
 * moved back out of `Archive/` starts its cold window again. An untracked note has no entry.
 * @param {string} vault
 * @param {string[]} [paths]
 * @returns {Map<string, number>}
 */
export function addedDates(vault, paths = ['Insights']) {
  /** @type {Map<string, number>} */
  const out = new Map();
  const log = git(vault, [
    'log',
    '--first-parent',
    '-m',
    '--no-renames',
    '--diff-filter=A',
    '--format=format:%x00%ct',
    '-z',
    '--name-only',
    '--',
    ...paths,
  ]);
  const records = log.split(/\0(\d+)\n/);
  for (let i = 1; i < records.length; i += 2)
    for (const file of records[i + 1].split('\0'))
      if (file && !out.has(file)) out.set(file, Number(records[i]) * 1000);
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
  for (const [slug, files] of bySlug)
    for (const model of Object.keys(MODELS)) {
      if (!fs.existsSync(indexPath(slug, model))) continue;
      const idx = openIndex(slug, { model, write: true });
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
      ['commit', '-q', '-m', msg, '--pathspec-from-file=-', '--pathspec-file-nul'],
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
  if (!Array.isArray(machines) || !machines.length)
    throw new Error('no machines configured: set "machines" in config.json to every host you use');
  if (
    machines.some(
      (host) => typeof host !== 'string' || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(host.trim()),
    )
  )
    throw new Error('invalid host name in config.json machines');
  const configured = machines.map((host) => hostName(host.trim()));
  if (new Set(configured).size !== machines.length)
    throw new Error('machines must have distinct short host names');
  if (git(vault, ['rev-parse', '--show-prefix']).trim())
    throw new Error('curate requires the vault to be the Git repository root');
  if (git(vault, ['rev-parse', '--is-shallow-repository']).trim() === 'true')
    throw new Error('curate requires complete vault git history (shallow clone)');

  const dir = path.join(vault, '.usage');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.tsv')) : [];
  const tracked = new Set(
    git(vault, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', '.usage'])
      .split('\0')
      .filter((name) => /^\.usage\/[^/]+\.tsv$/.test(name)),
  );
  const required = new Set([
    ...tracked,
    ...files.map((name) => `.usage/${name}`),
    ...configured.map((host) => `.usage/${host}.tsv`),
  ]);
  const dates = addedDates(vault, ['.usage']);
  const usage = new Map();
  const bad = [];
  for (const rel of [...required].sort()) {
    const file = path.join(vault, rel);
    const added = dates.get(rel);
    try {
      if (
        !tracked.has(rel) ||
        added === undefined ||
        now.getTime() - added < COLD_DAYS * DAY ||
        !fs.lstatSync(dir).isDirectory() ||
        !fs.lstatSync(file).isFile()
      )
        throw new Error('missing coverage');
      const raw = fs.readFileSync(file, 'utf8');
      const current = parseUseFile(raw);
      const committed = git(vault, ['show', `HEAD:${rel}`]);
      if (raw !== committed) {
        for (const [key, date] of parseUseFile(committed))
          if ((current.get(key) ?? '') < date) throw new Error('usage went backwards');
      }
      for (const [key, date] of current) if (date > (usage.get(key) ?? '')) usage.set(key, date);
    } catch {
      bad.push(path.basename(rel, '.tsv'));
    }
  }
  if (bad.length)
    throw new Error(
      `refusing: no valid tracked .usage/<host>.tsv at least ${COLD_DAYS} days old for ${bad.join(', ')}; notes only they use would look cold`,
    );
  return usage;
}

/**
 * @param {{ vault: string, logsDir: string, machines: readonly string[], now?: Date, dryRun?: boolean }} o
 * @returns {{ cold: Cold[], kept: number, archived: number }}
 */
export function curate({ vault, logsDir, machines, now = new Date(), dryRun = false }) {
  vault = path.resolve(vault);
  // A concurrent fold writes its TSV before pruning the logs.
  const usage = usageFromLogs(logsDir, true);
  for (const [key, date] of assertUsageCovered(vault, machines, now))
    if (date > (usage.get(key) ?? '')) usage.set(key, date);
  const dirty = new Set(
    git(vault, [
      'status',
      '--porcelain',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--',
      'Insights',
    ])
      .split('\0')
      .map((entry) => entry.slice(3)),
  );
  const cands = candidates(vault).map((c) => ({ ...c, pinned: c.pinned || dirty.has(c.rel) }));
  const { cold, kept } = coldNotes(cands, addedDates(vault), usage, now);
  if (dryRun || !cold.length) return { cold, kept, archived: 0 };
  const rels = cold.map((c) => c.rel);
  archive(vault, rels);
  forget(vault, rels);
  return { cold, kept, archived: rels.length };
}
