// The index store: the one module that knows the semantic index FILE — its name, schema, the CARD
// binding, the meta.model record and the BLOB <-> Float32Array encoding. Everyone else reads rows
// from it as values. The indexer (chunking, embedding, staleness) is a caller, not part of it.
// Why this lib module may import node:sqlite: docs/decisions/2026-12-05-index-store.md.
//
// Imported by the recall hook on every prompt: nothing heavy here, and nothing that exits.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { memoryHome } from '../../hooks/lib/paths.mjs';
import { CARD } from './lexical.mjs';
import { activeModel } from './model-default.mjs';
import { MODELS } from './models.mjs';

/** @typedef {{ note: string, layer: string, file: string, text: string }} CardRow */
/**
 * @typedef {{ note: string, layer: string, heading: string, file: string, text: string,
 *   mtime: number, vec: Float32Array }} VectorRow
 */
/** @typedef {Omit<VectorRow, 'file'> & { hash: string | null }} WriteRow */
/** @typedef {{ file: string, mtime: number, hash: string | null }} FileStamp */

// A slug or note name from a socket or HTTP client is a single path segment: no separator, no
// leading dot (a slug of `..` would make vaultSources() the vault root).
export const SAFE_NAME = /^[^./\\\0][^/\\\0]*$/;

/** Not created here: a read must never create state. */
export const indexDir = () => path.join(memoryHome(), 'db');

/** @param {string} slug @param {string} [model] a key of MODELS */
export function indexPath(slug, model = activeModel()) {
  return path.join(indexDir(), `semantic-${slug}-${model}.db`);
}

/**
 * `semantic-<slug>-<model>.db` -> its two parts. Both halves contain dashes, so the split is driven
 * by the KNOWN model keys, longest first (`bge-m3` and `bge-small-en` share a prefix).
 *
 * @param {string} file
 * @param {readonly string[]} modelKeys
 * @returns {{ slug: string, model: string } | null}
 */
export function parseIndexName(file, modelKeys) {
  if (!file.startsWith('semantic-')) return null;
  for (const model of [...modelKeys].sort((a, b) => b.length - a.length)) {
    const tail = `-${model}.db`;
    if (!file.endsWith(tail)) continue;
    const slug = file.slice('semantic-'.length, -tail.length);
    if (slug) return { slug, model };
  }
  return null;
}

/** @param {string} [model] @returns {string[]} */
export function indexedSlugs(model = activeModel()) {
  let names;
  try {
    names = fs.readdirSync(indexDir());
  } catch {
    return [];
  }
  return names
    .map((n) => parseIndexName(n, [model])?.slug ?? '')
    .filter((s) => SAFE_NAME.test(s))
    .sort();
}

/** @param {unknown} slug @param {string} [model] @returns {slug is string} */
export function isIndexedSlug(slug, model) {
  return typeof slug === 'string' && SAFE_NAME.test(slug) && indexedSlugs(model).includes(slug);
}

/**
 * A stored vector whose byte length is not the profile's is from another model, and reading it as
 * `dim` floats does not throw — it returns a plausible score (the 384 + 1024 table, 2026-08-15).
 *
 * @param {readonly { vec?: { byteLength: number } | null }[]} rows
 * @param {number} dim
 * @param {string} [label]
 */
export function checkVectorWidth(rows, dim, label = 'index') {
  const want = dim * 4;
  const bad = rows.filter((r) => r.vec?.byteLength !== want);
  if (!bad.length) return;
  const widths = [...new Set(bad.map((r) => r.vec?.byteLength ?? 'missing'))].join(', ');
  throw new Error(
    `${label}: ${bad.length}/${rows.length} vectors are ${widths} bytes, expected ${want} (${dim}-dim). ` +
      'The index mixes models — results would be silent nonsense. Run --index --rebuild.',
  );
}

