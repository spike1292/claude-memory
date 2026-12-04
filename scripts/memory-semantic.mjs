#!/usr/bin/env node
// Semantic + keyword retrieval over the vault — CLI entry.
//
// Thin-ish on purpose: this half owns argv, the SQLite handle and the embedding pipeline. The model
// profiles, chunking and all the scoring maths live in lib/memory-semantic.mjs with their tests
// beside them, so a ranking change can be exercised without a database.
//
// Usage:
//   node memory-semantic.mjs --index [dir] [--rebuild]
//   node memory-semantic.mjs --query "question" [-k 5] [--json | --tsv]
//   node memory-semantic.mjs --serve | --coverage | --dupes | --clusters | --check-embedding
//   node memory-semantic.mjs --propose [--top 8]        # stage promotion candidates (#96)
//   node memory-semantic.mjs --cross-dupes               # same lesson, different folder, within a cluster
//   node memory-semantic.mjs --dupe-eval --truth <file.jsonl> [--bars 0.75,0.70]
//   node --test scripts/lib/memory-semantic.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as paths from '../hooks/lib/paths.mjs';
import { logHook } from '../hooks/lib/hook-io.mjs';
import { CARD } from './lib/lexical.mjs';
import {
  MODEL_KEY,
  PROFILE,
  MODEL,
  DIM,
  MAX_CHARS,
  QUERY_PREFIX,
  DOC_PREFIX,
  DEFAULT_FUSE_LEX,
  chunkNote,
  contentHash,
  cosine,
  assertVectorWidth,
  clusterNotes,
  consolidationGaps,
  mistakesFirst,
  crossFolderPairs,
  samefolderPairs,
  reportPairs,
  bestDupe,
  dupeScore,
  pairKey,
  sweepDupes,
  socketIsLive,
  singleFlight,
  mtimeCache,
  evictableSockets,
  buildBundle,
  searchIn,
  QUIT,
  vaultSources,
  indexInput,
  isIndexedSlug,
  tsvLines,
  parseArgs,
  projectSlugs,
  mergeProjectRows,
} from './lib/memory-semantic.mjs';
import { proposeStagingNotes } from './lib/memory-promote.mjs';
import { linkTargets } from '../hooks/lib/memory-link-lint.mjs';
import { isManual } from './lib/memory-mark.mjs';

/** @typedef {import('./lib/memory-semantic.mjs').ChunkRow} ChunkRow */
/** @typedef {{ note: string, layer: string, text: string, vec: Uint8Array }} CardRow */
/** @typedef {{ note: string, layer: string, text: string, vec: Float32Array }} Card */
/** @typedef {{ file: string, mtime: number, hash: string | null }} IndexedFile */

// ---------------------------------------------------------------- setup

const argv = process.argv.slice(2);
const parsed = parseArgs(argv, (a) => fs.existsSync(a) && fs.statSync(a).isDirectory());
if ('error' in parsed) {
  console.error(parsed.error);
  process.exit(1);
}
const { flags, values, queries, repo } = parsed;
const flag = (/** @type {string} */ n) => flags.has(n);
const val = (/** @type {string} */ n) => values.get(n);
// --vault/--slug point this at a generated benchmark vault instead of the real one, which is how
// a retrieval change gets scored against a FIXED note set. Explicit flags, not CLAUDE_VAULT: an
// env override once sent a relocating hook at a throwaway path and cost 24 notes.
const VAULT = val('--vault') || paths.vault();
const SLUG = val('--slug') || paths.projectKey(repo || process.cwd());
const tsvDupes = flag('--tsv') && (flag('--dupes') || flag('--cross-dupes'));
const readOnly = tsvDupes && !flag('--index');
const DB_DIR = readOnly ? path.join(paths.memoryHome(), 'db') : paths.stateDir('db');
const DB_PATH = path.join(DB_DIR, `semantic-${SLUG}-${MODEL_KEY}.db`);

// Keyed by MODEL, not by slug+model: one server answers for every project, because the model is
// what is expensive to hold and it is identical across them. Refuse to become a second one — see
// socketIsLive(). This sits above the DB open on purpose: everything below it (index rows, then the
// model) is what a duplicate must not pay for.
const SERVE_SOCK = path.join(paths.memoryHome(), 'run', `search-${MODEL_KEY}.sock`);
if (flag('--serve')) {
  paths.stateDir('run');
  // --serve opens no project DB (see below), so every other mode would dereference a null handle
  // and crash where it used to print usage. Unreachable from any hook — nothing passes both — but a
  // crash is the wrong answer to a typo.
  const alsoAsked = [
    '--index',
    '--coverage',
    '--dupes',
    '--clusters',
    '--check-embedding',
    '--dupe-eval',
    '--propose',
    '--cross-dupes',
  ].filter(flag);
  if (alsoAsked.length) {
    console.log(`--serve cannot be combined with ${alsoAsked.join(' ')} — run them separately.`);
    process.exit(1);
  }
  if (await socketIsLive(SERVE_SOCK)) {
    console.log(`already serving ${MODEL_KEY} on ${SERVE_SOCK}`);
    process.exit(0);
  }
  try {
    fs.unlinkSync(SERVE_SOCK); // stale file from a server that died without its SIGTERM handler
  } catch {}
}

// NOT opened for --serve. Every query goes through loadIndex(), which opens and closes its own
// per-slug handle, so this one would be an unread fd held for the life of a 30-minute process — and
// worse, the CREATE TABLE below would CREATE an empty index file for whichever project happened to
// spawn the server, which doctor.sh then reports as "index is empty" for a project that simply has
// none. The server has no special relationship with its spawning project; that is the whole point.
if (flag('--all-projects') && !argv.some((a) => a === '--query' || a === '-q')) {
  console.log('--all-projects works only with --query');
  process.exit(1);
}
const readsNoDb = flag('--serve') || flag('--check-embedding') || flag('--all-projects');
if (!readsNoDb && !flag('--index') && !fs.existsSync(DB_PATH)) {
  console.error(`no index for ${SLUG} — run --index first`);
  process.exit(1);
}
if (readOnly) {
  // SQLite can create WAL sidecars even on a read-only connection.
  const header = Buffer.alloc(20);
  const fd = fs.openSync(DB_PATH, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header[18] === 2 || header[19] === 2) {
    console.error('cannot scan a WAL-mode index without creating sidecars');
    process.exit(1);
  }
}
const db = readsNoDb ? null : new DatabaseSync(DB_PATH, { readOnly });
// `hash` repeats the SAME value on every row of a file. The staleness decision is per file, so a
// files table would be the normalised home for it — and would be a second write path that can
// disagree with the first. Here the hash is written and deleted by the statements that already
// write and delete a file's chunks (`DELETE FROM chunks WHERE file = ?` then re-INSERT), so a hash
// with no chunks cannot occur and, within one version, neither can chunks with no hash.
//
// A NULL hash is still reachable and is treated as a repairable state, not an impossible one: an
// index built before this column existed, or one written afterwards by an OLDER installed version
// — Claude Code keeps every version it has ever installed and they all share
// `$CLAUDE_MEMORY_HOME/db`. `--index` fills those in without embedding anything; see the backfill.
// Costs 64 bytes per chunk against ~4 KB of vector — 0.2 MB on a 3400-chunk index.
let schemaStale = false;
if (db && !readOnly) {
  db.exec(`CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY, note TEXT, layer TEXT, file TEXT, mtime INTEGER,
  heading TEXT, text TEXT, vec BLOB, hash TEXT)`);
  // A missing `hash` column is what identifies an index built before this shipped. Detect only —
  // the ALTER lives in --index, next to the backfill that gives the column its values. Altering
  // here destroys the evidence: the first run of ANY mode would add the column, and the --index
  // that followed would see a current schema, keep every NULL-hash row and report "index already
  // current" — silently re-embedding on every mtime bump forever (2026-08-19).
  schemaStale = !db
    .prepare('PRAGMA table_info(chunks)')
    .all()
    .some((c) => c.name === 'hash');
  db.exec('CREATE INDEX IF NOT EXISTS chunks_file ON chunks(file)');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
}

