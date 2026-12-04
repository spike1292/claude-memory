#!/usr/bin/env node
// Semantic (vector) search over the vault — the paraphrase bridge that FTS5 cannot be.
//
// Why: ctx_search is BM25 over FTS5, keyword-only, and misses paraphrases that share no
// distinctive term. Query expansion was tried and rejected — it depends on the agent remembering
// to expand. Full rationale and the rejected-alternative measurement:
// docs/decisions/2026-08-15-model-choice.md.
//
// Local by construction: the model runs on-machine via onnxruntime. The vault holds PRIVATE notes
// (roster, KIDs, PI priorities) — nothing leaves the machine after the one-time model fetch.
//
// Model choice: DEFAULT bge-m3 (cls pooling, batch 1, alias chunks) — see the export below for
// why it's the default, and docs/decisions/2026-08-15-model-choice.md for the full EN/NL
// comparison against bge-small-en and e5-multi. Wrong pooling is silent (CLAUDE.md "Model
// profiles are not interchangeable").
//
// Usage: CLAUDE.md's "Exercising the real pipeline" section (--index/--query/--dupes/--clusters).
//
// ponytail: linear cosine scan over a few thousand 384-d vectors is ~5ms. No ANN index, no server.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { activeModel } from './model-default.mjs';
// The profiles moved out on 2026-08-20 so a caller wanting only the key list is not taken down by
// this module's exit-on-unknown-model. Their comments went with them — the batch-size-is-1 finding
// and the per-model pooling and dupeMin warnings are in models.mjs, not lost.
import { MODELS } from './models.mjs';
// The lexical vocabulary lives in its own import-free module because the recall hook needs it ABOVE
// its fail-open try, and this module's scope exits the process on an unknown model. Consumers
// import it from there directly — the re-export that used to sit here was deleted 2026-08-19: a
// second import path for one implementation is a second thing to keep in step.
import { CARD, lexTokens, bm25, SUPERSEDED_BY, SUPERSEDED_MARKER } from './lexical.mjs';

/** @typedef {{ note: string, layer: string, heading: string, text: string, file?: string, name?: string, project?: string, mtime?: number }} ResultRow */
/** @typedef {ResultRow & { vec: Uint8Array }} ChunkRow */
/** @typedef {ResultRow & { toks: string[] }} LexDoc */
/** @typedef {{ r: ResultRow, s: number }} Scored */
/**
 * @template {ResultRow} [T=ChunkRow]
 * @typedef {object} Bundle
 * @property {string} slug
 * @property {string} dbPath
 * @property {readonly T[]} rowsUsed
 * @property {LexDoc[]} lexDocs
 * @property {Map<string, string>} cardByNote
 * @property {Set<ResultRow>} [superseded] rows and lexDocs whose text carries the inline marker
 * @property {number} loadedAt
 */

// Which sibling servers should this one evict? Anything else under run/ is a leftover (CLAUDE.md's
// "One --serve for the whole machine, keyed by MODEL"). Sockets are the registry — no pidfile, no
// lock, nothing to leave stale.
// ponytail: last-writer-wins, no coordination. Two servers starting at once can evict each other and
// both die; the next prompt respawns one. Needs a lock only if that is ever observed.
/**
 * @param {readonly string[]} names
 * @param {string} ownName
 * @returns {string[]}
 */
export function evictableSockets(names, ownName) {
  return names.filter((n) => n !== ownName && n.startsWith('search-') && n.endsWith('.sock'));
}

export const QUIT = { quit: 1 };

/**
 * A lazily-loaded value that is loaded AT MOST ONCE at a time, and can be taken back out.
 *
 * `if (!x) x = await load()` is a check-then-act across an await: two requests arriving after an
 * unload would both load, with the second silently dropping the first ~1.3GB onnxruntime session
 * (no dispose() — the leak this exists to prevent). `get()` shares the in-flight promise so N
 * concurrent callers cause ONE load; `take()` returns null while a load is in flight and lets that
 * load land instead of racing it.
 *
 * @template T
 * @param {() => Promise<T>} load
 */
export function singleFlight(load) {
  /** @type {T | null} */
  let value = null;
  /** @type {Promise<T> | null} */
  let inFlight = null;
  let borrowed = 0;
  return {
    get() {
      if (value) return Promise.resolve(value);
      if (!inFlight)
        inFlight = load().then(
          (v) => {
            value = v;
            inFlight = null;
            return v;
          },
          (e) => {
            inFlight = null;
            throw e;
          },
        );
      return inFlight;
    },
    /**
     * Hold the value for the duration of `use`, so `take()` cannot pull it out mid-flight — an idle
     * timer calling take() -> dispose() while inference still runs on that session would free it
     * underneath native code (a crash, not a wrong answer).
     *
     * @template R
     * @param {(v: T) => R | Promise<R>} use
     * @returns {Promise<R>}
     */
    async borrow(use) {
      const v = await this.get();
      borrowed++;
      try {
        return await use(v);
      } finally {
        borrowed--;
      }
    },
    /**
     * In use right now? `take()` refuses while it is. Callers own the retry — the server re-arms
     * its idle timer on a refusal, because nothing else would: only a new connection re-arms it.
     */
    busy() {
      return borrowed > 0;
    },
    take() {
      if (borrowed > 0) return null;
      const v = value;
      value = null;
      return v;
    },
  };
}