/** @param {string} file */
function refuseWal(file) {
  // A read-only connection can still create WAL sidecars; header bytes 18/19 are 2 in WAL mode.
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header[18] === 2 || header[19] === 2)
    throw new Error('cannot scan a WAL-mode index without creating sidecars');
}

/**
 * @typedef {object} Index
 * @property {string} path
 * @property {string | undefined} storedModel the model id the index records; undefined when none
 * @property {boolean} schemaStale the table predates the `hash` column
 * @property {() => CardRow[]} cards
 * @property {(o?: { cardsOnly?: boolean, label?: string }) => VectorRow[]} vectors throws on a model or width mismatch
 * @property {() => { chunks: number, notes: number }} counts
 * @property {() => string[]} notes
 * @property {(file: string, rows: readonly WriteRow[]) => void} replaceFile
 * @property {(file: string) => void} deleteFile
 * @property {() => Map<string, FileStamp>} fileStamps
 * @property {(stamps: readonly FileStamp[]) => void} stampFiles
 * @property {() => void} setModel
 * @property {() => void} addHashColumn
 * @property {() => void} clear
 * @property {() => void} close
 */

/**
 * The project's index for `model`. Read opens hold no handle: every read opens, materialises and
 * closes, because node:sqlite does not free a handle on GC (200 opens held 201 fds, 2026-08-17).
 * A write open holds one until close(), and is the only kind that creates the file or the schema.
 *
 * @param {string} slug
 * @param {{ model?: string, write?: boolean, noSidecars?: boolean }} [o]
 * @returns {Index | null} null when there is no file to read
 */