// Vectors from two different models are not comparable — cosine between them is noise that looks
// like a score. Record which model built the index; --index rebuilds on a change, everything else
// refuses to run against a stale one rather than returning quiet nonsense.
const hasChunks = db
  ? /** @type {{ c: number }} */ (db.prepare('SELECT COUNT(*) c FROM chunks').get()).c > 0
  : false;
// An index written before this table existed records no model. Treat unknown as MISMATCHED, not as
// "probably fine" — the first version of this guard did the latter and quietly kept serving stale
// vectors from the previous model while reporting the index as current.
const storedModel = hasChunks
  ? db?.prepare("SELECT value FROM meta WHERE key = 'model'").get()?.value
  : undefined;
const modelChanged = hasChunks && storedModel !== MODEL;
// An index that predates the `hash` column is NOT treated like a model change, and that asymmetry
// is the whole migration. Its vectors were built by THIS model and answer exactly as well as they
// did yesterday; only --index needs the column, and it can fill it by reading each note once
// instead of re-embedding it. So there is deliberately no refusal for a missing hash and no forced
// rebuild (2026-08-19).
//
// A forced rebuild instead would fire unattended on every existing install — semantic-index-refresh
// launches --index detached with rows written outside a transaction, so an interrupted rebuild
// leaves a PARTIAL index indistinguishable from a current one. See
// docs/decisions/2026-08-19-hash-column-migration.md.

// `pipeline.dispose()` -> `InferenceSession.release()` returns the onnxruntime session's native
// memory; dropping the JS reference alone would not. Socket, indexes and BM25 tokens survive an
// unload — see CLAUDE.md ("modelIdleMs"/"serveIdleMs") and docs/architecture.md "Flow 3 — the
// search daemon" for the measured numbers (~1.4GB idle vs ~150MB unloaded).
async function unloadEmbedder() {
  // take() returns null while a request is mid-inference; the next idle tick retries.
  const e = embedderCell.take(); // out of the cell FIRST: a request arriving mid-dispose must
  if (!e) return false; //          rebuild, not reuse a corpse
  try {
    await e.dispose();
  } catch {
    /* best effort — a failed release must not take the server down */
  }
  return true;
}

async function loadEmbedder() {
  const transformers = await import('@huggingface/transformers');
  // Redirect the weights to $CLAUDE_MEMORY_HOME/models BEFORE the first pipeline() call.
  // The default caches ~722 MB inside node_modules/@huggingface/transformers/.cache, which is
  // the plugin's version-pinned dir and is discarded on every /plugin update.
  paths.useModelCache(transformers);
  return transformers.pipeline('feature-extraction', MODEL, {
    dtype: 'q8',
    // onnxruntime's BFCArena grows to the largest shapes it has seen and never returns them — the
    // only bound that survives an input the clamp below fails to anticipate; see CLAUDE.md
    // (enableCpuMemArena) and docs/architecture.md "THREE memory bounds". A single long query left a
    // resident server holding 8.8G of dirty MALLOC_LARGE (2026-08-17); arena numbers in CHANGELOG.
    session_options: { enableCpuMemArena: false },
  });
}

// The check-then-act guard lives in lib/ with its tests — see singleFlight(). A regression in it
// is silent: it costs a leaked ~1.3GB session, not a wrong answer, so nothing here would fail.
const embedderCell = singleFlight(loadEmbedder);

/**
 * @param {readonly string[]} texts
 * @returns {Promise<Float32Array[]>}
 */
async function embed(texts) {
  // borrow(), not get(): holds the session for the whole inference so the idle timer cannot
  // dispose() it out from under native code. See singleFlight().
  return embedderCell.borrow(async (model) => {
    // Pooling is per-model and silent when wrong, exactly like the query/passage prefixes above.
    // The BGE family trains its dense vector on the CLS token; E5 trains on the mean. Feeding a
    // BGE model mean-pooled vectors still returns plausible cosines, so the loss never surfaces
    // as an error — only as rankings that are quietly worse than the model can do.
    // Slice HERE, not in the callers, so the index path and the query path embed identically. They
    // did not: indexing batched 8 while a query batched however many questions were asked at once —
    // so the eval harness (28 questions in one padded batch) computed different vectors than a live
    // session (one question). With batch 1 the padding is gone and both sides agree by construction.
    const B = PROFILE.batch ?? 1; // 1 = no padding. See --check-embedding; every model tested fails at >1.
    // Clamp HERE for the same reason the batch is pinned here: both sides must embed identically.
    // Queries were capped only by bge-m3's own 8192-token limit — ~18x the index's per-chunk cap —
    // which is the source of the 8.8G MALLOC_LARGE arena growth (2026-08-17). This clamp bounds what
    // is ASKED FOR; `enableCpuMemArena: false` in loadEmbedder() bounds the allocator — belt and
    // braces, since only the allocator bound survives an input this clamp fails to anticipate. Full
    // sweep: CLAUDE.md ("embed() clamps to MAX_CHARS") and docs/architecture.md "THREE memory bounds".
    const clamped = texts.map((t) => (t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) : t));
    const vecs = [];
    for (let i = 0; i < clamped.length; i += B) {
      const out = await model(clamped.slice(i, i + B), {
        pooling: PROFILE.pool ?? 'mean',
        normalize: true,
      });
      for (const v of out.tolist()) vecs.push(Float32Array.from(v));
    }
    return vecs;
  });
}