/**
 * Per-key cache that reloads when the source has been written since it was loaded.
 * `mtimeMs <= entry.loadedAt` must be written in that direction — a NaN (a failed stat) then falls
 * through to a RELOAD rather than serving a cached index forever; the other order reads identically
 * and is wrong. Entries are never evicted: an index is ~15MB against the ~1.3GB model, so the
 * process idle timer already bounds how long they live.
 *
 * @template {{ loadedAt: number }} T
 * @param {(key: string) => T} load
 */
export function mtimeCache(load) {
  /** @type {Map<string, T>} */
  const entries = new Map();
  return {
    /**
     * @param {string} key
     * @param {number} mtimeMs
     * @returns {T}
     */
    get(key, mtimeMs) {
      const have = entries.get(key);
      if (have && mtimeMs <= have.loadedAt) return have;
      const fresh = load(key);
      entries.set(key, fresh);
      return fresh;
    },
    size: () => entries.size,
  };
}

/**
 * Documents for the keyword arm, tokenised once (df/idf doesn't change per question, so
 * re-tokenising inside the query loop would cost every question the whole corpus).
 * `chunk` keeps both arms scoring the same units; `note` concatenates a note's chunks first, which
 * suits a long note whose matching terms are spread thin. MEMORY_FUSE_LEX=note|chunk.
 *
 * @param {readonly ResultRow[]} rowsUsed
 * @param {string} [mode]
 * @returns {LexDoc[]}
 */
export function buildLexDocs(rowsUsed, mode) {
  if (mode !== 'note')
    return rowsUsed.map((r) => ({
      note: r.note,
      layer: r.layer,
      heading: r.heading,
      text: r.text,
      file: r.file,
      name: r.name,
      project: r.project,
      toks: lexTokens(r.text),
    }));
  /** @type {Map<string, LexDoc>} */
  const byNote = new Map();
  for (const r of rowsUsed) {
    const cur = byNote.get(r.note) ?? {
      note: r.note,
      layer: r.layer,
      file: r.file,
      heading: '(note)',
      text: '',
      name: r.name,
      project: r.project,
      toks: [],
    };
    cur.text += ' ' + r.text;
    byNote.set(r.note, cur);
  }
  return [...byNote.values()].map((d) => ({ ...d, toks: lexTokens(d.text) }));
}

// Is something already listening on this unix socket? Full history and the measured server pile-up
// this replaced: docs/decisions/2026-08-17-socket-unlink-race.md.
// Probing must happen BEFORE the index load and warm-up, or a duplicate has already paid for both
// by the time it discovers it is redundant. A connect that neither succeeds nor errors is treated
// as LIVE — not stealing from a server that might be there is the safe direction. Only
// ECONNREFUSED (nobody bound, the file is a leftover) earns an unlink.
/**
 * @param {string} sockPath
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function socketIsLive(sockPath, timeoutMs = 1000) {
  if (!fs.existsSync(sockPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const c = net.createConnection(sockPath);
    let settled = false;
    const done = (/** @type {boolean} */ v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        c.destroy();
      } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    c.on('connect', () => done(true));
    c.on('error', () => done(false));
  });
}

// DEFAULT = bge-m3 since 2026-08-15, by measurement on both case sets — the full comparison and
// the harness-bug history behind two earlier rejections: docs/decisions/2026-08-15-model-choice.md.
//
// e5-multi remains available for Dutch-heavy work (MEMORY_SEMANTIC_MODEL=e5-multi, then
// --index --rebuild), though bge-m3 now beats it on Dutch too.
export { MODELS };
export const MODEL_KEY = activeModel();
export const PROFILE = MODELS[MODEL_KEY];
if (!PROFILE) {
  console.error(`unknown MEMORY_SEMANTIC_MODEL — known: ${Object.keys(MODELS).join(', ')}`);
  process.exit(1);
}
export const MODEL = PROFILE.id;
export const DIM = PROFILE.dim;
export const MAX_CHARS = PROFILE.maxChars;
export const MIN_SECTION = 40; // a section body shorter than this carries no retrievable content
export const QUERY_PREFIX = PROFILE.q;
export const DOC_PREFIX = PROFILE.d;

// ---------------------------------------------------------------- pure helpers (self-tested)

/**
 * @param {string} raw
 * @returns {{ meta: string, body: string }}
 */
