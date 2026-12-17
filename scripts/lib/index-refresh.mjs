// Bring one project's index up to date with its notes. The cross-process lock and every message
// stay in scripts/memory-semantic.mjs; see docs/architecture.md "Flow 2".
import fs from 'node:fs';
import { DOC_PREFIX, MODEL, PROFILE, chunkNote, contentHash } from './memory-semantic.mjs';

/** @typedef {import('./index-store.mjs').Index} Index */
/** @typedef {{ full: string, layer: string, note: string, mtime: number }} NoteFile */
/**
 * @typedef {object} RefreshPlan
 * @property {number} notes
 * @property {number} stale
 * @property {number} touched
 * @property {number} backfilled
 * @property {number} dropped
 * @property {number} chunks
 * @property {'model' | 'flag' | null} rebuilt
 * @property {string | undefined} previousModel
 * @property {boolean} migrated
 */

/**
 * Level 1 skips a note whose mtime matches without reading it. Level 2 reads and hashes a note whose
 * mtime moved, and re-embeds it only when the bytes changed. A NULL hash is filled in place.
 * `onPlan` runs once after the scan, before any embedding.
 * @param {{
 *   files: readonly NoteFile[],
 *   index: Index,
 *   embed: (texts: readonly string[]) => Promise<Float32Array[]>,
 *   rebuild?: boolean,
 *   heartbeat?: () => void,
 *   progress?: (done: number, total: number) => void,
 *   onPlan?: (plan: RefreshPlan) => void,
 * }} o
 * @returns {Promise<RefreshPlan>}
 */
export async function refreshIndex({
  files,
  index,
  embed,
  rebuild = false,
  heartbeat = () => {},
  progress = () => {},
  onPlan = () => {},
}) {
  const migrated = Boolean(index.schemaStale);
  if (migrated) index.addHashColumn();
  const previousModel = index.storedModel;
  const modelChanged = index.counts().chunks > 0 && previousModel !== MODEL;
  if (modelChanged || rebuild) index.clear();
  index.setModel();

  const known = index.fileStamps();
  const live = new Set(files.map((f) => f.full));
  let dropped = 0;
  for (const f of known.keys())
    if (!live.has(f)) {
      index.deleteFile(f);
      dropped++;
    }

  const stale = [];
  const touched = [];
  const backfill = [];
  for (const f of files) {
    const prev = known.get(f.full);
    if (prev && prev.mtime === f.mtime) {
      // The one read on level 1, once per note in an index's life: an index from before the hash
      // column, or written by an older install sharing the db (decisions/2026-08-19-hash-column-migration.md).
      if (prev.hash == null) backfill.push({ ...f, hash: contentHash(fs.readFileSync(f.full)) });
      continue;
    }
    const buf = fs.readFileSync(f.full);
    const hash = contentHash(buf);
    if (prev && prev.hash === hash) touched.push({ ...f, hash });
    else stale.push({ ...f, raw: buf.toString('utf8'), hash });
  }
  // Without the new mtime every later run re-reads the synced notes; the storm is the whole vault.
  if (touched.length || backfill.length)
    index.stampFiles([...touched, ...backfill].map((f) => ({ ...f, file: f.full })));

  const work = stale.map((f) => ({ f, parts: chunkNote(f.note, f.raw) }));
  const total = work.reduce((n, w) => n + w.parts.length, 0);
  /** @type {RefreshPlan} */
  const plan = {
    notes: files.length,
    stale: stale.length,
    touched: touched.length,
    backfilled: backfill.length,
    dropped,
    chunks: total,
    rebuilt: modelChanged ? 'model' : rebuild ? 'flag' : null,
    previousModel,
    migrated,
  };
  onPlan(plan);

  const BATCH = PROFILE.batch ?? 1;
  let done = 0;
  for (const { f, parts } of work) {
    /** @type {import('./index-store.mjs').WriteRow[]} */
    const rows = [];
    for (let i = 0; i < parts.length; i += BATCH) {
      const batch = parts.slice(i, i + BATCH);
      const vecs = await embed(batch.map((b) => DOC_PREFIX + b.text));
      batch.forEach((b, j) =>
        rows.push({
          note: f.note,
          layer: f.layer,
          heading: b.heading,
          text: b.text,
          vec: vecs[j],
          mtime: f.mtime,
          hash: f.hash,
        }),
      );
      heartbeat();
      progress(done, total);
      done += batch.length;
    }
    // Whole file or nothing: a killed run once left a note stamped current over half its chunks.
    index.replaceFile(f.full, rows);
  }
  return plan;
}
