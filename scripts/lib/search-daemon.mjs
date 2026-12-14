// Both ends of the `memory-semantic.mjs --serve` socket: the clients every caller uses, the request
// handler, and the daemon's lifecycle. Why one module and the newest-wins version rule:
// docs/decisions/2026-12-05-search-daemon-protocol.md.
//
// Imported by the recall hook, so nothing here may be heavy or exit at load: memory-semantic.mjs
// (which exits on an unknown model) is imported only inside createHandler(), and node:sqlite never.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as paths from '../../hooks/lib/paths.mjs';
import { detach } from '../../hooks/lib/hook-io.mjs';
import { CARD, rankCards } from './lexical.mjs';
import { activeModel } from './model-default.mjs';

/** Wire-format version. Bump it only when a request or reply changes shape. */
export const V = 1;
export const QUIT = { quit: 1, v: V };

const QUIT_WAIT_MS = 500;
const SPAWN_DEDUP_MS = 10_000;

/** @typedef {{ note: string, layer: string, text: string | null }} Card */
/** @typedef {{ note: string, project?: string, layer: string, heading?: string, text?: string | null, score: number }} Hit */
/** @typedef {{ arm: 'semantic' | 'keyword', results: Hit[], spawned: boolean, error?: string }} SearchResult */
/** @typedef {{ ok: true, ms: number, hits: number | null } | { ok: false, reason: string }} ProbeResult */
/** @typedef {import('./memory-semantic.mjs').Bundle} Bundle */

/**
 * @param {string} [model]
 * @param {string} [home] `$CLAUDE_MEMORY_HOME`, or a test's state dir
 */
export function socketPath(model = activeModel(), home = paths.memoryHome()) {
  return path.join(home, 'run', `search-${model}.sock`);
}

// ---------------------------------------------------------------- client

/**
 * One newline-framed request. Resolves null on a refused connection, a timeout or bad JSON.
 * @param {object} msg
 * @param {{ sock: string, timeoutMs: number }} o
 * @returns {Promise<any>}
 */
function request(msg, { sock, timeoutMs }) {
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    c.setEncoding('utf8');
    let buf = '';
    const done = (/** @type {any} */ v) => {
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    c.on('connect', () => c.write(JSON.stringify({ ...msg, v: V }) + '\n'));
    c.on('data', (d) => (buf += d));
    c.on('end', () => {
      try {
        done(JSON.parse(buf));
      } catch {
        done(null);
      }
    });
    c.on('error', () => done(null));
  });
}

/** A reply from a daemon older than this client, including every daemon from before `v` existed. */
const outdated = (/** @type {any} */ r) => !(Number.isInteger(r?.v) && r.v >= V);

let lastSpawn = { at: -Infinity, ok: false };

/**
 * Detached `--serve`, from os.tmpdir() so a deleted worktree cannot fail it. A second call within
 * SPAWN_DEDUP_MS returns the first one's result instead of starting another process.
 * @returns {boolean} whether a process was started
 */
export function spawnDaemon() {
  if (Date.now() - lastSpawn.at < SPAWN_DEDUP_MS) return lastSpawn.ok;
  paths.stateDir('run');
  const pid = detach(
    process.execPath,
    [path.join(paths.scriptsDir, 'memory-semantic.mjs'), '--serve'],
    { cwd: os.tmpdir() },
  );
  lastSpawn = { at: Date.now(), ok: pid !== null };
  return lastSpawn.ok;
}

/**
 * Evict an outdated daemon and start ours. The QUIT ack is awaited: spawning first would find the
 * old socket still live, and the new daemon would exit instead of replacing it.
 * @param {string} sock
 * @param {() => unknown} spawn
 */
async function takeOver(sock, spawn) {
  await request(QUIT, { sock, timeoutMs: QUIT_WAIT_MS });
  return Boolean(spawn());
}

/** Keyword hits as a search tool shows them: 4 decimals, matches only. @param {readonly Hit[]} hits */
export const shownHits = (hits) =>
  hits.map((h) => ({ ...h, score: +h.score.toFixed(4) })).filter((h) => h.score > 0);