export function stripFrontmatter(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: '', body: raw };
  const desc = (m[1].match(/^\s*description:\s*(.+)$/m) || [])[1] || '';
  return { meta: desc.trim().replace(/^["']|["']$/g, ''), body: raw.slice(m[0].length) };
}

// Does this note still hash to what the index embedded? mtime is only a fast-path hint now, not
// the decision — docs/architecture.md's closed risk R1 has why (a 20-40 min re-embed storm for
// unchanged Synology-touched content, 2026-08-19).
//
// Hashes the RAW FILE BYTES, not the chunk text: chunkNote() is pure, so identical bytes give
// identical vectors, and a frontmatter-only edit costing one needless re-embed is the safe way to
// be wrong — same as mtime. A change to chunkNote() itself is invisible to this, same as to mtime;
// --rebuild is the escape hatch for both.
//
// sha256 via crypto.hash(): stdlib, hardware-accelerated, not a digest a FIPS build disables.
// Speed sweep vs sha1: docs/decisions/2026-08-19-content-hash.md.
/**
 * @param {import('node:crypto').BinaryLike} raw
 * @returns {string}
 */
export function contentHash(raw) {
  return crypto.hash('sha256', raw, 'hex');
}

// CARD, the card-chunk heading sentinel, is defined in ./lexical.mjs and re-exported above.

// ponytail: note-level superseded_by rides in the header line every chunk but the alias chunk
// starts with, so the index needs no column; a note indexed before this shipped needs --rebuild.
const DEAD = ' · superseded_by: ';
const isDead = (/** @type {string} */ text) => text.split('\n', 1)[0].includes(DEAD);

// Every chunk carries the note's identity. Without it a mid-note section embeds as anonymous prose
// and a whole-note question cannot reach it — the vector equivalent of the "### Untitled" chunks
// FTS5 was returning for L1 notes.
/**
 * @param {string} name
 * @param {string} raw
 * @returns {{ heading: string, text: string }[]}
 */
export function chunkNote(name, raw) {
  const { meta, body } = stripFrontmatter(raw);
  const by = raw
    .match(/^---\n([\s\S]*?)\n---/)?.[1]
    .match(SUPERSEDED_BY)?.[1]
    .trim();
  const head = (meta ? `${name}: ${meta}` : name) + (by ? `${DEAD}${by}` : '');
  const out = [{ heading: CARD, text: `${head}\n${body.slice(0, 700)}`.slice(0, MAX_CHARS) }];
  // `_Also asked as:` gets its OWN chunk — alone at the end of a note it dilutes into the last
  // section's embedding and becomes unreachable by a near-identical query (2026-08-15 near-miss;
  // full case: docs/decisions/2026-08-15-alias-chunk-regex.md). `$` under the /m flag means END OF
  // LINE, not end of string, so a naive regex here truncates a wrapped alias block to its first
  // line — `(?![\s\S])` is the actual end-of-input assertion /m cannot break.
  const alias = body.match(/^_Also asked as:([\s\S]*?)(?:\n\s*\n|(?![\s\S]))/m);
  // Led by the NAME only, not the description: the head line is ~260 chars of summary prose here and
  // would outweigh the questions it is supposed to introduce — the same dilution being fixed.
  if (alias)
    out.push({
      heading: '(aliases)',
      text: `${name} — questions this note answers:\n${alias[1].replace(/_\s*$/, '').trim()}`.slice(
        0,
        MAX_CHARS,
      ),
    });
  for (const part of body.split(/^##\s+/m)) {
    const nl = part.indexOf('\n');
    if (nl === -1) continue; // no body under this heading
    const heading = part.slice(0, nl).trim();
    const text = part.slice(nl + 1).trim();
    if (text.length < MIN_SECTION) continue;
    for (let i = 0; i < text.length; i += MAX_CHARS) {
      const slice = text.slice(i, i + MAX_CHARS);
      if (slice.trim().length < MIN_SECTION) continue;
      out.push({ heading: heading || '(body)', text: `${head} — ${heading}\n${slice}` });
    }
  }
  return out;
}

// Corpus competition: a SEPARATE result window, not a replaced one — filtering the corpus instead
// regresses retrieval (commands/eval.md's "scoping by layer is REFUTED" warning). Reserving slots
// lets the ~47 L1 notes surface without evicting the ~990 Insights ones.
// `sorted` is descending by `.s`; returns at most K, still score-ordered.
/**
 * @template {{ s: number }} T
 * @param {readonly T[]} sorted
 * @param {number} K
 * @param {number} reserve
 * @param {(x: T) => boolean} isReserved
 * @returns {T[]}
 */
export function fuseReserved(sorted, K, reserve, isReserved) {
  const top = sorted.slice(0, K);
  const need = reserve - top.filter(isReserved).length;
  if (need <= 0) return top;
  // Promote only as far as there is something to evict, or the window grows past K when the top is
  // already all-reserved — caught by selftest, not by any query, since K/3 makes it rare in practice.
  const evictable = top.filter((x) => !isReserved(x)).length;
  const promote = sorted.slice(K).filter(isReserved).slice(0, Math.min(need, evictable));
  if (!promote.length) return top;
  // evict the weakest non-reserved entries — never a reserved one, or promotion eats itself
  let drop = promote.length;
  const kept = [];
  for (let i = top.length - 1; i >= 0; i--) {
    if (drop > 0 && !isReserved(top[i])) {
      drop--;
      continue;
    }
    kept.unshift(top[i]);
  }
  return [...kept, ...promote].sort((a, b) => b.s - a.s);
}

/**
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s; // vectors are L2-normalised at embed time, so the dot product IS cosine
}

// A stored vector whose byte length does not match the active model's dimension is from a DIFFERENT
// model. Reading it as `new Float32Array(buf, offset, DIM)` does not throw — it silently reinterprets
// the bytes and returns a plausible-looking score. That is how a mixed-dimension index (384 + 1024 in
// one table, 2026-08-15) can serve nonsense with no error anywhere.
/**
 * @param {readonly Partial<ChunkRow>[]} rows
 * @param {number} dim
 * @param {string} [label]
 */
export function assertVectorWidth(rows, dim, label = 'index') {
  const want = dim * 4;
  // `?.`, not `.`: a row reaching here without a vector at all is the same corruption this
  // exists to catch, and it must produce the message below rather than a TypeError one line up.
  const bad = rows.filter((r) => r.vec?.byteLength !== want);
  if (!bad.length) return;
  const widths = [...new Set(bad.map((r) => r.vec?.byteLength ?? 'missing'))].join(', ');
  console.log(
    `⚠ ${label}: ${bad.length}/${rows.length} vectors are ${widths} bytes, expected ${want} (${dim}-dim).`,
  );
  console.log(
    '  The index mixes models — results would be silent nonsense. Run --index --rebuild.',
  );
  process.exit(1);
}

// Topic clusters, for finding CONSOLIDATION GAPS — many notes on one idea with no permanent/
// note covering them. Deliberately CROSS-folder, unlike dedup: a topic is normally a Pattern +
// a Mistake + a Decision about the same thing. Union-find over the similarity graph:
// single-linkage, so a chain of related notes forms one topic rather than requiring every pair
// to be similar. Exists because memory-audit-checks.mjs's keyword Jaccard scan missed 6 real
// merges across 987 notes it should have caught (2026-08-14) — full evidence and the
// cache-policy-quota/Cache-Control examples: docs/decisions/2026-08-14-topic-cluster-gaps.md.
/**
 * @template {{ vec: ArrayLike<number> }} T
 * @param {readonly T[]} items
 * @param {number} minScore
 * @returns {T[][]}
 */
export function clusterNotes(items, minScore) {
  const parent = items.map((_, i) => i);
  const find = (/** @type {number} */ i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (/** @type {number} */ a, /** @type {number} */ b) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++)
      if (cosine(items[i].vec, items[j].vec) >= minScore) union(i, j);
  /** @type {Map<number, T[]>} */
  const groups = new Map();
  items.forEach((it, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    /** @type {T[]} */ (groups.get(r)).push(it);
  });
  return [...groups.values()].filter((g) => g.length > 1).sort((a, b) => b.length - a.length);
}

// Mean of L2-normalised vectors, re-normalised — the cluster's "average meaning", used to ask
// whether any permanent/ note already covers it.
/**
 * @param {readonly ArrayLike<number>[]} vecs
 * @returns {Float32Array}
 */
export function centroid(vecs) {
  const out = new Float32Array(vecs[0].length);
  for (const v of vecs) for (let i = 0; i < v.length; i++) out[i] += v[i];
  let n = 0;
  for (let i = 0; i < out.length; i++) n += out[i] * out[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

/** A permanent/ note that wikilinks this share of a cluster's members covers it, whatever its cosine (#188). */
export const LINK_COVERAGE = 0.6;

// The gap `--clusters` reports and the candidate rule for promotion (#96) both read: a cluster no
// permanent/ note links to LINK_COVERAGE, whose centroid sits further from its best permanent/
// match than a typical member does. Links come first because a broad note covering two topics sits
// far from each in embedding space. ONE computation for both callers — a second scoring path here
// is the same failure CLAUDE.md names for dupeScore() below. Bar = 25th percentile of member
// distances, not the median or an absolute threshold — a synthesis note only needs to be as
// central as a typical member; calibration in docs/decisions/2026-08-31-consolidation-gap-percentile.md.

/**
 * @template {{ note: string, layer: string, vec: ArrayLike<number> }} T
 * @param {readonly T[]} working
 * @param {readonly (T & { links?: ReadonlySet<string> })[]} permanent
 * @param {number} minScore cluster linkage threshold
 * @param {number} minSize
 */
export function consolidationGaps(working, permanent, minScore, minSize) {
  const clusters = clusterNotes(working, minScore).filter((g) => g.length >= minSize);
  /** @type {{ members: T[], best: { note: string | null, s: number }, typical: number, borderline: boolean }[]} */
  const gaps = [];
  /** @type {{ members: T[], by: string, linked: number }[]} */
  const covered = [];
  for (const g of clusters) {
    /** @type {{ by: string, linked: number } | null} */
    let byLinks = null;
    for (const p of permanent) {
      const linked = p.links ? g.filter((x) => p.links?.has(x.note)).length : 0;
      if (linked >= LINK_COVERAGE * g.length && (!byLinks || linked > byLinks.linked))
        byLinks = { by: p.note, linked };
    }
    if (byLinks) {
      covered.push({ members: g, ...byLinks });
      continue;
    }
    const c = centroid(g.map((x) => x.vec));
    /** @type {{ note: string | null, s: number }} */
    let best = { note: null, s: 0 };
    for (const p of permanent) {
      const s = cosine(c, p.vec);
      if (s > best.s) best = { note: p.note, s };
    }
    const memberSims = g.map((x) => cosine(c, x.vec)).sort((a, b) => a - b);
    const typical = memberSims[Math.floor(memberSims.length * 0.25)];
    if (best.s >= typical) continue; // a permanent/ note sits inside the topic's own spread
    gaps.push({ members: g, best, typical, borderline: best.s >= typical - 0.02 });
  }
  return { gaps, covered };
}

// A cluster that has cost something comes before a bigger one that has not. Stable, so size order
// holds inside each group; applied before `--top`, so a Mistakes cluster is not cut off.
/**
 * @template {{ members: readonly { layer: string }[] }} G
 * @param {readonly G[]} gaps
 * @returns {G[]}
 */
export function mistakesFirst(gaps) {
  const hasMistake = (/** @type {G} */ g) => g.members.some((x) => x.layer === 'Mistakes');
  return [...gaps].sort((a, b) => Number(hasMistake(b)) - Number(hasMistake(a)));
}

/**
 * The index allow-list. A folder not named here is never indexed.
 *
 * @param {string} vault
 * @param {string} slug
 * @returns {{ dir: string, layer: string }[]}
 */
export function vaultSources(vault, slug) {
  const out = [{ dir: path.join(vault, 'Memory', slug), layer: 'Memory' }];
  for (const f of ['Patterns', 'Mistakes', 'Decisions'])
    out.push({ dir: path.join(vault, 'Insights', slug, f), layer: f });
  // permanent/ is cross-project, not slug-scoped. Indexed here so --clusters can ask "is this topic
  // already consolidated?", and so promoted knowledge is searchable at all.
  out.push({ dir: path.join(vault, 'permanent'), layer: 'permanent' });
  for (const sub of ['domain', 'tools'])
    out.push({ dir: path.join(vault, 'permanent', sub), layer: 'permanent' });
  // Personal/ is cross-project too, and searchable on purpose (docs/decisions/2026-11-25-index-personal.md).
  for (const sub of ['Research', 'Wiki'])
    out.push({ dir: path.join(vault, 'Personal', sub), layer: 'Personal' });
  return out;
}

export const VALUE_FLAGS = new Set([
  '--query',
  '-q',
  '--vault',
  '--slug',
  '-k',
  '--min',
  '--size',
  '--top',
  '--dupe-min',
  '--truth',
  '--bars',
]);

/**
 * A value flag takes the next arg verbatim, so a query may start with `-`. Every name the entry
 * reads with val() must be in VALUE_FLAGS, or its value is dropped; a test scans the entry for that.
 *
 * @param {readonly string[]} argv
 * @param {(arg: string) => boolean} isDir
 */
export function parseArgs(argv, isDir) {
  const flags = new Set();
  /** @type {Map<string, string>} */
  const values = new Map();
  /** @type {string[]} */
  const queries = [];
  let repo = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[++i];
      if (value === undefined) return { error: `${arg} needs a value` };
      if (arg === '--query' || arg === '-q') queries.push(value);
      if (!values.has(arg)) values.set(arg, value);
    } else if (arg.startsWith('-')) flags.add(arg);
    else if (!repo && isDir(arg)) repo = arg;
  }
  return { flags, values, queries, repo };
}

/** @param {Scored[]} hits */
export function tsvLines(hits) {
  return hits.map(({ r, s }) => {
    const file = (r.file ?? r.note)
      .replace(/\\/g, '\\\\')
      .replace(/\t/g, '\\t')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    const snippet = r.text.replace(/\s+/g, ' ').trim().slice(0, 160);
    return [s.toFixed(3), r.layer, file, snippet].join('\t');
  });
}

// A slug or note name from a socket or HTTP client is a single path segment: no separator, no
// leading dot (a slug of `..` would make vaultSources() the vault root).
export const SAFE_NAME = /^[^./\\\0][^/\\\0]*$/;

/**
 * @param {string} dbDir
 * @returns {string[]}
 */
export function indexedSlugs(dbDir) {
  const suffix = `-${MODEL_KEY}.db`;
  let names;
  try {
    names = fs.readdirSync(dbDir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith('semantic-') && n.endsWith(suffix))
    .map((n) => n.slice('semantic-'.length, -suffix.length))
    .filter((s) => SAFE_NAME.test(s))
    .sort();
}

/**
 * @param {string} dbDir
 * @param {unknown} slug
 * @returns {slug is string}
 */
export function isIndexedSlug(dbDir, slug) {
  return typeof slug === 'string' && SAFE_NAME.test(slug) && indexedSlugs(dbDir).includes(slug);
}

/**
 * Indexed slugs that are real projects in this vault. Drops the bench and synthetic indexes, which
 * share DB_DIR but have no folder here.
 * @param {string} dbDir
 * @param {string} vault
 */
export function projectSlugs(dbDir, vault) {
  return indexedSlugs(dbDir).filter((s) =>
    ['Memory', 'Insights'].some((l) => fs.existsSync(path.join(vault, l, s))),
  );
}

const SHARED_LAYERS = new Set(['permanent', 'Personal']);

/**
 * One corpus from several projects' rows, so a cross-project query is ONE ranking — one BM25 idf,
 * one RRF — not N rankings whose first places look equal. Slug-scoped rows are re-keyed
 * `slug/note`, because two projects can hold a note of the same name and searchIn() keys by note;
 * `name` and `project` carry what the reader sees. Shared layers are in every index: kept once, from
 * the index that holds the newest indexed `mtime`, because a stale index still has the old text.
 *
 * @template {ResultRow} T
 * @param {readonly [string, readonly T[]][]} perSlug
 * @returns {(T & { name?: string, project?: string })[]}
 */
export function mergeProjectRows(perSlug) {
  /** @type {Map<string, { slug: string, mtime: number }>} */
  const newest = new Map();
  for (const [slug, rows] of perSlug)
    for (const r of rows) {
      if (!SHARED_LAYERS.has(r.layer)) continue;
      const cur = newest.get(r.note);
      if (!cur || (r.mtime ?? 0) > cur.mtime) newest.set(r.note, { slug, mtime: r.mtime ?? 0 });
    }
  /** @type {(T & { name?: string, project?: string })[]} */
  const out = [];
  for (const [slug, rows] of perSlug)
    for (const r of rows) {
      if (!SHARED_LAYERS.has(r.layer))
        out.push({ ...r, note: `${slug}/${r.note}`, name: r.note, project: slug });
      else if (newest.get(r.note)?.slug === slug) out.push(r);
    }
  return out;
}

/**
 * @param {string} vault
 * @param {string} slug
 * @returns {{ full: string, layer: string, note: string, mtime: number }[]}
 */
export function indexInput(vault, slug) {
  const files = [];
  for (const { dir, layer } of vaultSources(vault, slug)) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      if (f === 'REFLECTIONS.md') continue; // an audit log, not a memory
      const full = path.join(dir, f);
      files.push({
        full,
        layer,
        note: f.slice(0, -3),
        mtime: Math.floor(fs.statSync(full).mtimeMs),
      });
    }
  }
  return files;
}

// Cross-layer pairs score 0 by construction: a Pattern and a Mistake on one topic are
// complementary by design. `layer` IS the folder — see vaultSources().
// The single shared duplicate predicate (write-time reconcile and --dupes both call this) and
// why searchIn()'s fused score is NOT this quantity: CLAUDE.md "Architecture" § Retrieval,
// docs/decisions/2026-08-23-embedding-reconcile.md.
/**
 * @param {{ layer: string, vec: ArrayLike<number> }} a
 * @param {{ layer: string, vec: ArrayLike<number> }} b
 * @returns {number}
 */
export function dupeScore(a, b) {
  return a.layer === b.layer ? cosine(a.vec, b.vec) : 0;
}

// #96's "second finding": dupeScore()'s same-layer gate hides a genuine same-lesson note restated
// in a different folder. A different question from "is this a duplicate" — stays out of that
// predicate on purpose — so raw cosine, across layers, for a human to judge in /memory:prune.
/**
 * @template {{ note: string, layer: string, vec: ArrayLike<number> }} T
 * @param {readonly T[]} members one cluster from clusterNotes()
 * @param {number} minScore
 * @returns {{ s: number, a: T, b: T }[]}
 */
export function crossFolderPairs(members, minScore) {
  /** @type {{ s: number, a: T, b: T }[]} */
  const out = [];
  for (let i = 0; i < members.length; i++)
    for (let j = i + 1; j < members.length; j++) {
      if (members[i].layer === members[j].layer) continue; // same-folder is dupeScore()'s job
      const s = cosine(members[i].vec, members[j].vec);
      if (s >= minScore) out.push({ s, a: members[i], b: members[j] });
    }
  return out.sort((x, y) => y.s - x.s);
}

/**
 * @template {{ note: string, layer: string, vec: ArrayLike<number> }} T
 * @param {readonly T[]} items
 * @param {number} minScore
 * @returns {{ s: number, layer: string, a: string, b: string }[]}
 */
export function samefolderPairs(items, minScore) {
  /** @type {{ s: number, layer: string, a: string, b: string }[]} */
  const out = [];
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      const s = dupeScore(items[i], items[j]);
      if (s >= minScore) out.push({ s, layer: items[i].layer, a: items[i].note, b: items[j].note });
    }
  return out.sort((x, y) => y.s - x.s);
}

/**
 * `samefolderPairs()` minus settled pairs. `--dupe-eval` stays unfiltered: it measures the mark.
 * @template {{ note: string, layer: string, vec: ArrayLike<number> }} T
 * @param {readonly T[]} items
 * @param {number} minScore
 * @param {(note: string) => boolean} isManual
 */
export function reportPairs(items, minScore, isManual) {
  /** @type {Map<string, boolean>} */
  const seen = new Map();
  const manual = (/** @type {string} */ n) => {
    if (!seen.has(n)) seen.set(n, isManual(n));
    return seen.get(n);
  };
  return samefolderPairs(items, minScore).filter((p) => !manual(p.a) && !manual(p.b));
}

/**
 * The pair key both halves of the dedup eval agree on. Order-independent, because a truth file is
 * hand-written and nobody should have to guess which note the author put first.
 *
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
export function pairKey(a, b) {
  return [a, b].sort().join(' :: ');
}

/**
 * Score one bar against a truth set.
 *
 * Extracted and tested because it produces the ONE number this predicate is judged by, and an
 * off-by-one in a denominator here is invisible: every column would still look plausible. `false`
 * counts every firing that is not a known duplicate, INCLUDING pairs nobody has judged — a bar that
 * fires on 1322 pairs to catch 18 is not a better bar, and a caught column alone cannot see that.
 *
 * @param {readonly { a: string, b: string }[]} fired
 * @param {ReadonlySet<string>} dupes
 * @param {ReadonlySet<string>} keeps
 * @returns {{ fires: number, caught: number, missed: number, falses: number, keepsProposed: number }}
 */
export function sweepDupes(fired, dupes, keeps) {
  const firedKeys = new Set(fired.map((p) => pairKey(p.a, p.b)));
  const caught = [...dupes].filter((k) => firedKeys.has(k)).length;
  return {
    fires: firedKeys.size,
    caught,
    missed: dupes.size - caught,
    falses: firedKeys.size - caught,
    keepsProposed: [...keeps].filter((k) => firedKeys.has(k)).length,
  };
}

/**
 * Nearest same-layer note to a candidate card, or null when nothing reaches the bar.
 *
 * Top-1 by design: the runner-up is not a consolation prize. When the best match is marked
 * `reconcile: manual` the caller writes a new note rather than folding into second place, because
 * the mark says the human settled where this lesson's boundary sits.
 *
 * @template {{ note: string, layer: string, vec: ArrayLike<number> }} T
 * @param {readonly T[]} items
 * @param {{ layer: string, vec: ArrayLike<number> }} candidate
 * @param {number} minScore
 * @returns {{ note: string, s: number } | null}
 */
export function bestDupe(items, candidate, minScore) {
  /** @type {{ note: string, s: number } | null} */
  let best = null;
  for (const it of items) {
    const s = dupeScore(it, candidate);
    if (s >= minScore && (!best || s > best.s)) best = { note: it.note, s };
  }
  return best;
}

// ---------------------------------------------------------------- lexical arm + fusion
//
// Fusion exists because the two channels miss DIFFERENT notes: keyword search recovers
// identifier-shaped misses (CLI notes, ticket keys, dated commit-style titles) that the vector
// arm drops. Case counts and the sweep: docs/decisions/2026-08-15-fusion-tuning.md.
//
// RECIPROCAL RANK FUSION, not a weighted sum of scores. Cosine sits in a narrow ~0.4-0.7 band
// while BM25 is unbounded, so summing them needs a normaliser, and a normaliser is one more
// thing that is silently per-model. RRF consumes RANKS, so it cannot be broken by a model with a
// compressed similarity band, which is exactly how e5-multi failed. One knob: how much a vector
// rank outweighs a keyword rank.
// STOP, lexTokens and bm25 are defined in ./lexical.mjs; import them from there.

// `w` weights the vector rank against the keyword rank. w=0 is keyword-only, a large w is
// vector-only. RRF_K flattens the top of the curve so rank 1 vs 2 is not a landslide.
export const RRF_K = 60;
// w=2 chosen (2026-08-15 sweep, 28 EN + 15 NL cases): the only weight where neither language
// regresses. Re-sweep after any model change — a value swept on another vault/fusion formula
// does not transfer (obsidian-second-brain's w=20 is worse here on every EN column). Table:
// docs/decisions/2026-08-15-fusion-tuning.md.
// 0 disables fusion (vector only). Override per run with MEMORY_FUSE_W.
export const DEFAULT_FUSE_W = 2;
// Multiplies a superseded chunk's score in BOTH arms for ORDERING only; the returned `s` stays raw
// cosine so the recall gate never drops a claim on demotion alone.
// Sweep and why 0.9: docs/decisions/2026-10-10-superseded-demote.md.
export const SUPERSEDED_DEMOTE = 0.9;
// 'chunk' scoring (concatenate per-chunk, not per whole note) chosen by measurement — beats
// whole-note scoring at every weight and worst for Dutch (2026-08-15 sweep). MEMORY_FUSE_LEX=note
// kept as a reproducible negative result. Sweep: docs/decisions/2026-08-15-fusion-tuning.md.
export const DEFAULT_FUSE_LEX = 'chunk';
/**
 * @param {readonly string[]} semRanked
 * @param {readonly string[]} lexRanked
 * @param {number} w
 * @param {number} k
 * @returns {string[]}
 */
export function fuseRRF(semRanked, lexRanked, w, k) {
  /** @type {Map<string, number>} */
  const score = new Map();
  const add = (/** @type {readonly string[]} */ list, /** @type {number} */ weight) =>
    list.forEach((note, i) => score.set(note, (score.get(note) || 0) + weight / (RRF_K + i + 1)));
  add(semRanked, w);
  add(lexRanked, 1);
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([note]) => note);
}