// Every mode except --index reads vectors it did not build; refuse if they came from another model
// rather than returning scores that look plausible and mean nothing.
//
// --serve must never reach this, and today it cannot twice over: `modelChanged` is false for it
// because no DB is opened at all. The explicit `!flag('--serve')` stays as the one that states the
// INTENT, since the other is a side effect of an unrelated decision and would evaporate the moment
// anyone reopens that handle.
//
// The intent: this gate reads ONE index — the spawning project's, since memory-recall.mjs spawns
// with a cwd and no --slug. Right when a server served exactly that project; wrong now that it
// serves all of them, where a single stale index would exit(1) the shared server and silently kill
// recall for every OTHER project (the spawn is detached with stdio ignored, so nothing surfaces).
// loadIndex() applies the same check per slug at request time and throws, keeping one stale index
// to one failed request.
if (modelChanged && !flag('--index') && !flag('--serve')) {
  console.error(
    `index was built with ${storedModel}, but ${MODEL} is configured — run --index to rebuild.`,
  );
  process.exit(1);
}

// ---------------------------------------------------------------- coverage

// Is every note actually IN the index? Nobody had ever asked. A note missing from the index is
// indistinguishable from a note that ranks badly — both just fail to appear — so the whole class
// hides behind "retrieval is imperfect". obsidian-second-brain lists 100% index coverage as one of
// its measured gains, which is what prompted checking ours: it was 1047 of 1048.
if (flag('--coverage')) {
  const onDisk = new Map(); // stem -> [paths]
  for (const { dir } of vaultSources(VAULT, SLUG)) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md')))
      onDisk.set(f.slice(0, -3), [...(onDisk.get(f.slice(0, -3)) ?? []), path.join(dir, f)]);
  }
  const indexed = new Set(
    /** @type {DatabaseSync} */ (db)
      .prepare('SELECT DISTINCT note n FROM chunks')
      .all()
      .map((r) => r.n),
  );
  const missing = [...onDisk.keys()].filter((n) => !indexed.has(n));
  // A stem that exists twice is worse than a missing note: the index keys by stem, so two files
  // MERGE into one entry, best-chunk scoring mixes their content, and an Obsidian [[wikilink]] to
  // that name is ambiguous too. It reads as full coverage while silently holding one note fewer.
  const collisions = [...onDisk.entries()].filter(([, paths]) => paths.length > 1);
  console.log(`project ${SLUG}`);
  console.log(
    `  on disk ${onDisk.size} distinct names (${[...onDisk.values()].flat().length} files) · indexed ${indexed.size}`,
  );
  if (missing.length)
    console.log(`  MISSING from the index (${missing.length}):\n    ${missing.join('\n    ')}`);
  for (const [stem, paths] of collisions)
    console.log(
      `  NAME COLLISION "${stem}" — the index merges these into one entry:\n    ${paths.join('\n    ')}`,
    );
  if (!missing.length && !collisions.length)
    console.log('  OK — every note is indexed exactly once.');
  process.exit(missing.length || collisions.length ? 1 : 0);
}

// ---------------------------------------------------------------- embedding property check

// Batching pads every text to the longest in its group, and the padding CHANGES the output — the
// same string scored cosine 0.986 against itself on 2026-08-15, while competing notes here sit
// ~0.001 apart. No model card mentions it. Ten seconds, and it re-checks the property for whatever
// model is configured, instead of trusting that this one behaves like the last one.
if (flag('--check-embedding')) {
  const t =
    'a representative note section about alarm thresholds, WAF rules and deployment controllers';
  const [alone] = await embed([t]);
  const [again] = await embed([t]);
  const batched = (await embed([t, 'short', 'x'.repeat(1500)]))[0];
  const self = cosine(alone, again),
    mixed = cosine(alone, batched);
  console.log(`model ${MODEL}  batch=${PROFILE.batch ?? 1}`); // must mirror embed(); a stale default here reports a batch size the code does not use
  console.log(`  same text twice        cosine ${self.toFixed(6)}`);
  console.log(`  alone vs in a batch    cosine ${mixed.toFixed(6)}`);
  const ok = self > 0.99999 && mixed > 0.99999;
  console.log(
    ok
      ? '  OK — embedding is stable; batch company does not change the vector.'
      : `  FAIL — batch company shifts the vector by ${(1 - mixed).toFixed(4)}. Set batch: 1 for this model.`,
  );
  process.exit(ok ? 0 : 1);
}

// ---------------------------------------------------------------- index