export function openIndex(slug, { model = activeModel(), write = false, noSidecars = false } = {}) {
  const file = indexPath(slug, model);
  const profile = MODELS[model];
  /** @type {DatabaseSync | null} */
  let wdb = null;
  if (write) {
    fs.mkdirSync(indexDir(), { recursive: true });
    wdb = new DatabaseSync(file);
    wdb.exec(`CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY, note TEXT, layer TEXT, file TEXT, mtime INTEGER,
  heading TEXT, text TEXT, vec BLOB, hash TEXT)`);
    wdb.exec('CREATE INDEX IF NOT EXISTS chunks_file ON chunks(file)');
    wdb.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  } else {
    if (!fs.existsSync(file)) return null;
    if (noSidecars) refuseWal(file);
  }

  /** @template T @param {(db: DatabaseSync) => T} fn @returns {T} */
  const read = (fn) => {
    if (wdb) return fn(wdb);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const writer = () => {
    if (!wdb) throw new Error('index opened read-only');
    return wdb;
  };
  /** @param {DatabaseSync} db @param {() => void} fn */
  const tx = (db, fn) => {
    db.exec('BEGIN');
    try {
      fn();
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const modelId = () => {
    if (!profile) throw new Error(`unknown model ${model}`);
    return profile.id;
  };
  /** @type {{ v: string | undefined } | null} */
  let storedModel = null;
  /** @type {boolean | null} */
  let schemaStale = null;

  return {
    path: file,
    get storedModel() {
      storedModel ??= read((db) => {
        try {
          const row = db.prepare("SELECT value FROM meta WHERE key = 'model'").get();
          return { v: /** @type {string | undefined} */ (row?.value) };
        } catch {
          return { v: undefined }; // no meta table: written before it existed
        }
      });
      return storedModel.v;
    },
    // Detect only; the ALTER is addHashColumn(), which only --index calls beside its backfill
    // (docs/decisions/2026-08-19-hash-column-migration.md).
    get schemaStale() {
      schemaStale ??= read((db) => {
        const cols = db.prepare('PRAGMA table_info(chunks)').all();
        return cols.length > 0 && !cols.some((c) => c.name === 'hash');
      });
      return schemaStale;
    },
    cards: () =>
      /** @type {CardRow[]} */ (
        /** @type {unknown} */ (
          read((db) =>
            db
              .prepare(
                'SELECT note, layer, file, text FROM chunks WHERE heading = ? ORDER BY rowid',
              )
              .all(CARD)
              .map((r) => ({ ...r })),
          )
        )
      ),
    vectors({ cardsOnly = false, label = 'index' } = {}) {
      const rows = read((db) =>
        cardsOnly
          ? db
              .prepare(
                'SELECT note, layer, heading, file, text, mtime, vec FROM chunks WHERE heading = ? ORDER BY rowid',
              )
              .all(CARD)
          : db
              .prepare(
                'SELECT note, layer, heading, file, text, mtime, vec FROM chunks ORDER BY rowid',
              )
              .all(),
      );
      if (!rows.length) return [];
      // Unknown counts as mismatched: an index from before the meta table records no model.
      if (!profile || this.storedModel !== profile.id)
        throw new Error(
          `index for ${slug} was built with ${this.storedModel ?? '(unrecorded)'}, but ${profile?.id ?? model} is configured — run --index to rebuild.`,
        );
      const dim = profile.dim;
      checkVectorWidth(/** @type {{ vec?: Uint8Array }[]} */ (rows), dim, label);
      return rows.map((r) => {
        const v = /** @type {Uint8Array} */ (r.vec);
        return /** @type {VectorRow} */ ({
          ...r,
          vec: new Float32Array(v.buffer, v.byteOffset, dim),
        });
      });
    },
    counts: () =>
      read((db) => {
        const r = /** @type {{ chunks: number, notes: number }} */ (
          db.prepare('SELECT COUNT(*) chunks, COUNT(DISTINCT file) notes FROM chunks').get()
        );
        return { chunks: r.chunks, notes: r.notes };
      }),
    notes: () =>
      read((db) =>
        db
          .prepare('SELECT DISTINCT note FROM chunks')
          .all()
          .map((r) => /** @type {string} */ (r.note)),
      ),

    // A file's rows are replaced in one transaction with their real mtime and hash, so a run killed
    // part way leaves each file either whole or as it was — never a partial file that looks current.
    replaceFile(f, rows) {
      const db = writer();
      const ins = db.prepare(
        'INSERT INTO chunks (note, layer, file, mtime, heading, text, vec, hash) VALUES (?,?,?,?,?,?,?,?)',
      );
      tx(db, () => {
        db.prepare('DELETE FROM chunks WHERE file = ?').run(f);
        for (const r of rows)
          ins.run(
            r.note,
            r.layer,
            f,
            r.mtime,
            r.heading,
            r.text,
            new Uint8Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength),
            r.hash,
          );
      });
    },
    deleteFile(f) {
      writer().prepare('DELETE FROM chunks WHERE file = ?').run(f);
    },
    // MAX(mtime)/MIN(hash) cannot come from different rows: replaceFile writes one pair per file.
    fileStamps: () =>
      new Map(
        writer()
          .prepare('SELECT file, MAX(mtime) AS mtime, MIN(hash) AS hash FROM chunks GROUP BY file')
          .all()
          .map((r) => [/** @type {string} */ (r.file), /** @type {FileStamp} */ ({ ...r })]),
      ),
    // One transaction: 1000 files x 4 chunks took 667 ms autocommitted, 31 ms wrapped (2026-08-19).
    stampFiles(stamps) {
      const db = writer();
      const bump = db.prepare('UPDATE chunks SET mtime = ?, hash = ? WHERE file = ?');
      tx(db, () => {
        for (const s of stamps) bump.run(s.mtime, s.hash, s.file);
      });
    },
    setModel() {
      writer()
        .prepare(
          'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run('model', modelId());
      storedModel = null;
    },
    addHashColumn() {
      writer().exec('ALTER TABLE chunks ADD COLUMN hash TEXT');
      schemaStale = null;
    },
    clear() {
      writer().exec('DELETE FROM chunks');
    },
    close() {
      try {
        wdb?.close();
      } catch {
        /* already closed */
      }
      wdb = null;
    },
  };
}
