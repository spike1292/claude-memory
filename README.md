# claude-memory

An extension of [Claude Code](https://claude.com/claude-code)'s own memory, backed by a
plain-Markdown Obsidian vault.

Claude Code has auto memory, and it reads `~/.claude/projects/<project>/memory/MEMORY.md`. This
plugin fills that file well and adds every layer above it: per-project facts, session logs,
lessons distilled automatically from what actually happened, a codebase graph, and hybrid semantic
+ lexical retrieval so a question phrased differently from the note still finds it. It does not
replace Claude Code's memory and does not compete with it — it is the vault behind it.

For software engineers working in a codebase. Why it is shaped this way, and what it refuses to
be: **[docs/vision.md](docs/vision.md)**. How to use it day to day: **[docs/usage.md](docs/usage.md)**.
How it compares to other memory systems, and where it loses: **[docs/comparison.md](docs/comparison.md)**.

Everything is plain Markdown on your disk. The embedding model runs locally via ONNX — **notes are
never sent anywhere.**

## Install

```
/plugin marketplace add spike1292/claude-memory
/plugin install memory@claude-memory
/memory:install
/memory:doctor
```

`/memory:install` is not optional. Claude Code installs npm dependencies from the lockfile but
**skips lifecycle scripts**, and `onnxruntime-node` fetches its native binary in a postinstall — so
the package directory exists while the runtime is unusable. `/memory:install` closes that gap,
migrates any state from a previous install, and warms the model.

It also slims `node_modules` from 380 MB to 59 MB — the dependency tarballs carry every platform's
native runtime plus a browser WASM backend and an image pipeline that nothing here executes.

Without it, everything except semantic search still works.

### Other harnesses

The same hooks run in GitHub Copilot CLI, OpenAI Codex CLI, opencode v2 and Oh My Pi (omp). What each one supports, and what it
cannot do, is the table in [docs/usage.md](docs/usage.md#harnesses). The vault and
`~/.claude-memory/config.json` are shared, so one config serves every harness.

**Codex CLI** (verified on 0.171.0):

```sh
codex plugin marketplace add https://github.com/spike1292/claude-memory.git
codex plugin add memory@claude-memory
cd ~/.codex/plugins/cache/claude-memory/memory/local && npm ci   # embedding runtime
```

Then open `codex`, run `/hooks`, and trust the `memory` hooks. Codex runs a plugin hook only after
you trust it. Hooks are on by default (`[features] hooks = true`).

**opencode v2** (`@opencode/cli` 2.x; partly verified on 2.4.4, see the table): clone the repo, run
`npm ci` in it, and list its `opencode/` directory in `plugins` in `~/.config/opencode/opencode.jsonc`
or a project's `opencode.json`:

```json
{ "plugins": ["/path/to/claude-memory/opencode"] }
```

**Oh My Pi (omp)** (verified on 19.0.1 with `-e`; the marketplace path is from omp's docs, not run):

```sh
omp plugin marketplace add spike1292/claude-memory
omp plugin install memory@claude-memory
cd ~/.omp/plugins/cache/plugins/claude-memory___memory___<version> && npm ci   # embedding runtime
```

omp loads the extension from `package.json` `omp.extensions` on the next start. To load it from a
clone instead, add `/path/to/claude-memory/omp/index.js` to `extensions:` in
`~/.omp/agent/config.yml`, or pass `omp -e /path/to/claude-memory/omp/index.js`.

### Requirements

| | |
| --- | --- |
| **Node ≥ 22.5** | hard requirement — the engine uses the built-in `node:sqlite` |
| `jq` | every hook parses its stdin payload with it |
| `claude` on PATH | distillation and graph refresh shell out to it headlessly; optional |
| macOS / Linux | bash + node; no Windows support |

There is **no Python dependency.** The session distiller was ported to Node on 2026-08-16 — Node
was already a hard requirement, so Python only added a second runtime that could be the wrong
version. It usually was: macOS ships 3.9, which cannot parse the `str | None` annotations the
distiller used, so on a stock Mac `Insights/` silently stopped being written.

`/memory:doctor` checks all of these and tells you what each one being absent costs you.

### Optional integrations

**Not installed by this plugin, not required, and not on the plugin's retrieval path.**

| | What it adds | Without it |
| --- | --- | --- |
| `codebase-memory-mcp` server | the L4 `Graph/` layer and `/memory:graph-report` | no L4 digest; L1–L3 unaffected |

Setup, failure modes, and what its absence actually costs:
**[docs/optional-integrations.md](docs/optional-integrations.md)**.

## Configuration

Settings live in **`~/.claude-memory/config.json`**:

```json
{
  "vault": "/absolute/path/to/your/Obsidian/vault",
  "recall": true,
  "model": "bge-m3"
}
```

| Key | Default | What it does |
| --- | --- | --- |
| `vault` | `~/Documents/ClaudeVault` | vault root |
| `recall` | `false` | arm per-prompt recall |
| `crossProjectRecall` | `[]` | project keys whose recall searches **every** project's `Memory/` and `Insights/` notes, e.g. `["github.com-you-home-repo"]` for a home repo you reach other repos from. Hits are labelled with their project. Reads only — notes are still written under the session's own project. Recall then takes ~222 ms per prompt over 25 projects against ~73 ms for one (p50, warm server, 2026-12-02); other projects are unchanged. Env: `MEMORY_CROSS_PROJECT_RECALL` (comma-separated) |
| `model` | `bge-m3` | also `bge-small-en`, `e5-multi`. Changing it means a full re-index. |
| `logRetentionDays` | `30` | days of `logs/{recall,search,hooks,distill,actions}-<date>.jsonl` kept; the first log line of each day starts a background task that folds recall and search use into `<vault>/.usage/<host>.tsv` before deleting those logs. If the fold fails, the use logs stay for the next attempt. Clamped to 36500 (a century) — set it high to keep everything |
| `freshnessDays` | `90` | `/memory:health` warns on an `(as of YYYY-MM-DD)` stamp older than this. A number, or `{ "default": 90, "Memory/<project>": 30 }` — vault-relative folder prefixes, longest wins. Env: `MEMORY_FRESHNESS_DAYS`. [Why 90](docs/decisions/2026-10-12-freshness-window.md) |
| `machines` | none | host names of every machine you use, e.g. `["laptop", "server"]`. Each machine needs a distinct short name. Commit and sync its `<vault>/.usage/<host>.tsv` as part of your vault sync. |
| `distillMaxNew` | `3` | new Insight notes one session's distillation may write; merges into existing notes do not count, the least confident candidates are dropped. `0` = merge only. Env: `MEMORY_DISTILL_MAX_NEW`. [Why](docs/decisions/2026-12-11-distiller-write-budget.md) |
| `rerank` | `false` | experimental cross-encoder ranking for CLI queries. Env: `MEMORY_RERANK=1` or `0`. [Measurements](docs/decisions/2026-12-14-qwen3-and-reranker.md) |
| `gitAutoCommit` | `false` | when the vault is a git repo, commit the notes the distiller writes or merges at session end, and the files a `/memory:prune` merge touches, in one commit each, by path — never `git add -A`. See [Troubleshooting](#troubleshooting) for what counts as a no-op |

`/memory:install` writes this file. `/memory:doctor` prints which source each value came from, and
**hard-fails if you are pointed at an empty vault while a populated one exists** — the failure that
an "is the directory there?" check cannot see.

**Put configuration here, not in `~/.claude/settings.json`'s `env` block.** A config file is read
when the hook runs, so it does not depend on what a given process inherited or on when the value was
written — a `CLAUDE_VAULT` added to `settings.local.json` mid-session did not reach that session's
hooks, and the SessionStart hook duly built an empty vault at the default path. Both ponytail and
context-mode keep their settings in their own file for the same reason.

Environment overrides are still honoured where they do reach the process:
`CLAUDE_VAULT`, `MEMORY_RECALL_ENABLED=1`, `MEMORY_CROSS_PROJECT_RECALL`, `MEMORY_SEMANTIC_MODEL`, `MEMORY_LOG_RETENTION_DAYS`,
`MEMORY_GIT_AUTO_COMMIT=1`,
and `CLAUDE_MEMORY_HOME`
(which relocates the state directory itself, so it can only be an env var).

**Per-prompt recall ships inert on purpose.** Injecting retrieved notes into every prompt changes
how every session reads; that should be your decision, not a default.

## What it does

### Every session start

| Hook | What it does |
| --- | --- |
| `vault-memory-sync` | points this project's memory dir at its vault folder; emits the standing retrieval rules |
| `insights-surface` | surfaces recent `Mistakes/` titles, so past lessons are in context before similar work |
| `memory-link-lint` | names L1 notes reachable only from the MOC — an orphan in the note graph; warns when the vault stops syncing |
| `semantic-index-refresh` | refreshes the vector index in the background; a no-op costs a stat pass |
| `graph-staleness-check` | regenerates the codebase graph digest when commits have moved past it |

### While you work

`memory-recall` (UserPromptSubmit, opt-in) injects a bounded brief of relevant notes, and abstains
when nothing scores well enough — silence is the default, not a guess.

`validate-note` (PostToolUse) warns on vault writes that break the note conventions: unquoted
colons in frontmatter, a metric with no provenance, "superseded" written in prose where no
mechanical check can see it. It warns; it never blocks.

### Every session end

`distill-session` reads the transcript and extracts patterns, mistakes, and decisions into
`Insights/`, deduping against what is already there. `<private>…</private>` blocks are redacted
before extraction.

## Commands

| | |
| --- | --- |
| `/memory:save` | write a session summary to `Logs/<project>/` |
| `/memory:resume` | restore context from the latest log |
| `/memory:health` | audit for contradictions, stale claims, orphans (asks before deleting) |
| `/memory:prune` | archive old logs, dedup notes, refresh both indexes |
| `/memory:synthesize` | consolidate a cluster of notes into one `permanent/` note |
| `/memory:challenge` | make the vault argue *against* a decision you are about to make |
| `/memory:eval` | measure retrieval: recall@k and MRR against a case set |
| `/memory:graph-report` | regenerate the codebase graph digest |
| `/memory:protocol` | the note conventions, as an on-demand skill |
| `/memory:install` · `/memory:doctor` | set up and diagnose |

## Layout

```
<vault>/
├── Memory/<project>/     L1 — atomic facts, decisions; MEMORY.md is the MOC, auto-loaded
├── Logs/<project>/       L2 — timestamped session summaries
├── Insights/<project>/   L3 — auto-distilled Patterns / Mistakes / Decisions
├── Graph/<project>/      L4 — codebase graph digest
└── permanent/            cross-project notes that graduated out of a single project

$CLAUDE_MEMORY_HOME/      never in the plugin — every version gets its own cache dir
├── db/  models/  logs/  run/  eval/
```

## How project identity works

Vault folders are keyed on the **normalised git remote**, not the checkout path:

```
git@gitlab.example.com:Group/Repo.git       ─┐
https://gitlab.example.com/Group/Repo.git   ─┼─→  gitlab.example.com-group-repo
https://user:token@gitlab.example.com/...   ─┘     (credentials stripped)
```

So the same project maps to one memory folder on every machine and from every checkout — and
`cd`-ing into a subdirectory does not fork a second, invisible memory. Repos with no remote fall
back to the directory name; non-git directories fall back to the path-slug.

`~/.claude/projects/<cwd-slug>/` keeps its own name — Claude Code owns that path — and only its
`memory` symlink is repointed.

## Sharing

**This is the engine. Your vault is not in it and must never be.** Notes routinely contain
colleague names, account IDs, internal hostnames, and personal material. The same goes for eval
case sets, which are generated *from* the vault — that is why they live in
`$CLAUDE_MEMORY_HOME/eval/` and are gitignored here.

For team knowledge, do not share the vault — check the facts into the *project's own* repo under
`docs/`, where code review and CODEOWNERS apply. Personal vault, shared project docs.

## Troubleshooting

**"embedding runtime not installed" at session start.** Claude Code installed the packages but
skipped `onnxruntime-node`'s postinstall, so the native binary is missing. `/memory:install`.

**Weights re-downloaded after a plugin update.** They should be in `$CLAUDE_MEMORY_HOME/models`,
outside the version-pinned plugin cache. `/memory:doctor` warns if they end up inside the plugin.

**Vault on iCloud / Dropbox / Synology: never put symlinks *inside* it.** Sync clients replace
*directory* symlinks with empty directories and rename the original to a `*_Conflict` entry. File
symlinks survive. A symlink pointing *into* the vault from outside is fine — that is how the memory
directory is wired.

**Vault is a git repo, not a cloud-synced folder.** The symlink hazard above does not exist under
git — a git checkout has no directory-symlink-replacement behaviour to worry about. It also does
not sync itself: a commit only exists locally until something pushes it. Setting `gitAutoCommit`
(off by default) makes the distiller commit, at session end, exactly the notes it wrote or merged
that run, and `/memory:prune`'s merge step commit exactly the files it touched, each in one commit
by path, using the vault repo's own `git config user.name`/`user.email`. Neither runs `git add -A`,
stages `.trash/` or pushes, and both do nothing unless the vault is its own repo root. A failed
commit (no identity, a pre-commit hook, `index.lock`) never fails the session or the merge: the
distiller writes one line to `$CLAUDE_MEMORY_HOME/logs/distill.log`, the merge prints one to
stderr. `/memory:doctor` reports whether the resolved vault is git-backed or a plain directory, and
warns on notes left out of its history: an untracked `.md` older than a day, or a deleted tracked one.

**Pushing a git-backed vault.** The plugin never pushes. To push on every commit — the distiller's and your own — add a `post-commit` hook to the vault repo:

```sh
cp "$(cat ~/.claude-memory/plugin-root)/scripts/vault-post-commit.sh" <vault>/.git/hooks/post-commit
```

The hook is a copy of the plugin's `scripts/vault-post-commit.sh`; copy it again after an update. It uses your own git and SSH setup and
runs in the background. A failed pull or push (offline, a locked SSH agent) is retried by the next
commit, and its stderr is appended with a timestamp to `$CLAUDE_MEMORY_HOME/logs/vault-sync.log`
(default `~/.claude-memory/logs/`). A pull that dies halfway can leave `.git/rebase-merge/` holding
only an `autostash` file, which makes every later pull and `rebase --abort` fail; while any
`rebase-merge` or `rebase-apply` folder exists the hook logs "rebase state found, not syncing; run
/memory:doctor" and exits. The pre-pull check never deletes a folder. After a failed pull, the hook saves and clears an autostash-only folder it just made; `/memory:doctor` prints manual steps for any other leftover folder. It takes `flock -n .git/vault-sync.lock` (the lock the 5-minute sync timers use) and skips with one log line when it is held, so its `rebase --abort` never kills a timer's rebase; with no `flock` on PATH it runs unlocked. It does not push while `git ls-files -u` lists unmerged paths. `/memory:doctor` FAILs on a rebase folder. It
pulls the current branch with rebase first (`origin HEAD` would pull the remote's default branch)
because a second machine that pushes first makes every later plain push a non-fast-forward
rejection, silently, forever. `.git/hooks` is not versioned, so each clone needs
it again. **A rebase conflict is aborted, not resolved**: the vault stays diverged, nothing pushes,
and a human must run `git pull --rebase` in the vault.

Both machines append to the same notes, so a plain pull conflicts on almost every shared note. Commit
a `.gitattributes` at the vault root so git keeps both sides' lines instead:

```gitattributes
*.md merge=union
*.jsonl merge=union
```

The risk: when both machines change the same frontmatter key, the note keeps it twice.
`/memory:doctor` names this project's notes with a duplicate key.

When the vault is diverged, or 20 or more commits ahead or behind, each session start shows
`vault sync failing: N ahead, M behind upstream`, counted on the local tracking ref (no fetch).
`/memory:doctor` warns at the same bound and FAILs above it.

**Never point a hook at a throwaway vault on a live machine.** `vault-memory-sync.sh` repoints the
real `~/.claude/projects/*/memory` symlink to whatever `CLAUDE_VAULT` says. It copies rather than
moves (it used to move, which cost 24 notes once), but you will still have to repoint it back.
Isolate `HOME`, not just `CLAUDE_VAULT`, when testing.

**Duplicate notes keep reappearing after you merge them.** The distiller reconciles on write
(token-Jaccard ≥ 0.45, same folder) and updates the existing note instead of adding a near-duplicate.
If it recurs, the two titles score below the threshold; `hooks/distill-session.mjs` has the knob and
a self-test with real cases.

## Known gaps

- **`MEMORY.md` is measured, not trimmed.** Claude Code loads its first 200 lines or 25 KB and drops
  the rest, reporting nothing. The SessionStart lint and `/memory:doctor` report the size against
  that cap from 80% up ([the decision](docs/decisions/2026-08-22-auto-memory.md)); deciding what
  leaves the MOC is still a human act.
- **Notes have no expiry**, so phase-specific facts linger after the phase ends. `/memory:health`
  warns on an `as of` stamp past its window (FRESH-2), but an unstamped claim still never ages.
- **The real-vault eval sets are small and self-authored** (28 EN, 15 NL), so one case is 3.6
  points and the numbers measure one vault, not memory systems in general. Read MRR and direction,
  not single moves.
- **The generated benchmark's English set is at its ceiling** — bge-m3 scores 100%, so it is a
  tripwire for breakage, not an instrument for improvement. One hardening attempt failed, and the
  stronger version was rejected because the acceptance test could not detect the ambiguity it would
  introduce.
- **Secret redaction is opt-in** (`<private>…</private>`), not automatic.
- **Promotion to `permanent/` is still mostly unrun.** `--clusters` reports dozens of topics with no
  consolidated note. The tooling finds them; writing them is judgement and takes time.
- **No Windows support.** bash and POSIX paths throughout.

## Retrieval

`scripts/memory-semantic.mjs --query "..."` runs a vector arm and a keyword arm and rank-fuses
them, which is why it answers both "how long was the site down" and `WAF`.
Add `--all-projects` to search every project's notes at once, as `crossProjectRecall` does.

### From any MCP agent

Two read-only MCP servers ship. Both ask the same `--serve` process, so they rank alike. Pick by
where the agent runs:

| | `memory-mcp` | `vault-mcp` |
| --- | --- | --- |
| For | an agent on this machine (Claude Code, Copilot, Codex) | a claude.ai custom connector, from another host |
| Transport | stdio | HTTP, bearer token of at least 32 bytes |
| Tools | `memory_search` | `list_projects`, `search`, `get_note` |
| Project | defaults to the agent's directory | always named |
| Reply | text, one line per hit | JSON |
| Start | the plugin, or `claude-memory mcp` | `node scripts/vault-mcp.mjs --port <n> --token-file <path>` |

When `--serve` is not ready, both answer from the keyword arm and give the reason.
[Why two servers](docs/decisions/2026-12-03-memory-mcp.md).

#### `memory-mcp`

`scripts/memory-mcp.mjs` is a read-only stdio MCP server with one tool,
`memory_search(query, k?, slug?)`. It returns the same hybrid ranking, one line per hit:
`score [layer] note — snippet`. `slug` defaults to the project of the directory the agent starts
the server in. The server never loads the model itself: it asks the shared `--serve` process and
starts it on the first call. Until that process is ready, a call answers from the keyword arm and
says so.

- **Claude Code:** automatic. The plugin registers it as `memory`; the tool shows up as
  `mcp__plugin_memory_memory__memory_search`.
- **Other agents:** install the CLI (next section) and register `claude-memory mcp`. Do not use
  the path in `~/.claude-memory/plugin-root`: it changes on every plugin update.

```bash
copilot mcp add memory -- claude-memory mcp   # GitHub Copilot CLI
codex mcp add memory -- claude-memory mcp     # Codex
```

### From the command line: `claude-memory`

```bash
npm i -g @spike1292/claude-memory
claude-memory setup --vault ~/notes   # config, state dirs, model download + check, index
claude-memory --help                  # every command; claude-memory <command> --help for its flags
claude-memory search "why is batch size one" -k 5
```

It uses the same state as the plugin — `$CLAUDE_MEMORY_HOME` (default `~/.claude-memory`), its
`config.json`, the indexes and the model — so it searches the index the plugin built. It warns on
stderr, once, when its version differs from the installed plugin's.

When `claude-memory` is on PATH, the SessionStart context and the `/memory:*` commands tell the agent
to run it instead of the version-pinned `node …/memory-semantic.mjs` path; without it they keep the path.

`search` prints one hit per line, `score<TAB>layer<TAB>note path<TAB>snippet`, with no banner, so
it is cheap in tokens and works with `cut`, `grep` and `awk`. `--json` gives one JSON object per
query instead. TSV paths escape backslashes, tabs, carriage returns and line feeds as
`\\`, `\t`, `\r` and `\n`. The slug comes from the current directory's git remote; `--slug` overrides it.

| command | runs |
| --- | --- |
| `setup [--vault <path>] [--model <name>] [--force]` | the mechanical steps of `/memory:install`; idempotent, one line per step. Writes config after setup succeeds. An existing key is kept unless `--force` |
| `prune [--slug <key>] [--dry-run]` | archive logs older than 90 days, refresh the index, print candidate duplicates as `dupe\|cross-dupe<TAB>score<TAB>layer<TAB>note<TAB>layer<TAB>note`. Dry run previews log moves and scans an existing index read-only. Merge and mark decisions stay in `/memory:prune` |
| `search <query...>` | hybrid search (`memory-semantic.mjs --query`) |
| `index [dir] [--rebuild]` | build or refresh this project's index |
| `semantic <flags>` | `memory-semantic.mjs` as is: `--coverage`, `--dupes`, `--clusters`, … |
| `doctor` | Run the same checks as `/memory:doctor` against the CLI install. `--hooks` and `--actions` read shared plugin logs. |
| `curate [--dry-run] [--json]` | move cold Mistake and Pattern notes older than the cold window and used by no machine within it, to `Archive/<vault path>` in one git commit and drop them from the index. Never touches `Memory/`, `permanent/`, Decisions or a note with `manual: true` or `reconcile: manual`. Refuses (exit 1, also with `--dry-run`) unless each configured or recorded host has a tracked use file at least as old as the cold window in a complete Git checkout. See [Cold note](CONTEXT.md#cold-note). Prints `path<TAB>age in days<TAB>last used\|never` per note and the counts; `--dry-run` changes nothing. Bring a note back with `git mv`; its cold window starts again |
| `eval`, `mark`, `merge`, `adopt`, `audit` | the scripts behind the matching `/memory:` commands |
| `mcp` | the stdio MCP server above |

Before running `curate`, sync the vault and the latest use files from each machine. The age
check uses local Git history. Remote activity since the last fold and sync is unavailable to
the curator.

**Any agent without MCP** (OMP, a cron job, a shell script, another user's harness) needs one line
in its instructions: *"To recall project knowledge, run `claude-memory search "<terms>"` and read
the files in the third column."* Write the query in the words the answer would use; the keyword
arm does not know synonyms.

The package's `postinstall` prunes unused binaries from its global install. If npm enforces an
install-script allowlist, use the package names listed in its diagnostic to allow the scripts.

Measured on a real 3,400-chunk vault with `bge-m3`, against author-written paraphrases that share
no distinctive term with the target note:

| case set | n | recall@1 | @5 | @10 | MRR |
| --- | --- | --- | --- | --- | --- |
| English paraphrases | 28 | 0.393 | **0.821** | 0.893 | 0.546 |
| Dutch paraphrases | 15 | 0.467 | **0.867** | 0.933 | 0.628 |
| same English set, keyword-only | 28 | 0.071 | 0.250 | 0.464 | 0.158 |

Those case sets contain vault content, so they are machine-local and not in this repo. To
reproduce the numbers on your own machine, or to check a change did not regress retrieval, generate
a deterministic synthetic vault:

```bash
node scripts/memory-synth-vault.mjs --out /tmp/bench --notes 300 --seed 7
node scripts/memory-semantic.mjs --vault /tmp/bench --slug bench --index --rebuild
node scripts/memory-eval.mjs --vault /tmp/bench --slug bench --run --cases /tmp/bench/cases-paraphrase.jsonl
```

**Any recall figure quoted anywhere must name the case set it came from.** Questions rewritten per
run measure the questions, not the retrieval.

## Development

```bash
node --test                     # every *.test.mjs beside the module it tests
node --test hooks/lib/paths.test.mjs   # one file
scripts/doctor.sh
```

**Node only — Bun does not work here.** Bun has no `node:sqlite`, which the search engine and the
recall hook are built on; the native deps load fine. Full evaluation with numbers:
[docs/decisions/2026-08-17-bun.md](docs/decisions/2026-08-17-bun.md).

Nothing resolves an absolute install path: bash uses `BASH_SOURCE` and node uses
`import.meta.url`. So a dev checkout, a symlink, and the version-pinned plugin cache all work
the same way. `${CLAUDE_PLUGIN_ROOT}` is guaranteed only in `hooks/hooks.json`. Command bodies
trust it only when it holds `scripts/memory-semantic.mjs` — inside `ctx_execute` it is
context-mode's root — and otherwise read the `$CLAUDE_MEMORY_HOME/plugin-root` breadcrumb the
SessionStart hook writes.

### Contributing

`main` is protected — branch, push, open a PR. CI runs the self-tests on Node 22 and 24 against a
generated synthetic vault (never a real one) and must be green to merge. Put a note under
`## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md) in the same PR; that section becomes the
release notes verbatim.

Branch protection, the two review workflows, why a PR that edits a workflow file never gets
reviewed, and the release process: **[docs/ci-and-releases.md](docs/ci-and-releases.md)**.

Design notes and decision records live in **[docs/](docs/)**.

## License

MIT