if (flag('--index')) {
  const indexDb = /** @type {DatabaseSync} */ (db);
  // The hook log's WORKER line, written only when the SessionStart gate started THIS run — see
  // CLAUDE.md ("The indexer's line is guarded by MEMORY_INDEX_HOOK, not by the session id") for why
  // a manual `/memory:prune` and the distiller's own end-of-distillation re-index must not be filed
  // under this one.
  //
  // Registered ABOVE the lock, because the lock has its own `process.exit(0)`: below it, a run
  // that stood down for a lock held elsewhere wrote no worker line at all, and a gate line saying
  // `spawned` with no worker after it is exactly what the report teaches a reader to read as a
  // run killed at its timeout.
  /** @type {import('../hooks/lib/hook-io.mjs').HookOutcome} */
  let workerOutcome = 'ran';
  /** @type {string | undefined} */
  let workerReason;
  if (process.env.MEMORY_INDEX_HOOK)
    process.on('exit', (code) =>
      logHook({
        hook: 'semantic-index-refresh',
        event: 'worker',
        cwd: process.cwd(),
        session: process.env.MEMORY_HOOK_SESSION,
        outcome: code === 0 ? workerOutcome : 'error',
        reason: code === 0 ? workerReason : `exit ${code}`,
      }),
    );

  // Cross-process write lock, PER MODEL — same scope as the DB it guards. A long background
  // bge-m3 build must not stall the default profile's incremental refresh. (The cross-model
  // corruption this lock was born from — a table holding 384-dim and 1024-dim vectors at once —
  // is now structurally impossible: the two models no longer share a file.)
  const lockDir = path.join(DB_DIR, `.index-${MODEL_KEY}.lock`);
  let locked = false;
  try {
    fs.mkdirSync(lockDir);
    locked = true;
  } catch {
    const age = Date.now() - (fs.statSync(lockDir).mtimeMs || 0);
    if (age < 30 * 60 * 1000) {
      console.log('another --index is running (lock held); skipping');
      // A stand-down, not a re-index. Exiting 0 with the default outcome would report it as work
      // that happened.
      workerOutcome = 'debounced';
      workerReason = 'another --index holds the lock';
      process.exit(0);
    }
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
    locked = true; // reclaim a lock left by a killed run
  }
  const releaseLock = () => {
    if (locked) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      locked = false;
    }
  };
  process.on('exit', releaseLock);
  for (const sig of ['SIGINT', 'SIGTERM'])
    process.on(sig, () => {
      releaseLock();
      process.exit(1);
    });

  const files = indexInput(VAULT, SLUG);

  // --rebuild forces a full re-embed. Needed when the metadata cannot be trusted: a run that
  // recorded the model without re-embedding leaves the DB claiming one model while holding another
  // model's vectors, and no automatic check can see that.
  if (schemaStale) {
    indexDb.exec('ALTER TABLE chunks ADD COLUMN hash TEXT');
    console.log('index predates the content-hash column; hashing existing notes in place');
  }
  if (modelChanged || flag('--rebuild')) {
    console.log(
      modelChanged
        ? `model changed ${storedModel ?? '(unrecorded)'} → ${MODEL}; rebuilding the whole index (vectors are not comparable across models)`
        : 'rebuilding the whole index',
    );
    indexDb.exec('DELETE FROM chunks');
  }
  indexDb
    .prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run('model', MODEL);

  // Incremental, in two levels; drop rows for deleted notes.
  // MAX(mtime)/MIN(hash) can in principle come from different rows — they cannot here, since every
  // row of a file is written in one pass with the same pair.
  const known = new Map(
    /** @type {IndexedFile[]} */ (
      indexDb
        .prepare('SELECT file, MAX(mtime) AS mtime, MIN(hash) AS hash FROM chunks GROUP BY file')
        .all()
    ).map((r) => /** @type {[string, IndexedFile]} */ ([r.file, r])),
  );
  const live = new Set(files.map((f) => f.full));
  let dropped = 0;
  for (const f of known.keys())
    if (!live.has(f)) {
      indexDb.prepare('DELETE FROM chunks WHERE file = ?').run(f);
      dropped++;
    }
  // Level 1 — mtime matches: skip WITHOUT reading the file. Unchanged, and it must stay that way;
  // it is the only path a steady-state refresh takes for the whole vault.
  // Level 2 — mtime moved: read, hash, and skip the embedding when the content is byte-identical.
  // The read is not extra work for a note that really changed (the chunker needs the text anyway),
  // so the added cost falls only on notes that merely LOOK stale — which on a synced vault is where
  // the whole 20-40 min re-embed storm was coming from.
  const stale = [];
  const touched = []; // content identical, mtime moved: nothing to embed, but see the UPDATE below
  const backfill = []; // rows written before the hash column existed: fill it, do not re-embed
  for (const f of files) {
    const prev = known.get(f.full);
    if (prev && prev.mtime === f.mtime) {
      // The one exception to "level 1 never reads", and it fires once per note in the life of an
      // index. mtime equality is already what this code trusts to mean "the bytes the index
      // embedded", so hashing them now only writes that same judgement down — no embedding is
      // recomputed and no answer changes. This is the migration off a hash-less index, in place.
      if (prev.hash == null) backfill.push({ ...f, hash: contentHash(fs.readFileSync(f.full)) });
      continue;
    }
    const buf = fs.readFileSync(f.full);
    const hash = contentHash(buf);
    if (prev && prev.hash === hash) touched.push({ ...f, hash });
    else stale.push({ ...f, raw: buf.toString('utf8'), hash });
  }

  // Write the new mtime for the notes sync only touched, and the hash for the ones migrating.
  // Without the mtime write every later run re-reads and re-hashes them forever — cheap next to
  // embedding, but it turns the fast path into the slow one for the entire vault, permanently.
  //
  // ONE transaction, not one per note. node:sqlite autocommits every statement, and this is the
  // path the change exists to make fast — the storm case is "the whole vault's mtimes moved", so
  // the loop runs once per note with nothing else in the run to hide an fsync behind. Measured
  // 2026-08-19, 1000 files x 4 chunks: 667 ms un-transactioned against 31 ms wrapped. It is also
  // all-or-nothing rather than a half-written mtime set.
  if (touched.length || backfill.length) {
    const bump = indexDb.prepare('UPDATE chunks SET mtime = ?, hash = ? WHERE file = ?');
    indexDb.exec('BEGIN');
    try {
      for (const f of [...touched, ...backfill]) bump.run(f.mtime, f.hash, f.full);
      indexDb.exec('COMMIT');
    } catch (e) {
      indexDb.exec('ROLLBACK');
      throw e;
    }
  }

  console.log(
    `${files.length} notes · ${stale.length} to (re)embed · ${touched.length} mtime-only (content unchanged) · ${backfill.length} hashed in place · ${dropped} removed`,
  );
  if (!stale.length) {
    console.log('index already current');
    process.exit(0);
  }

  const del = indexDb.prepare('DELETE FROM chunks WHERE file = ?');
  const ins = indexDb.prepare(
    'INSERT INTO chunks (note, layer, file, mtime, heading, text, vec, hash) VALUES (?,?,?,?,?,?,?,?)',
  );
  const pending = [];
  for (const f of stale) {
    del.run(f.full);
    for (const c of chunkNote(f.note, f.raw))
      pending.push({
        ...c,
        note: f.note,
        layer: f.layer,
        file: f.full,
        mtime: f.mtime,
        hash: f.hash,
      });
  }

  const BATCH = PROFILE.batch ?? 1; // embed() slices to the same size; keep them equal
  const t0 = Date.now();
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const vecs = await embed(batch.map((b) => DOC_PREFIX + b.text));
    batch.forEach((b, j) =>
      // mtime 0 / hash NULL on the way in, and the real pair only once the file is FINISHED, a
      // few lines down. Rows are autocommitted per batch and the SIGINT handler exits without a
      // rollback, so a run killed part way through a file used to leave that file carrying its
      // current mtime and hash over only the chunks that had landed — after which level 1 skipped
      // it on every later run and the missing chunks were never searchable again, invisibly
      // (--coverage passes on one surviving chunk). With the sentinel a half-written file fails
      // both levels next run and is simply re-embedded (2026-08-19).
      ins.run(b.note, b.layer, b.file, 0, b.heading, b.text, new Uint8Array(vecs[j].buffer), null),
    );
    try {
      fs.utimesSync(lockDir, new Date(), new Date());
    } catch {} // heartbeat: a slow model's build outlives the 30-min stale window
    if ((i / BATCH) % 10 === 0)
      console.log(`  ${Math.min(i + BATCH, pending.length)}/${pending.length} chunks`);
  }
  // Commit the identity of every file whose chunks all landed. One transaction: this is what makes
  // the run's result visible as a whole rather than as a half-finished state that looks finished.
  const seal = indexDb.prepare('UPDATE chunks SET mtime = ?, hash = ? WHERE file = ?');
  indexDb.exec('BEGIN');
  try {
    for (const f of stale) seal.run(f.mtime, f.hash, f.full);
    indexDb.exec('COMMIT');
  } catch (e) {
    indexDb.exec('ROLLBACK');
    throw e;
  }

  console.log(
    `indexed ${pending.length} chunks from ${stale.length} notes in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${DB_PATH}`,
  );
  process.exit(0);
}

