import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{ script: string, usage: string, about: string, args?: (rest: string[]) => string[] }} Command */

/** @type {Record<string, Command>} */
export const COMMANDS = {
  search: {
    script: 'memory-semantic.mjs',
    usage: 'search <query...> [-k 5] [--json] [--slug <slug>] [--vault <dir>]',
    about: 'search the vault; one hit per line: score<TAB>layer<TAB>path<TAB>snippet',
    args: searchArgs,
  },
  index: {
    script: 'memory-semantic.mjs',
    usage: 'index [dir] [--rebuild]',
    about: "build or refresh this project's search index",
    args: (rest) => ['--index', ...rest],
  },
  semantic: {
    script: 'memory-semantic.mjs',
    usage: 'semantic --coverage | --dupes | --clusters | --check-embedding | ...',
    about: 'run memory-semantic.mjs with its own flags',
  },
  doctor: {
    script: 'doctor.sh',
    usage: 'doctor [--perf | --stats | --hooks | --actions]',
    about: 'diagnose the install (read-only)',
  },
  eval: {
    script: 'memory-eval.mjs',
    usage: 'eval --run [--cases <path>] [--json] | --generate <n> | --author',
    about: 'score retrieval against a fixed case set',
  },
  setup: {
    script: 'memory-setup.mjs',
    usage: 'setup [--vault <path>] [--model <name>] [--force]',
    about: 'write config.json, state dirs, download and check the model, build the index',
  },
  prune: {
    script: 'memory-prune.mjs',
    usage: 'prune [--slug <key>] [--dry-run]',
    about: 'archive logs older than 90 days, refresh the index, list candidate duplicates',
  },
  curate: {
    script: 'memory-curate.mjs',
    usage: 'curate [--dry-run] [--json]',
    about: 'move cold Mistake and Pattern notes into Archive/, one git commit',
  },
  mark: {
    script: 'memory-mark.mjs',
    usage: 'mark [--unmark] <note> [...]',
    about: 'set reconcile: manual so nothing auto-merges into a note',
  },
  merge: {
    script: 'memory-merge.mjs',
    usage: 'merge [--dry-run] <survivor> <redundant> [...] | --plan <file.json>',
    about: 'merge duplicate notes into one survivor',
  },
  adopt: {
    script: 'memory-adopt.mjs',
    usage: 'adopt <staged-note> --min-rank1 <percent> [--cases <path>] | --dry-run',
    about: 'promote a reviewed Staging/ draft into permanent/',
  },
  audit: {
    script: 'memory-audit-checks.mjs',
    usage: 'audit [repo] | --check-file <f> | --deferred',
    about: 'mechanical vault-audit checks',
  },
  mcp: {
    script: 'memory-mcp.mjs',
    usage: 'mcp',
    about: 'stdio MCP server with one tool, memory_search',
  },
};

/** @param {string[]} rest */
function searchArgs(rest) {
  const out = [];
  const words = [];
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') {
      words.push(...rest.slice(i + 1));
      break;
    }
    if (a === '--json') json = true;
    else if (a === '-k' || a === '--slug' || a === '--vault') {
      if (!rest[i + 1] || rest[i + 1].startsWith('-'))
        throw new Error(`search: ${a} needs a value`);
      out.push(a, rest[++i]);
    } else words.push(a);
  }
  const query = words.join(' ');
  if (!query.trim()) throw new Error('search needs a query');
  return ['--query', query, ...out, json ? '--json' : '--tsv'];
}

/** @param {string} version */
export function help(version) {
  const w = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  return [
    `claude-memory ${version} — layered memory over a Markdown vault`,
    '',
    'usage: claude-memory <command> [args]   (claude-memory <command> --help for its flags)',
    '',
    ...Object.entries(COMMANDS).map(([k, c]) => `  ${k.padEnd(w)}  ${c.about}`),
  ].join('\n');
}

/**
 * The argv for one subcommand, or the text to print instead.
 *
 * @param {string[]} argv
 * @param {{ scriptsDir: string, node: string, version: string }} env
 * @returns {{ print: string, code: number } | { cmd: string, args: string[] }}
 */
export function resolve(argv, { scriptsDir, node, version }) {
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help')
    return { print: help(version), code: 0 };
  if (name === '--version' || name === '-v') return { print: version, code: 0 };
  if (!Object.hasOwn(COMMANDS, name))
    return { print: `unknown command: ${name}\n\n${help(version)}`, code: 1 };
  const c = COMMANDS[name];
  if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h'))
    return { print: `usage: claude-memory ${c.usage}\n\n${c.about}`, code: 0 };
  let args;
  try {
    args = c.args ? c.args(rest) : rest;
  } catch (e) {
    return {
      print: `${/** @type {Error} */ (e).message}\nusage: claude-memory ${c.usage}`,
      code: 1,
    };
  }
  const file = path.join(scriptsDir, c.script);
  return c.script.endsWith('.sh')
    ? { cmd: 'bash', args: [file, ...args] }
    : { cmd: node, args: [file, ...args] };
}

/**
 * A warning when this CLI and the plugin that last ran a SessionStart differ in version — once per
 * pair, claimed with `wx` like log retention, so an agent calling search in a loop sees it once.
 *
 * @param {string} home $CLAUDE_MEMORY_HOME
 * @param {string} version
 * @returns {string | null}
 */
export function versionWarning(home, version) {
  let plugin;
  try {
    const root = fs.readFileSync(path.join(home, 'plugin-root'), 'utf8').trim();
    plugin = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
  if (
    typeof plugin !== 'string' ||
    !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(plugin) ||
    plugin === version
  )
    return null;
  try {
    fs.mkdirSync(path.join(home, 'run'), { recursive: true });
    fs.closeSync(fs.openSync(path.join(home, 'run', `version-warned-${version}-${plugin}`), 'wx'));
  } catch {
    return null;
  }
  return `claude-memory: CLI is ${version}, installed plugin is ${plugin} — update the older one`;
}