/**
 * A query-ready index bundle from raw chunk rows. No SQLite here — `lib/` must not import
 * node:sqlite (CI enforces it), so the entry reads the rows and this owns everything after.
 *
 * @template {ResultRow} T
 * @param {string} slug
 * @param {string} dbPath
 * @param {readonly T[]} rows
 * @param {{ dropAliases?: boolean, lexMode?: string, dim?: number }} [opts]
 * @returns {Bundle<T>}
 */
export function buildBundle(slug, dbPath, rows, { dropAliases = false, lexMode, dim } = {}) {
  // Ablation switch, so the alias-chunk change can be scored against its own absence on ONE index.
  // Otherwise the A/B needs two full rebuilds, and the note set moves between them — which is
  // exactly how the 2026-08-15 alias measurement was first taken (1034 notes before, 1047 after)
  // and why it could not be trusted. Query-time exclusion holds the note set fixed by construction.
  const rowsUsed = dropAliases ? rows.filter((r) => r.heading !== '(aliases)') : rows;
  if (dim != null) assertVectorWidth(rowsUsed, dim, 'query');
  const lexDocs = buildLexDocs(rowsUsed, lexMode);
  const own = (/** @type {ResultRow} */ r) =>
    isDead(r.text) || (r.heading !== '(note)' && SUPERSEDED_MARKER.test(r.text));
  const marked = new Set(rowsUsed.filter(own).map((r) => r.note));
  // Card and alias chunks speak for the whole note, so they carry any of its markers; a section
  // carries only its own, because the rest of a multi-claim note is still true.
  const isSuperseded = (/** @type {ResultRow} */ r) =>
    own(r) || ((r.heading === CARD || r.heading === '(aliases)') && marked.has(r.note));
  return {
    slug,
    dbPath,
    rowsUsed,
    lexDocs,
    // Display text comes from the note's CARD, not from whichever chunk matched. Alias chunks win
    // the match often (that is their job) but their text is a list of questions — as a one-line
    // brief it reads as noise. Match on any chunk, describe with the card.
    cardByNote: new Map(rowsUsed.filter((r) => r.heading === CARD).map((r) => [r.note, r.text])),
    superseded: new Set([...rowsUsed, ...lexDocs].filter(isSuperseded)),
    loadedAt: Date.now(),
  };
}