// ---------------------------------------------------------------- consolidation gaps

if (flag('--clusters') || flag('--propose')) {
  const min = Number(val('--min') || PROFILE.clusterMin);
  // --size revives the flag deleted 2026-08-19 (no caller had ever set it) — --propose (#96) needs
  // its candidate rule to be configuration, not a literal, so the default it inherits must be one.
  const minSize = Number(val('--size') || 4);
  const cards = /** @type {(CardRow & { mtime: number, file: string })[]} */ (
    /** @type {DatabaseSync} */ (db)
      .prepare('SELECT note, layer, text, vec, mtime, file FROM chunks WHERE heading = ?')
      .all(CARD)
  ).map((r) => ({
    note: r.note,
    layer: r.layer,
    text: r.text,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM),
    mtime: r.mtime,
    file: r.file,
  }));
  if (!cards.length) {
    console.log('empty index — run --index first');
    process.exit(1);
  }

  const permanent = cards
    .filter((c) => c.layer === 'permanent')
    .map((c) => {
      try {
        return { ...c, links: linkTargets(fs.readFileSync(c.file, 'utf8')) };
      } catch {
        return c;
      }
    });
  const working = cards.filter((c) => c.layer !== 'permanent');
  const { gaps, covered } = consolidationGaps(working, permanent, min, minSize);
  const gapList = mistakesFirst(gaps);

  if (flag('--propose')) {
    const top = Number(val('--top') || 8);
    const written = proposeStagingNotes(VAULT, SLUG, gapList.slice(0, top));
    for (const r of written)
      console.log(
        `${r.status === 'written' ? 'proposed' : r.status}: Staging/${SLUG}/${r.file} (${r.members} members, best permanent/ ${r.bestScore})`,
      );
    console.log(
      `\n${written.length} candidate(s). Draft each with /memory:synthesize, then /memory:adopt to promote.`,
    );
    process.exit(0);
  }

  console.log(
    `${working.length} notes · ${permanent.length} permanent/ notes · clusters ≥${minSize} at ≥${min}: ${gapList.length}\n`,
  );
  for (const c of covered)
    console.log(`covered by ${c.by} (links ${c.linked}/${c.members.length})`);
  if (covered.length) console.log('');
  const top = Number(val('--top') || 8);
  const shown = gapList.slice(0, top);
  for (const { members: g, best, typical, borderline } of shown) {
    const mix = g.reduce(
      (m, x) => ((m[x.layer] = (m[x.layer] || 0) + 1), m),
      /** @type {Record<string, number>} */ ({}),
    );
    console.log(
      `${g.length} notes — ${Object.entries(mix)
        .map(([k, v]) => `${v} ${k}`)
        .join(', ')}`,
    );
    console.log(
      borderline
        ? `   nearest permanent/: ${best.note} ${best.s.toFixed(3)} vs typical member ${typical.toFixed(3)} — borderline; check whether it should absorb this`
        : `   no permanent/ note covers this (best ${best.note ?? 'n/a'} ${best.s.toFixed(3)} vs typical member ${typical.toFixed(3)})`,
    );
    // Every member, never a preview: /memory:synthesize step 2 must read every note in the cluster,
    // and a truncated list is how a synthesis silently gets built from part of one. The 6-member
    // cap and its `--members` escape hatch were deleted 2026-08-19 — nothing ever passed the flag,
    // and clusters are a handful of notes each.
    for (const x of g) console.log(`   · [${x.layer}] ${x.note}`);
    console.log('');
  }
  console.log(
    gapList.length
      ? `${gapList.length} topic(s) with no consolidated note${gapList.length > shown.length ? ` (showing the first ${shown.length}: Mistakes first, then largest)` : ''}. Writing one is a judgement call — this only finds where it is missing.`
      : 'every cluster is covered by a permanent/ note.',
  );
  process.exit(0);
}

// ---------------------------------------------------------------- cross-folder duplicates (#96)

if (flag('--cross-dupes')) {
  const linkMin = Number(val('--min') || PROFILE.clusterMin);
  const dupeMin = Number(val('--dupe-min') || PROFILE.dupeMin);
  const minSize = Number(val('--size') || 4); // same clustering step as --clusters/--propose
  const cards = /** @type {CardRow[]} */ (
    /** @type {DatabaseSync} */ (db)
      .prepare('SELECT note, layer, text, vec FROM chunks WHERE heading = ?')
      .all(CARD)
  ).map((r) => ({
    note: r.note,
    layer: r.layer,
    text: r.text,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM),
  }));
  const working = cards.filter((c) => c.layer !== 'permanent');
  const clusters = clusterNotes(working, linkMin).filter((g) => g.length >= minSize);
  let found = 0;
  for (const g of clusters) {
    const pairs = crossFolderPairs(g, dupeMin);
    for (const p of pairs) {
      found++;
      console.log(
        flag('--tsv')
          ? ['cross-dupe', p.s.toFixed(3), p.a.layer, p.a.note, p.b.layer, p.b.note].join('\t')
          : `${p.s.toFixed(3)} — [${p.a.layer}] ${p.a.note}  ⟷  [${p.b.layer}] ${p.b.note}`,
      );
    }
  }
  if (flag('--tsv')) process.exit(0);
  console.log(
    found
      ? `\n${found} cross-folder pair(s) at ≥${dupeMin} within a topic cluster — same lesson, different folder. Not auto-merged: judge each, then mark kept pairs with memory-mark.mjs.`
      : 'no cross-folder near-duplicates within any cluster.',
  );
  process.exit(0);
}

// ---------------------------------------------------------------- dedup

if (flag('--dupes')) {
  const min = Number(val('--min') || PROFILE.dupeMin);
  // One vector per note: the '(card)' chunk carries title + description + the opening body, which
  // for a short Insight note is effectively the whole note. Comparing cards keeps this O(notes²)
  // (~165k pairs, well under a second) instead of O(chunks²).
  const rawCards = /** @type {(CardRow & { file: string })[]} */ (
    /** @type {DatabaseSync} */ (db)
      .prepare('SELECT note, layer, file, text, vec FROM chunks WHERE heading = ?')
      .all(CARD)
  );
  assertVectorWidth(rawCards, DIM, 'dupes');
  const cards = rawCards.map((r) => ({
    note: r.note,
    layer: r.layer,
    text: r.text,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM),
  }));
  if (!cards.length && !tsvDupes) {
    console.log('empty index — run --index first');
    process.exit(1);
  }
  const fileOf = new Map(rawCards.map((r) => [r.note, r.file]));
  const pairs = reportPairs(cards, min, (n) => isManual(fileOf.get(n) ?? ''));
  if (flag('--tsv')) {
    for (const p of pairs)
      console.log(['dupe', p.s.toFixed(3), p.layer, p.a, p.layer, p.b].join('\t'));
    process.exit(0);
  }
  const byNote = new Map(cards.map((c) => [c.note, c]));
  console.log(`${cards.length} notes · same-folder pairs ≥ ${min}: ${pairs.length}`);
  console.log('(pairs with either note marked reconcile: manual are not reported)');
  console.log('(cross-folder pairs are complementary by design and are not reported)\n');
  for (const p of pairs.slice(0, Number(val('--top') || 30))) {
    console.log(`${p.s.toFixed(3)} [${p.layer}]`);
    for (const n of [p.a, p.b])
      console.log(
        `   ${n}\n      ${/** @type {Card} */ (byNote.get(n)).text.replace(/\s+/g, ' ').slice(0, 130)}…`,
      );
  }
  console.log('\nJudge each pair: merge when it adds coverage, keep when it only removes a file.');
  process.exit(0);
}