/**
 * Ask the daemon. On a miss — no socket, no answer in `timeoutMs`, or an outdated daemon, which is
 * told to QUIT — start ours for next time and answer from BM25 over `cards()`.
 * @param {{ q: string, k?: number, slug?: string, all?: boolean }} query
 * @param {{ timeoutMs: number, cards: () => readonly Card[], sock?: string, spawn?: () => unknown }} o
 * @returns {Promise<SearchResult>}
 */
export async function search(
  { q, k = 5, slug, all },
  { timeoutMs, cards, sock = socketPath(), spawn = spawnDaemon },
) {
  const r = fs.existsSync(sock)
    ? await request({ q, k, slug, all: all || undefined }, { sock, timeoutMs })
    : null;
  const keyword = () => rankCards(cards(), q, k);
  if (r && !outdated(r)) {
    if (Array.isArray(r.results)) return { arm: 'semantic', results: r.results, spawned: false };
    // A current daemon that refused this request needs no respawn.
    return {
      arm: 'keyword',
      results: keyword(),
      spawned: false,
      error: String(r.error ?? 'reply has no results'),
    };
  }
  const spawned = r ? await takeOver(sock, spawn) : Boolean(spawn());
  return { arm: 'keyword', results: keyword(), spawned };
}

/**
 * A dupe-mode request, waiting up to `waitMs` of WALL CLOCK for a cold daemon — a poll count would
 * let a daemon that accepts and stalls cost `reqMs` per poll. Null on any failure.
 * @param {{ dupe: string, slug: string, layer?: string, min?: number }} req
 * @param {{ waitMs: number, reqMs: number, pollMs?: number, sock?: string, spawn?: () => unknown }} o
 * @returns {Promise<any>}
 */
