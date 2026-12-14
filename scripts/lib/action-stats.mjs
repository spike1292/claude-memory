// The read side of the actions log (#278): slash commands, CLI runs and MCP tool calls, counted
// per action with outcomes, latency and the harness that ran them. `/memory:doctor --actions`.
import path from 'node:path';
import { DEFAULT_DAYS, logFiles, percentile, readLines } from './recall-stats.mjs';

/**
 * @typedef {{ kind?: string, action?: string, outcome?: string, ms?: number, harness?: string,
 *   host?: string, slug?: string | null, child?: boolean, machine?: boolean }} ActionLine
 * @typedef {{ key: string, runs: number, errors: number, ms: number[] }} ActionRow
 */

/**
 * @param {readonly ActionLine[]} lines
 * @param {string | null} [slug] null is the machine-wide view
 */
export function summarize(lines, slug = null) {
  const scoped = slug ? lines.filter((l) => l.slug === slug) : lines;
  const person = scoped.filter((l) => !l.child && !l.machine);
  /** @type {Map<string, ActionRow>} */
  const rows = new Map();
  /** @type {Map<string, number>} */
  const harnesses = new Map();
  const hosts = new Set();
  for (const l of person) {
    const key = `${l.kind ?? '?'} ${l.action ?? '?'}`;
    const row = rows.get(key) ?? { key, runs: 0, errors: 0, ms: [] };
    row.runs++;
    if (l.outcome === 'error') row.errors++;
    if (typeof l.ms === 'number') row.ms.push(l.ms);
    rows.set(key, row);
    const h = l.harness ?? 'unknown';
    harnesses.set(h, (harnesses.get(h) ?? 0) + 1);
    if (l.host) hosts.add(l.host);
  }
  return {
    slug,
    total: lines.length,
    scoped: scoped.length,
    left: scoped.length - person.length,
    rows: [...rows.values()].sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key)),
    harnesses: [...harnesses].sort((a, b) => b[1] - a[1]),
    hosts: hosts.size,
  };
}

/** @param {ReturnType<typeof summarize>} s */
export function render(s) {
  if (!s.total) return 'not measured — no action has been logged yet.';
  if (!s.scoped)
    return `${s.total} line(s) in the window, none belong to ${s.slug}. The logs are machine-wide.`;
  /** @param {number | null} v */
  const ms = (v) => (v === null ? '-' : String(Math.round(v)));
  const table = [
    ['action', 'runs', 'errors', 'p50 ms', 'p95 ms'],
    ...s.rows.map((r) => [
      r.key,
      String(r.runs),
      String(r.errors),
      ms(percentile(r.ms, 50)),
      ms(percentile(r.ms, 95)),
    ]),
  ];
  const width = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
  const out = table.map((r) =>
    r
      .map((c, i) => c.padEnd(width[i]))
      .join('  ')
      .trimEnd(),
  );
  out.push('', `harness: ${s.harnesses.map(([h, n]) => `${h} ${n}`).join(', ')}`);
  if (s.hosts > 1) out.push(`from ${s.hosts} hosts`);
  if (s.left) out.push(`${s.left} line(s) from child or machine runs left out.`);
  out.push('', 'A slash command is logged when it starts, so it has no ms.');
  return out.join('\n');
}

/**
 * @param {{ logDir: string, days?: number, slug?: string | null }} options
 * @returns {string}
 */
export function report({ logDir, days = DEFAULT_DAYS, slug = null }) {
  const files = logFiles(logDir, days, 'actions');
  const body = render(summarize(/** @type {ActionLine[]} */ (readLines(files)), slug));
  const head = files.length
    ? `${files.length} log file(s), newest: ${path.basename(files[files.length - 1])}` +
      (slug ? `; project ${slug}` : '; machine-wide')
    : `no action logs in ${logDir}.`;
  return `\naction analytics\n${`${head}\n\n${body}`.replace(/^(?=.)/gm, '  ')}\n`;
}