// ---------------------------------------------------------------- dedup eval

// The acceptance check for the write-time reconcile — the arm this replaced shipped on a measurement
// taken against the wrong distribution (11/16 on the pairs the slug arm had missed, 0/25 on the
// corpus) and reports CAUGHT/total with the FALSE count beside it, swept over every same-folder pair
// rather than only the truth set. See CLAUDE.md ("dupe-eval") and
// docs/decisions/2026-08-23-embedding-reconcile.md (the fires/caught/false sweep table).
//
// Truth file is JSONL, one record per judged pair: {"a": note, "b": note, "verdict": "dupe"|"keep"}.
// The KEEPS are part of the truth — cross-linking two distinct notes correctly RAISES their
// similarity and can push a keep pair over the bar; see
// docs/decisions/2026-08-23-embedding-reconcile.md ("An opt-out"). The truth file itself is
// gitignored, because it names a private vault's notes — see docs/architecture.md (the `eval/`
// row) and docs/plans/2026-08-23-embedding-reconcile.md.
if (flag('--dupe-eval')) {
  const truthFile = val('--truth');
  if (!truthFile) {
    console.log('usage: --dupe-eval --truth <file.jsonl> [--bars 0.75,0.70]');
    process.exit(1);
  }
  const rawCards = /** @type {CardRow[]} */ (
    /** @type {DatabaseSync} */ (db)
      .prepare('SELECT note, layer, text, vec FROM chunks WHERE heading = ?')
      .all(CARD)
  );
  assertVectorWidth(rawCards, DIM, 'dupe-eval');
  const cards = rawCards.map((r) => ({
    note: r.note,
    layer: r.layer,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM),
  }));
  if (!cards.length) {
    console.log('empty index, run --index first');
    process.exit(1);
  }
  /** @type {Set<string>} */
  const dupes = new Set();
  /** @type {Set<string>} */
  const keeps = new Set();
  /** @type {{ a: string, b: string, verdict: string }[]} */
  const truth = [];
  for (const line of fs.readFileSync(truthFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    truth.push(rec);
    (rec.verdict === 'keep' ? keeps : dupes).add(pairKey(rec.a, rec.b));
  }
  // A truth record naming a note the index does not hold is a truth file that has drifted past the
  // vault, usually a merged or renamed note. Silence here would deflate the caught column and read
  // as a worse predicate.
  const known = new Set(cards.map((c) => c.note));
  const absent = truth.filter((r) => !known.has(r.a) || !known.has(r.b));
  if (absent.length) {
    console.log(`${absent.length} truth pair(s) name notes absent from the index:`);
    for (const r of absent.slice(0, 10)) console.log(`   ${r.a} / ${r.b}`);
    console.log('');
  }
  const bars = (val('--bars') || String(PROFILE.dupeMin)).split(',').map(Number);
  console.log(`${cards.length} notes, truth: ${dupes.size} dupe, ${keeps.size} keep\n`);
  console.log('bar     fires  caught  missed  false  keeps-proposed');
  /** @type {{ s: number, a: string, b: string }[]} */
  let missedAt = [];
  const cell = (/** @type {number|string} */ v, /** @type {number} */ w) => String(v).padStart(w);
  for (const bar of bars) {
    const pairs = samefolderPairs(cards, bar);
    const r = sweepDupes(pairs, dupes, keeps);
    console.log(
      `${bar.toFixed(2)}  ${cell(r.fires, 6)}  ${cell(r.caught, 4)}/${dupes.size}  ` +
        `${cell(r.missed, 6)}  ${cell(r.falses, 5)}  ${cell(r.keepsProposed, 14)}`,
    );
    if (bar === bars[0]) {
      const fired = new Set(pairs.map((p) => pairKey(p.a, p.b)));
      const byNote = new Map(cards.map((c) => [c.note, c]));
      missedAt = truth
        .filter((x) => x.verdict !== 'keep' && !fired.has(pairKey(x.a, x.b)))
        .map((x) => {
          const a = byNote.get(x.a);
          const b = byNote.get(x.b);
          return { s: a && b ? dupeScore(a, b) : NaN, a: x.a, b: x.b };
        })
        .sort((y, z) => z.s - y.s);
    }
  }
  if (missedAt.length) {
    console.log(`\nmissed at ${bars[0]}:`);
    for (const m of missedAt) console.log(`   ${m.s.toFixed(3)}  ${m.a} / ${m.b}`);
  }
  console.log(
    '\n"false" is every firing not in the truth set as a duplicate, including unjudged pairs.',
  );
  console.log('"keeps-proposed" is what the reconcile: manual mark exists to suppress.');
  process.exit(0);
}

// ---------------------------------------------------------------- query

if (!queries.length && !flag('--serve')) {
  console.log(
    'usage: --index | --query "question" [--query "..."] [-k 5] [--all-projects] | --serve | --coverage | --dupes | --clusters | --propose | --cross-dupes',
  );
  process.exit(1);
}
const K = Number(val('-k') || 5);
const LEX_MODE = process.env.MEMORY_FUSE_LEX ?? DEFAULT_FUSE_LEX;

/**
 * Everything a query needs for ONE project, as a value rather than module state.
 *
 * It used to be module state, which is exactly why there had to be a server per project: the slug
 * was fixed before the socket existed. As a value, one process serves every project — and since the
 * model is ~1.3GB against ~15MB of vectors for a 3400-chunk index, the thing worth sharing is the
 * model, not the process.
 *
 * Throws rather than exiting: for the CLI a bad index is fatal, but for the server it is one bad
 * request among many, and a server that called process.exit() on a stale slug would take every other
 * project down with it.
 *
 * @param {string} slug
 * @returns {import('./lib/memory-semantic.mjs').Bundle}
 */