export async function dupe(
  req,
  { waitMs, reqMs, pollMs = 1_000, sock = socketPath(), spawn = spawnDaemon },
) {
  const deadline = Date.now() + waitMs;
  let spawned = false;
  for (;;) {
    if (fs.existsSync(sock)) {
      const r = await request(req, { sock, timeoutMs: reqMs });
      if (r && outdated(r)) {
        await takeOver(sock, spawn);
        spawned = true;
        // `mode` is the discriminator: an error reply from a current daemon will not change.
      } else if (r) return r.mode === 'dupe' ? r : null;
    }
    if (!spawned) {
      spawn();
      spawned = true;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

/**
 * Time one query against a daemon that is already listening. Never spawns: a refused connection
 * is a normal answer, because a socket file outlives the process that bound it.
 * @param {{ slug?: string, q?: string, timeoutMs?: number, sock?: string }} [o]
 * @returns {Promise<ProbeResult>}
 */
export function probe({
  slug,
  q = 'what did we decide',
  timeoutMs = 3000,
  sock = socketPath(),
} = {}) {
  return new Promise((resolve) => {
    if (!fs.existsSync(sock)) return resolve({ ok: false, reason: 'no socket' });
    const started = process.hrtime.bigint();
    const c = net.createConnection(sock);
    /** @param {ProbeResult} v */
    const done = (v) => {
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const timer = setTimeout(
      () => done({ ok: false, reason: `no answer in ${timeoutMs}ms` }),
      timeoutMs,
    );
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify({ q, k: 5, slug, v: V }) + '\n'));
    c.on('data', (d) => (buf += d));
    c.on('end', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      /** @type {number | null} */
      let hits = null;
      try {
        hits = JSON.parse(buf)?.results?.length ?? null;
      } catch {
        /* a reply we cannot parse is still a timing */
      }
      done({ ok: true, ms, hits });
    });
    c.on('error', (e) => {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      const reason =
        code === 'ECONNREFUSED' ? 'socket file is orphaned' : (code ?? 'connection failed');
      done({ ok: false, reason });
    });
  });
}

// ---------------------------------------------------------------- server

/**
 * The one reply mapper, for the socket and for `--query --json`. Display text is the note's CARD,
 * not the chunk that matched: an alias chunk wins matches but reads as a list of questions.
 * @param {Bundle} index
 * @param {readonly { r: import('./memory-semantic.mjs').ResultRow, s: number }[]} top
 * @returns {Hit[]}
 */
export function toHits(index, top) {
  return top.map(({ r, s }) => ({
    note: r.name ?? r.note,
    project: r.project,
    layer: r.layer,
    heading: r.heading,
    text: index.cardByNote.get(r.note) ?? r.text,
    score: +s.toFixed(4),
  }));
}

/**
 * @typedef {object} HandlerAdapters
 * @property {(texts: readonly string[]) => Promise<Float32Array[]>} embed one text per call in practice
 * @property {(slug: string) => Bundle} index throws for a slug with no usable index
 * @property {() => Bundle} [all] every project's index as one bundle
 * @property {(b: Bundle, q: string, qv: Float32Array, k: number) => Promise<{ r: import("./memory-semantic.mjs").ResultRow, s: number }[]>} [search] replaces searchIn (the reranker)
 */

/**
 * @param {HandlerAdapters} adapters
 * @returns {(msg: any) => Promise<Record<string, unknown>>}
 */
export function createHandler({ embed, index, all, search }) {
  /** @type {Promise<typeof import('./memory-semantic.mjs')> | null} */
  let lib = null;
  const model = activeModel();
  return async (msg) => {
    if (!msg || typeof msg !== 'object') return { v: V, error: 'request must be an object' };
    // QUIT before the version gate: the newer client sending it is the one taking over.
    if (msg.quit) return { v: V, quitting: model };
    if (Number.isInteger(msg.v) && msg.v > V)
      return { v: V, error: `request is protocol v${msg.v}, this daemon speaks v${V}` };
    try {
      const sem = await (lib ??= import('./memory-semantic.mjs'));
      // Dupe mode is raw cosine against CARD vectors (bestDupe), not the query path's fused score.
      if (typeof msg.dupe === 'string') {
        const { slug, layer = '', min = sem.PROFILE.dupeMin } = msg;
        const cards = index(slug)
          .rowsUsed.filter((r) => r.heading === CARD)
          .map((r) => ({ note: r.note, layer: r.layer, vec: r.vec }));
        const [cv] = await embed([sem.DOC_PREFIX + msg.dupe]);
        // `vec` lets the distiller compare notes written earlier in the same run, which no index
        // has seen; batching them into this request would break the batch-size-1 pin.
        const best = sem.bestDupe(cards, { layer, vec: cv }, min);
        return { v: V, mode: 'dupe', slug, best, vec: Array.from(cv) };
      }
      const { q, k = 5, slug, all: everyProject = false } = msg;
      if (typeof q !== 'string') return { v: V, error: 'q must be a string' };
      if (everyProject && !all) return { v: V, error: 'this daemon has no cross-project index' };
      const bundle = everyProject && all ? all() : index(slug);
      const [qv] = await embed([sem.QUERY_PREFIX + q]);
      return {
        v: V,
        slug,
        results: toHits(
          bundle,
          search ? await search(bundle, q, qv, k) : sem.searchIn(bundle, q, qv, k),
        ),
      };
    } catch (e) {
      return { v: V, error: String(/** @type {Error} */ (e)?.message ?? e) };
    }
  };
}

// Every other `search-*.sock` under run/ is a leftover: another model's daemon, or a per-slug name.
// ponytail: last-writer-wins, no coordination. Two daemons starting at once can evict each other and
// both die; the next prompt respawns one. Needs a lock only if that is ever observed.
/** @param {readonly string[]} names @param {string} ownName */
export function evictableSockets(names, ownName) {
  return names.filter((n) => n !== ownName && n.startsWith('search-') && n.endsWith('.sock'));
}

/**
 * Is something answering on `sock`? Only ECONNREFUSED proves a socket file has nobody behind it;
 * any other error leaves the file alone. A slow accept counts as live: not stealing from a daemon
 * that might be there is the safe direction (docs/decisions/2026-08-17-socket-unlink-race.md).
 * @param {string} sock
 * @param {number} [timeoutMs]
 * @returns {Promise<'absent' | 'live' | 'refused' | 'unknown'>}
 */
export function liveness(sock, timeoutMs = 1000) {
  if (!fs.existsSync(sock)) return Promise.resolve('absent');
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    const done = (/** @type {'live' | 'refused' | 'unknown'} */ v) => {
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done('live'), timeoutMs);
    c.on('connect', () => done('live'));
    c.on('error', (e) =>
      done(
        /** @type {NodeJS.ErrnoException} */ (e).code === 'ECONNREFUSED' ? 'refused' : 'unknown',
      ),
    );
  });
}