// One query, factored out so the CLI and the socket server cannot drift apart — a server that
// re-implemented ranking would eventually answer differently from the eval harness, and the
// whole point of the harness is that it measures what a session actually gets.
//
// The `preFiltered`/`--layer` history and why this is byte-for-byte what ran in the entry:
// docs/architecture.md, "G1 — the entry/lib/ rule is inverted where it matters".
/**
 * @param {Bundle<ChunkRow>} index
 * @param {string} q
 * @param {Float32Array} qvec
 * @param {number} k
 * @returns {Scored[]}
 */
export function searchIn(index, q, qvec, k) {
  const { rowsUsed, lexDocs } = index;
  const demote = (/** @type {ResultRow} */ r) => (index.superseded?.has(r) ? SUPERSEDED_DEMOTE : 1);
  // best chunk per note, so one long note cannot fill the whole result list
  /** @type {Map<string, Scored>} */
  const best = new Map();
  /** @type {Map<string, number>} */
  const rank = new Map();
  for (const r of rowsUsed) {
    const s = cosine(qvec, new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM));
    if (!best.has(r.note) || /** @type {Scored} */ (best.get(r.note)).s < s)
      best.set(r.note, { r, s });
    const key = s * demote(r);
    if (!rank.has(r.note) || /** @type {number} */ (rank.get(r.note)) < key) rank.set(r.note, key);
  }
  const at = (/** @type {Scored} */ x) => /** @type {number} */ (rank.get(x.r.note));
  const sorted = [...best.values()].sort((a, b) => at(b) - at(a));

  // Keyword arm over the SAME units, then rank-fuse.
  const FUSE_W = Number(process.env.MEMORY_FUSE_W ?? DEFAULT_FUSE_W);
  /** @type {Scored[] | null} */
  let fused = null;
  if (FUSE_W > 0 && FUSE_W < Infinity) {
    const qt = lexTokens(q);
    if (qt.length) {
      const scores = bm25(lexDocs, qt);
      /** @type {Map<string, number>} */
      const bestLex = new Map();
      lexDocs.forEach((d, i) => {
        const v = scores[i] * demote(d);
        if (!bestLex.has(d.note) || /** @type {number} */ (bestLex.get(d.note)) < v)
          bestLex.set(d.note, v);
      });
      const lexRanked = [...bestLex.entries()]
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([n]) => n);
      const order = fuseRRF(
        sorted.map((x) => x.r.note),
        lexRanked,
        FUSE_W,
        k,
      );
      const byNote = new Map(sorted.map((x) => [x.r.note, x]));
      // A note the keyword arm found but the vector arm ranked below the window still needs a row
      // to display; pull it from the chunk table rather than dropping it.
      fused = order.map(
        (n) =>
          byNote.get(n) ?? { r: /** @type {LexDoc} */ (lexDocs.find((d) => d.note === n)), s: 0 },
      );
    }
  }
  // Layer quota — OFF by default, refuted at k=5 on both case sets (see fuseReserved).
  const reserve = Number(process.env.MEMORY_FUSE_RESERVE ?? 0);
  const base = fused ?? sorted.slice(0, k);
  return reserve > 0
    ? fuseReserved(fused ? base.map((x) => x) : sorted, k, reserve, (x) => x.r.layer === 'Memory')
    : base;
}