function loadIndex(slug) {
  if (!isIndexedSlug(DB_DIR, slug)) throw new Error(`no index for ${slug} — run --index first`);
  const dbPath = path.join(DB_DIR, `semantic-${slug}-${MODEL_KEY}.db`);
  // Closed in the finally: `.all()` materialises every row, so nothing below needs the handle, and
  // node:sqlite does NOT free it on GC. Measured 2026-08-17 — 200 unclosed DatabaseSync opens held
  // 201 fds, unchanged after an explicit global.gc(). In a 30-minute server that reopens on every
  // mtime bump, for every project, that is an fd leak ending in EMFILE. The same reason
  // unloadEmbedder() calls dispose() rather than trusting the garbage collector.
  const idb = new DatabaseSync(dbPath);
  try {
    // Same guard the CLI applies, per index: vectors from another model are noise that looks like a
    // score, and in a multi-project server one stale index must not be answered from.
    //
    const stored = idb.prepare("SELECT value FROM meta WHERE key = 'model'").get()?.value;
    const total = /** @type {{ c: number }} */ (idb.prepare('SELECT COUNT(*) c FROM chunks').get())
      .c;
    if (total && stored !== MODEL)
      throw new Error(`index for ${slug} was built with ${stored}, not ${MODEL} — run --index`);
    const rows = /** @type {ChunkRow[]} */ (
      idb.prepare('SELECT note, layer, heading, text, vec, file, mtime FROM chunks').all()
    );
    if (!rows.length) throw new Error('empty index — run --index first');
    return buildBundle(slug, dbPath, rows, {
      dropAliases: process.env.MEMORY_NO_ALIAS_CHUNKS === '1',
      lexMode: LEX_MODE,
      dim: DIM,
    });
  } finally {
    try {
      idb.close();
    } catch {
      /* already closed, or never opened cleanly — nothing left to release */
    }
  }
}

/** Each skip is logged once: `--serve` calls this on every `all` request. */
const skipped = new Set();

/**
 * Every real project's index as ONE bundle (mergeProjectRows). A stale or empty index is skipped,
 * not fatal: one bad project must not silence the others.
 * @param {(slug: string) => import('./lib/memory-semantic.mjs').Bundle} load
 */
function allProjects(load) {
  /** @type {import('./lib/memory-semantic.mjs').Bundle[]} */
  const parts = [];
  for (const slug of projectSlugs(DB_DIR, VAULT)) {
    try {
      parts.push(load(slug));
    } catch (e) {
      const line = `skipped ${slug}: ${/** @type {Error} */ (e).message}`;
      if (!skipped.has(line)) console.log(line);
      skipped.add(line);
    }
  }
  const sig = parts.map((b) => `${b.slug}@${b.loadedAt}`).join();
  const merged = () =>
    buildBundle('*', DB_DIR, mergeProjectRows(parts.map((b) => [b.slug, b.rowsUsed])), {
      lexMode: LEX_MODE,
      dim: DIM,
    });
  return { sig, merged };
}