/**
 * @typedef {object} ServeOptions
 * @property {(msg: any) => Promise<Record<string, unknown>>} handle
 * @property {string} [sock]
 * @property {number} idleMs exit after this long with no connection
 * @property {number} [modelIdleMs] call onModelIdle after this long with no connection
 * @property {() => Promise<boolean>} [onModelIdle] false = busy, try again after another modelIdleMs
 * @property {() => Promise<unknown>} [warm] runs after the socket is known free, before listen
 * @property {(line: string) => void} [log]
 * @property {() => void} [exit]
 */

/**
 * Run the daemon. Resolves null when another daemon owns the socket — found live, or the winner of
 * a bind race — and otherwise once listening, with `quit()` for signal handlers.
 * @param {ServeOptions} o
 * @returns {Promise<{ server: net.Server, quit: () => void } | null>}
 */
export async function serve({
  handle,
  sock = socketPath(),
  idleMs,
  modelIdleMs = Infinity,
  onModelIdle = async () => true,
  warm = async () => {},
  log = console.log,
  exit = () => process.exit(0),
}) {
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  const state = await liveness(sock);
  if (state === 'live') {
    log(`already serving on ${sock}`);
    return null;
  }
  if (state === 'refused') fs.rmSync(sock, { force: true });
  await warm();

  /** @type {NodeJS.Timeout | undefined} */
  let idle;
  /** @type {NodeJS.Timeout | undefined} */
  let modelIdle;
  const quit = () => {
    clearTimeout(idle);
    clearTimeout(modelIdle);
    fs.rmSync(sock, { force: true });
    server.close();
    exit();
  };
  const armModelIdle = () => {
    clearTimeout(modelIdle);
    if (modelIdleMs === Infinity) return;
    modelIdle = setTimeout(async () => {
      if (!(await onModelIdle())) armModelIdle();
    }, modelIdleMs);
    modelIdle.unref();
  };
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(quit, idleMs);
    idle.unref(); // the listening server is what keeps the process alive
    armModelIdle();
  };

  const server = net.createServer((conn) => {
    bump();
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      const line = buf.slice(0, buf.indexOf('\n'));
      buf = '';
      /** @type {any} */
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        conn.end(JSON.stringify({ v: V, error: 'request is not JSON' }) + '\n');
        return;
      }
      const reply = await handle(msg);
      // Acknowledge a QUIT before going, so the evicting client is not left on a vanished socket.
      conn.end(JSON.stringify(reply) + '\n', msg?.quit ? quit : undefined);
    });
    conn.on('error', () => {});
  });

  const listening = await new Promise((resolve, reject) => {
    server.once('error', (/** @type {NodeJS.ErrnoException} */ e) =>
      e.code === 'EADDRINUSE' ? resolve(false) : reject(e),
    );
    server.listen(sock, () => resolve(true));
  });
  if (!listening) {
    log(`already serving on ${sock} (lost bind race)`);
    return null;
  }
  // macOS does not enforce unix-socket permissions uniformly: defence in depth, never fatal.
  try {
    fs.chmodSync(sock, 0o600);
  } catch {}
  bump();
  // AFTER listen, so a failed bind never evicts the daemon that beat us to it. A leftover that
  // ignores us dies on its own idle timer.
  const runDir = path.dirname(sock);
  let evicted = 0;
  for (const name of evictableSockets(fs.readdirSync(runDir), path.basename(sock)))
    if (await request(QUIT, { sock: path.join(runDir, name), timeoutMs: 1000 })) evicted++;
  if (evicted) log(`evicted ${evicted} stale server(s)`);
  return { server, quit };
}
