#!/usr/bin/env node
// CLI entry for the /memory:doctor --perf, --stats and --hooks reports, and the --checks rows. Owns argv and stdout; the logic is in scripts/lib/doctor-perf.mjs, scripts/lib/recall-stats.mjs,
// scripts/lib/hook-stats.mjs and scripts/lib/doctor-checks.mjs.
//
// `--stats` is the read side of the recall log: what recall decided, how often it abstained and
// which notes it never surfaced. `--hooks` is the read side of the hook log: what every hook did,
// how long it took, and how close it ran to the timeout the manifest declares for it. Each is a
// separate flag rather than more of `--perf` because each answers a different question — "is this
// helping" and "is this alive" rather than "why is this slow". All three are equally read-only.
import { hooksDir, memoryHome, projectKey, vault } from '../hooks/lib/paths.mjs';
import { activeModel } from './lib/model-default.mjs';
import { MODELS } from './lib/models.mjs';
import { report } from './lib/doctor-perf.mjs';
import { checkRows } from './lib/doctor-checks.mjs';
import { report as recallReport } from './lib/recall-stats.mjs';
import { report as hookReport } from './lib/hook-stats.mjs';
import { report as actionReport } from './lib/action-stats.mjs';
import { openIndex, parseIndexName } from './lib/index-store.mjs';
import path from 'node:path';

// Read-only, and null on anything unreadable so the report can say so rather than drop the row.
/** @type {import('./lib/doctor-perf.mjs').CountsReader} */
const counts = (file) => {
  try {
    const name = parseIndexName(path.basename(file), Object.keys(MODELS));
    return name ? (openIndex(name.slug, { model: name.model })?.counts() ?? null) : null;
  } catch {
    return null;
  }
};

// The note set of THIS project's index, for the never-injected list. A missing or unreadable db is
// null — that one line then reports "not measured" and the rest of the report stands.
/** @param {string} slug @returns {string[] | null} */
const indexNotes = (slug) => {
  try {
    return openIndex(slug, { model })?.notes() ?? null;
  } catch {
    return null;
  }
};

// argv is positional-then-flags: `doctor-perf.mjs [cwd] [--stats[=days]] [--hooks[=days]] [--actions[=days]]`.
// Anything else is ignored rather than an error — this is invoked from a report that must always
// exit 0.
const args = process.argv.slice(2);
const statsArg = args.find((a) => a === '--stats' || a.startsWith('--stats='));
const hooksArg = args.find((a) => a === '--hooks' || a.startsWith('--hooks='));
const actionsArg = args.find((a) => a === '--actions' || a.startsWith('--actions='));
const checksArg = args.includes('--checks');
const cwd = args.find((a) => !a.startsWith('--')) || process.cwd();
/** @param {string} [arg] @returns {number | undefined} */
const windowOf = (arg) => {
  const n = Number(arg?.split('=')[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

// `null` rather than a placeholder when the key does not resolve: `--stats` FILTERS on this, and a
// slug no line can match would empty the whole report behind a message that reads like a bug. The
// machine-wide view is the honest answer there, and render() says which one it is showing.
/** @type {string | null} */
let slug = null;
try {
  slug = projectKey(cwd);
} catch {
  /* reported as (unresolved) in the perf report, and as machine-wide in --stats */
}

const state = memoryHome();
const model = activeModel();

// ADDITIVE, not a ternary. `commands/doctor.md` tells the model the flags may be combined, and
// through doctor.sh they are — it invokes this script once per flag. Passed together to the entry
// itself, a ternary chain silently printed one section and dropped the rest, so the doc was true
// only by accident of which wrapper was used.
if (checksArg)
  process.stdout.write(
    `${checkRows({ vault: vault(), slug: slug ?? '', state, model }).join('\n')}\n`,
  );

if (hooksArg)
  process.stdout.write(
    hookReport({
      logDir: path.join(state, 'logs'),
      // The manifest is the ONLY source of the timeouts. Read at run time and never copied into
      // a log line or into the reader, because a duplicated timeout drifts in silence.
      manifest: path.join(hooksDir, 'hooks.json'),
      days: windowOf(hooksArg),
      slug,
    }),
  );

if (statsArg)
  process.stdout.write(
    recallReport({
      logDir: path.join(state, 'logs'),
      days: windowOf(statsArg),
      indexNotes: slug ? indexNotes(slug) : null,
      // The logs are machine-wide and the index is not, so the report is scoped to THIS project —
      // otherwise one project's never-injected notes would be measured against every project's
      // retrievals. doctor.sh runs this from $PWD for exactly that reason.
      slug,
    }),
  );

if (actionsArg)
  process.stdout.write(
    actionReport({ logDir: path.join(state, 'logs'), days: windowOf(actionsArg), slug }),
  );

// The perf report is the DEFAULT, so it prints when no flag selected something else.
if (!hooksArg && !statsArg && !actionsArg && !checksArg)
  process.stdout.write(
    await report({
      state,
      activeModel: model,
      activeSlug: slug ?? '(unresolved)',
      modelKeys: Object.keys(MODELS),
      counts,
    }),
  );