// ---------------------------------------------------------------- serve
//
// Holds the model and index warm — a query becomes a socket round-trip instead of a ~1.5s/~3.1s
// load. Idle-exits so it cannot become a forgotten daemon; the hook respawns on demand. See
// docs/architecture.md "Flow 3 — the search daemon" for the MRR comparison that motivated it
// (0.158 keyword-only vs 0.547 this path).
if (flag('--serve')) {
  const net = await import('node:net');
  const sockPath = SERVE_SOCK; // probed and cleaned above; do NOT unlink again — by now another
  // server may legitimately own the path, and stealing it is what made these multiply.
  const IDLE_MS = paths.serveIdleMs();
  const MODEL_IDLE_MS = paths.modelIdleMs();
  const quit = () => {
    try {
      fs.unlinkSync(sockPath);
    } catch {}
    process.exit(0);
  };

  // Two timers, because the process and the model are two very different costs. The model is ~1.3G
  // and goes first; the process is ~150M once it has, and can afford to linger holding its indexes.
  let idle = setTimeout(quit, IDLE_MS);
  /** @type {NodeJS.Timeout | null} */
  let modelIdle = null;
  const armModelIdle = () => {
    if (modelIdle) clearTimeout(modelIdle);
    modelIdle = setTimeout(async () => {
      // A request still holding the session (see singleFlight.borrow) means the unload declines.
      // Re-arm rather than give up: only a new connection calls bump(), so without this the model
      // would sit loaded until the next request or the process exit — and the "retries on the next
      // tick" this comment claims would simply not be true.
      if (embedderCell.busy()) return armModelIdle();
      if (await unloadEmbedder())
        console.log(`unloaded model after ${MODEL_IDLE_MS / 60000}m idle`);
    }, MODEL_IDLE_MS);
    modelIdle.unref?.(); // must never be the reason the event loop stays alive
  };
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(quit, IDLE_MS);
    armModelIdle();
  };

  // Indexes are per project and loaded on demand — this is what lets ONE process serve every
  // project instead of one process per project. They are cheap next to the model (~15M of vectors
  // for 3400 chunks against ~1.3G of weights), so they are cached and never evicted; the process
  // idle timer is the upper bound on how long they live. The staleness policy lives in mtimeCache():
  // the index changes under us as notes are written, and a stale one is answered from silently.
  const indexCache = mtimeCache((slug) => {
    const fresh = loadIndex(slug);
    console.log(`loaded index ${slug} (${fresh.rowsUsed.length} chunks)`);
    return fresh;
  });
  function indexFor(/** @type {string} */ slug) {
    if (!isIndexedSlug(DB_DIR, slug)) throw new Error(`no index for ${slug} — run --index first`);
    let mtime = NaN; // a failed stat must RELOAD, not serve a cached index forever
    try {
      mtime = fs.statSync(path.join(DB_DIR, `semantic-${slug}-${MODEL_KEY}.db`)).mtimeMs;
    } catch {
      /* gone or unreadable — let loadIndex() report it properly */
    }
    return indexCache.get(slug, mtime);
  }

  // Rebuilt only when a part reloads, from the per-project cache above — not by re-reading every DB,
  // which took 2.4 s and so missed the hook's 700 ms timeout after any index changed (2026-12-02).
  /** @type {{ sig: string, bundle: import('./lib/memory-semantic.mjs').Bundle } | null} */
  let allCache = null;
  function allIndex() {
    const { sig, merged } = allProjects(indexFor);
    if (allCache?.sig !== sig) allCache = { sig, bundle: merged() };
    return allCache.bundle;
  }

  // Pay the model load now, not on the first real request. The hook only spawns this server because
  // it just had no answer, so the prompt after next is the one that benefits.
  await embed(['warm up so the first real request is not the one that pays for the model load']);

  const server = net.createServer((sock) => {
    bump();
    let buf = '';
    sock.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      const line = buf.slice(0, buf.indexOf('\n'));
      buf = '';
      try {
        const msg = JSON.parse(line);
        // A newer server has taken over — see evictableSockets(). Acknowledge first so it is not
        // left waiting on a socket that vanishes mid-write.
        if (msg.quit) {
          sock.end(JSON.stringify({ quitting: MODEL_KEY }) + '\n', quit);
          return;
        }
        // The slug is now a REQUEST field, not process state. Falling back to the server's own slug
        // keeps an older hook working against a newer server rather than answering from the wrong
        // project — the one failure that would be invisible, since wrong notes still look like notes.
        // Dupe mode: raw cosine against CARD vectors, not the query path's fused score. Answered
        // here rather than by a second process because this server already holds the model and the
        // per-slug index; the distiller's alternative was a 1.3GB model load per SessionEnd.
        // `mode` in the reply is load-bearing — an older server does not error on a request missing
        // it, it embeds the literal string "undefined" and answers confidently. See
        // docs/plans/2026-08-23-embedding-reconcile.md ("Socket dupe mode").
        if (typeof msg.dupe === 'string') {
          const { slug = SLUG, layer = '', min = PROFILE.dupeMin } = msg;
          const index = indexFor(slug);
          const [cv] = await embed([DOC_PREFIX + msg.dupe]);
          const cards = index.rowsUsed
            .filter((r) => r.heading === CARD)
            .map((r) => ({
              note: r.note,
              layer: r.layer,
              vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM),
            }));
          sock.end(
            JSON.stringify({
              mode: 'dupe',
              slug,
              best: bestDupe(cards, { layer, vec: cv }, min),
              // Returned so the caller can compare notes written earlier in the SAME run, which no
              // index has seen yet. Batching them into this request instead would make the server
              // embed more than one text at a time, and batch size is pinned to 1 because padding
              // changes the embedding.
              vec: Array.from(cv),
            }) + '\n',
          );
          return;
        }
        // `all` is the cross-project read; the hook decides it from config, the server just obeys.
        const { q, k = 5, slug = SLUG, all = false } = msg;
        const index = all ? allIndex() : indexFor(slug);
        const [qv] = await embed([QUERY_PREFIX + q]);
        const top = searchIn(index, q, qv, k);
        sock.end(
          JSON.stringify({
            slug,
            results: top.map(({ r, s }) => ({
              note: r.name ?? r.note,
              project: r.project,
              layer: r.layer,
              heading: r.heading,
              text: index.cardByNote.get(r.note) ?? r.text,
              matched: r.heading,
              score: +s.toFixed(4),
            })),
          }) + '\n',
        );
      } catch (e) {
        sock.end(JSON.stringify({ error: String(/** @type {Error} */ (e).message ?? e) }) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  // The probe above closes the window to ~1ms, not to zero: loading the index takes seconds, and
  // two hooks firing in that gap both get past it. Losing the bind race is not an error — the other
  // server is serving. Without this the loser died on an unhandled 'error' event, and since it is
  // spawned detached with stdio ignored, the stack trace went nowhere.
  server.on('error', (/** @type {NodeJS.ErrnoException} */ e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`already serving ${MODEL_KEY} (lost bind race)`);
      process.exit(0);
    }
    console.error(`serve failed: ${e.message}`);
    process.exit(1);
  });
  server.listen(sockPath, async () => {
    console.log(
      `serving ${MODEL_KEY} on ${sockPath} (all projects, model idle ${MODEL_IDLE_MS / 60000}m, exit ${IDLE_MS / 60000}m)`,
    );
    // The slug is a request field since 0.3.0, so one connection can read every indexed project.
    // macOS does not enforce unix-socket permissions uniformly, so this is defence in depth rather
    // than a guarantee — and never fatal: a server that cannot chmod must still serve (2026-08-18).
    try {
      fs.chmodSync(sockPath, 0o600);
    } catch {}
    armModelIdle(); // nothing has been served yet, so the model must already be on the clock
    // Take over from any leftover server. AFTER listen, so a failed bind never evicts the server
    // that beat us to it. Best-effort throughout: one that ignores us dies on its own idle timer,
    // which is the whole safety net here.
    const runDir = path.dirname(sockPath);
    const own = path.basename(sockPath);
    let evicted = 0;
    for (const name of evictableSockets(fs.readdirSync(runDir), own)) {
      const done = await new Promise((resolve) => {
        const c = net.createConnection(path.join(runDir, name));
        const fin = (/** @type {boolean} */ v) => {
          try {
            c.destroy();
          } catch {}
          resolve(v);
        };
        const t = setTimeout(() => fin(false), 1000);
        c.on('connect', () => c.write(JSON.stringify(QUIT) + '\n'));
        c.on('data', () => {
          clearTimeout(t);
          fin(true);
        });
        c.on('error', () => {
          clearTimeout(t);
          fin(false); // nobody home; its own startup probe unlinks the leftover
        });
      });
      if (done) evicted++;
    }
    if (evicted) console.log(`evicted ${evicted} stale server(s) — other model, or per-project`);
  });
  for (const sig of ['SIGINT', 'SIGTERM'])
    process.on(sig, () => {
      try {
        fs.unlinkSync(sockPath);
      } catch {}
      process.exit(0);
    });
} else {
  // The CLI is single-project by nature — its slug comes from cwd or --slug. A bad index here IS
  // fatal, unlike in the server, so the throw becomes the usage message it always was.
  let selfIndex;
  try {
    selfIndex = flag('--all-projects') ? allProjects(loadIndex).merged() : loadIndex(SLUG);
  } catch (e) {
    console.error(/** @type {Error} */ (e).message);
    process.exit(1);
  }
  const qvecs = await embed(queries.map((q) => QUERY_PREFIX + q));
  queries.forEach((q, qi) => {
    const top = searchIn(selfIndex, q, qvecs[qi], K);
    // --json: one machine-readable line per query, so the eval harness can score a whole case set in
    // a single process (the model loads once, not once per question).
    if (flag('--json')) {
      console.log(
        JSON.stringify({
          q,
          // `text` as --serve sends it, so the eval's injectedNotes() meets the hook's char budget.
          results: top.map(({ r, s }) => ({
            note: r.name ?? r.note,
            project: r.project,
            layer: r.layer,
            score: +s.toFixed(4),
            text: selfIndex.cardByNote.get(r.note) ?? r.text,
          })),
        }),
      );
      return;
    }
    if (flag('--tsv')) {
      for (const line of tsvLines(top)) console.log(line);
      return;
    }
    console.log(`\n## ${q}`);
    for (const { r, s } of top)
      console.log(
        `  ${s.toFixed(3)} [${r.layer}${r.project ? ` · ${r.project}` : ''}] ${r.name ?? r.note} — ${r.heading}\n      ${r.text.replace(/\s+/g, ' ').slice(0, 150)}…`,
      );
  });
}
