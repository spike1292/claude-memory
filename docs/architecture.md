# Architecture

The shape of the system, the flows that matter, the invariants and who enforces them, and the
hacks that are load-bearing.

**Two halves.** [Part 1](#part-1--the-architecture) is the design: what talks to what, and why.
[Part 2](#part-2--how-things-really-work) is the reality: where the design is not what the code
does, which seams are missing, and which shortcuts are holding weight. Part 2 exists because the
gap is not documented anywhere else, and every entry in it has already cost something or is
positioned to.

The fixes for what Part 2 records were tracked in a refactor backlog from 2026-08-18 until
2026-08-19, when its last item landed and the file was deleted — #20, #24, #27, #28, #29, #30 and
#31 are what it produced, the changelog is the record, and the lessons the runs paid for were
rewritten as [a decision record](decisions/2026-08-19-orchestrated-change.md). **What is still open
is stated here**, in the `CLOSED`/open markers of Part 2, and nowhere else. One item was declined
rather than done and is kept below so it is not rediscovered as a good idea.

Keeping this current: see [Maintaining this document](#maintaining-this-document).

---

# Part 1 — the architecture

## What this is

A Claude Code plugin (`memory@claude-memory`). No build step, no application: the deliverables are
the files, loaded by Claude Code from a version-pinned cache dir. bash + Node >= 22.5, one runtime
dependency (`@huggingface/transformers`), `node:sqlite` for storage, `node:test` for tests.

The engine is this repo. The notes are a private Obsidian vault that must never be in it.

## The three homes

Every design constraint in the system traces back to this split. Nothing else about the layout
makes sense without it.

```
  ┌───────────────────────────────────────────────────────────────────────┐
  │ PLUGIN CACHE   ~/.claude/plugins/cache/claude-memory/memory/<version>/ │
  │                                                                       │
  │  hooks/  scripts/  commands/  skills/  stubs/                         │
  │  node_modules/ ──────────────────────────────┐                        │
  │                                              │ symlink (0.3.1+)       │
  │  VERSION-PINNED. Claude Code keeps every     │                        │
  │  version it ever installed. Nothing mutable  │                        │
  │  may live here — it would be duplicated per  │                        │
  │  version and orphaned on update.             │                        │
  └──────────────────────────────────────────────┼────────────────────────┘
                                                 │
  ┌──────────────────────────────────────────────▼────────────────────────┐
  │ MACHINE STATE   $CLAUDE_MEMORY_HOME   (default ~/.claude-memory/)      │
  │                                                                       │
  │  config.json      settings, read WHEN THE HOOK RUNS                   │
  │  db/              semantic-<slug>-<model>.db  + .index-<model>.lock   │
  │  models/          ONNX weights (~722 MB) — redirected here, see H2    │
  │  logs/            free-form logs (1 MB cap), dated JSONL (age cap)    │
  │  run/             search-<model>.sock                                 │
  │  eval/            case sets (gitignored: contain vault content)       │
  │  node_modules/    the one shared runtime copy                         │
  │  plugin-root      breadcrumb, rewritten every SessionStart            │
  │                                                                       │
  │  SURVIVES UPDATES. All mutable state, deliberately outside the plugin.│
  └───────────────────────────────────────────────────────────────────────┘

  ┌───────────────────────────────────────────────────────────────────────┐
  │ VAULT   <cloud-synced Obsidian dir>                                   │
  │                                                                       │
  │  Memory/<project-key>/      L1 facts + MEMORY.md (the index)          │
  │  Logs/<project-key>/        L2 session logs      (+ Archive/)         │
  │  Insights/<project-key>/    L3 lessons: Patterns/ Mistakes/ Decisions/│
  │  Graph/<project-key>/       L4 GRAPH_REPORT.md (codebase-memory-mcp)  │
  │  permanent/                 cross-project, graduated notes            │
  │                                                                       │
  │  PRIVATE. Never in git. Cloud sync churns mtime — see R1 in Part 2.   │
  └───────────────────────────────────────────────────────────────────────┘

  Symlink INTO the vault:  ~/.claude/projects/<cwd-slug>/memory -> <vault>/Memory/<project-key>/
  Symlink INSIDE the vault: never. Synology replaces directory symlinks with empty dirs and
  renames the original to <name>_<DEVICE>_<date>_Conflict. File symlinks survive. (2026-08-08)
```

**Project identity is the normalised git remote** (`project_key`), not the checkout path — one repo
maps to one vault folder from any machine or subdirectory. `legacy_key` (the cwd slug, keeps `_`)
is the pre-migration and non-git vault folder name. `claude_projects_key` is what Claude Code names
`~/.claude/projects/<slug>/` after: `_` becomes `-` too (#199). All three live in
[`hooks/lib/paths.mjs`](../hooks/lib/paths.mjs).

## Module map

```
                        ┌──────────────────────────┐
                        │   hooks/lib/paths.mjs    │  THE KERNEL, AND THE RESOLVER
                        │  vault() vaultSource()   │  every Node module imports it
                        │  memoryHome() stateDir() │  config() is memoised — see H8
                        │  config() recallEnabled()│
                        │  projectKey() (+ cache)  │  normaliseRemote() ported from
                        │  normaliseRemote()       │  five sed -e on 2026-08-18
                        │  useModelCache()         │  mutates a 3rd-party global — H2
                        └────────────┬─────────────┘
                                     │ asked by (one node fork per script)
                                     ▲
                        ┌────────────┴─────────────┐
                        │  hooks/lib/vault-env.sh  │  85 lines, RESOLVES NOTHING
                        │  eval "$(node env.mjs)"  │  eager load — see H13
                        │  degraded path if no node│  2 callers: vault-memory-sync,
                        └──────────────────────────┘  doctor.sh

                                     │
        ┌──────────────┬─────────────┼──────────────┬──────────────────┐
        ▼              ▼             ▼              ▼                  ▼
  ┌───────────┐  ┌───────────┐ ┌───────────┐ ┌────────────┐  ┌─────────────────┐
  │ insights- │  │ memory-   │ │ validate- │ │  distill-  │  │ scripts/lib/    │
  │ surface   │  │ link-lint │ │ note      │ │  session   │  │ memory-semantic │
  │           │  │           │ │     │     │ │            │  │ (pure fns only) │
  └───────────┘  └───────────┘ └─────┼─────┘ └─────┬──────┘  └────────┬────────┘
        │              │             │             │                  │
        └──────────────┴──── all gates share ──────┘ imports          │ imported by
                    ┌──────────────────────┐         ▼                ▼
                    │ hooks/lib/hook-io.mjs│  ┌────────────────────┐ ┌────────────────────────┐
                    │ stdin · debounce ·   │  │ scripts/lib/       │ │ scripts/               │
                    │ detach() ·findClaude()│ │ memory-audit-checks│ │ memory-semantic.mjs    │
                    │ appendJsonl()·logHook│  └────────────────────┘ │ 920 lines — see G1     │
                    └──────────────────────┘                         │ CLI · model lifecycle ·│
                                                                     │ SCHEMA OWNER · indexer·│
                                                                     │ 4 reports·loadIndex·   │
                                                                     │ DAEMON                 │
                                                                     └────────────────────────┘
```

**The arrow reversed on 2026-08-18.** `vault-env.sh` was the source of truth and `paths.mjs`
mirrored it, forking bash for `project_key`. Now `paths.mjs` owns every rule and the shell asks —
[decision record](decisions/2026-08-18-single-resolver.md).

**opencode v2 has no command hooks, so `opencode/index.js` is a plugin that plays the harness.**
It re-exports `hooks/lib/opencode.mjs`, which reads `hooks/hooks.json` at call time and runs the
same commands with a Claude-shaped payload (`harness: opencode`), so the manifest stays the one
list of what runs on which event. Its transcript is not on disk in a readable form (SQLite), so the
plugin writes one per session to `$CLAUDE_MEMORY_HOME/run/opencode/` before each distill event, in
the Claude shape (`{message}` lines), so the distiller reads it with the Claude reader.

**omp runs no `hooks.json` either, so `omp/index.js` is an omp extension that plays the harness.**
It re-exports `hooks/lib/omp.mjs`, which uses the opencode adapter's `fire()` with
`harness: omp`. omp's session file is JSONL on disk, so the distiller reads it directly
(`ompMessage()`).

**`doctor.sh` forks node once for its checks.** `scripts/doctor-perf.mjs --checks` runs
`scripts/lib/doctor-checks.mjs` and prints `section\tstatus\tmsg\tfix` rows: MEMORY.md cap and
cost, duplicate frontmatter keys, index chunk count, search socket, graphgen lock. `node_rows`
prints a section's rows in one loop. A check that throws gives a fail row naming it; a dead fork
gives one "node checks did not run" row. Node version, `jq`, `du`, `node_modules` and the vault git
check stay in bash.

`hooks/` and `scripts/` are **invocation channels, not layers** — see [B1](#b1--hooks-and-scripts-are-not-layers).

## Key flows

### Flow 1 — session start

```
Claude Code fires SessionStart
   │
   ├─▶ hooks/vault-memory-sync.sh          15s   resolve vault, migrate legacy_key ->
   │      (bash; DO NOT PORT — see H4)           project_key folders, repoint
   │                                             ~/.claude/projects/<slug>/memory
   │                                             (a cwd-slug fallback key keeps the
   │                                             Memory/<key> the link names; #140),
   │                                             rewrite $STATE/plugin-root
   │      | hooks/session-context.mjs            stdout -> additionalContext JSON
   │                                             (Copilot CLI drops plain stdout; #217;
   │                                             argv[2] is the payload, since Codex CLI
   │                                             rejects the top-level field Copilot needs)
   │
   ├─▶ hooks/insights-surface.mjs          10s   print <=15 newest L3 Mistakes
   │      -> lib/insights-surface.mjs            (Insights/<slug>/Mistakes/)
   │      -> lib/memory-recall.mjs               defuse() on each title
   │
   ├─▶ hooks/memory-link-lint.mjs          10s   report MOC-only notes + drift, vault push state
   │      -> lib/memory-link-lint.mjs            names only, never auto-fixes
   │      -> lib/dupe-report.mjs                 duplicate pairs, once per project per day
   │      -> lib/vault-push-check.mjs            diverged or 20+ ahead/behind, last fetch
   │
   ├─▶ hooks/semantic-index-refresh.mjs    10s   plan() decides, then detaches
   │      -> lib/semantic-index-refresh.mjs      `node memory-semantic.mjs --index`
   │      (detached; see R1)                     NO lock of its own — the indexer
   │                                             takes a per-model one, then calls
   │                                             scripts/lib/index-refresh.mjs
   │
   └─▶ hooks/graph-staleness-check.mjs     10s   plan() -> silent | nudge | regen
          -> lib/graph-staleness-check.mjs       staleness by RECORDED COMMIT, not
          (detached; needs codebase-memory-mcp)  mtime; 24h debounce per repo AND one
                                                 machine-wide run/graphgen.lock
```

Every Node hook is guarded `command -v node >/dev/null 2>&1 && node ... || exit 0`. Every hook is
best-effort: a missing dependency is a no-op, never a block.

Two design choices behind the `semantic-index-refresh` hook, neither obvious from the diagram
above:

**Why a hook and not a convention.** The index used to refresh only when someone ran
`/memory:prune`. Every convention in this system has eventually failed that way — MOC-only notes
recurred through four audits, path drift through two — and a stale vector index is worse than
none: it answers with notes that were merged away hours ago.

**Why SessionStart and not SessionEnd.** The SessionEnd distiller writes new Insight notes
*during* shutdown, so a SessionEnd refresh would race it. Refreshing at the start of the next
session picks up everything the previous one wrote, whatever order it landed in.

**`refreshIndex()` owns the work; the entry owns the lock and the words.**
`scripts/lib/index-refresh.mjs` does the model-change clear, the two-level skip (same mtime: no read;
moved mtime: hash, embed only on new bytes), the NULL-hash backfill and the per-file `replaceFile`.
It prints nothing: the entry prints from `onPlan` and `progress`. The `mkdir` lock stays in
`scripts/memory-semantic.mjs`, because older installed versions share the db and know only that lock.

### Flow 2 — a prompt (recall)

Why the two gates sit where they do: [retrieval.md](retrieval.md#gating-and-abstention).

```
UserPromptSubmit  ──▶  hooks/memory-recall.mjs
userPromptTransformed     (Copilot CLI only: it drops UserPromptSubmit output, so recall
                          skips that event there and prepends the brief to the
                          transformed prompt instead; Claude Code ignores the event, #217.
                          Codex CLI ignores it too and reads UserPromptSubmit stdout)
                          │
                          ├─ recallEnabled()? ────────── no ──▶ exit 0   (SHIPS INERT)
                          ├─ prompt.length >= 25? ────── no ──▶ exit 0
                          │
                          ├─ slug = projectKey(cwd);  model = activeModel()
                          │
                          ├─ search({q, k: 4, slug, all}, {timeoutMs: 700, cards})
                          │     scripts/lib/search-daemon.mjs — the one client
                          │  ┌──────────────────────────────────────────────────┐
                          │  │ write {q, k, slug, v}\n   ── 700 ms timeout ──▶  │
                          │  │ read  {v, slug, results:[{note,project,layer,    │
                          │  │        heading,text,score}]}                     │
                          │  └──────────────────────────────────────────────────┘
                          │        reply v < ours, or no v ─▶ QUIT it, spawn ours
                          │
                          ├─ arm semantic ──▶ filter score >= MIN_COS 0.55
                          │                   take <=4, <=900 chars
                          │                   emit "- [[note]] (layer): ..."
                          │
                          └─ arm keyword  ──▶ (no socket / timeout / outdated daemon:
                                               --serve spawned DETACHED from tmpdir)
                                     └▶ rankCards() — BM25 over
                                        the index store's cards()   (binds CARD)
                                        gate MIN_SCORE 6.0   (lexical.mjs's bm25(),
                                                              shared since 2026-08-19 — H6)

  Every decision is logged, abstentions included, to logs/recall-<date>.jsonl. A prompt
  must NEVER wait on this. The entry owns stdin, the CLOCK and stdout, and reads the
  index through scripts/lib/index-store.mjs; every gate, score and log record above is hooks/lib/memory-recall.mjs, which
  takes rows as values. The record carries the candidate list and elapsed ms as well as
  the top hit, and `/memory:doctor --stats` (scripts/lib/recall-stats.mjs) aggregates
  those files read-only. The appender itself is hook-io.mjs's — the same one every
  hook writes its own hooks-<date>.jsonl line through, since 2026-08-20.
```

### Flow 3 — the search daemon

Why two arms, RRF, and three memory bounds: [retrieval.md](retrieval.md).

```
  ONE server per MACHINE, keyed by MODEL. The slug is a REQUEST FIELD.
  (Before 0.3.0 the slug was fixed at spawn — that meant one ~1.3 GB model per repo.)

  scripts/lib/search-daemon.mjs owns both ends; memory-semantic.mjs --serve is a thin entry
  that passes serve() the embedder, indexFor() and allIndex().

  spawn (cwd = os.tmpdir()) ──▶ serve(): liveness(run/search-<model>.sock)
              ├─ live?         ──▶ exit ~55 ms  (never steal the socket)
              ├─ ECONNREFUSED? ──▶ unlink, continue      (any other error: leave the file,
              │                                           lose the bind, exit)
              └─ warm the model, listen, QUIT every other search-*.sock

  handle(msg) — pure, given the embedder and the index reader:
              │  v > ours?  ─▶ {v, error}: that client takes over
              │  quit       ─▶ {v, quitting}, then unlink and exit
              │  dupe       ─▶ bestDupe over CARD vectors: {v, mode:'dupe', slug, best, vec}
              │  query      ─▶ indexFor(slug) ─▶ mtimeCache keyed on the .db mtime
              │                                  (stat fails -> NaN -> always reload)
              │                embed(QUERY_PREFIX + q)  [clamped to MAX_CHARS]
              │                searchIn(index, q, qvec, k)
              │                   ├─ vector arm: linear cosine scan (no ANN)
              │                   ├─ lexical arm: BM25 k1=1.2 b=0.75
              │                   └─ fuseRRF(k=60, w=2)
              │                toHits() ─▶ {v, slug, results}   (also --query --json)
              │
              ├─ modelIdleMs  5 min ─▶ pipeline.dispose() -> InferenceSession.release()
              │                        ~450 MB MALLOC_LARGE -> ~2.4 MB. Socket, indexes
              │                        and BM25 tokens survive. Declines while busy.
              └─ serveIdleMs 30 min ─▶ unlink socket, exit

  NEWEST WINS: a client that reads a reply with a lower v, or none, sends QUIT, spawns its own
  daemon and answers that request from its keyword fallback. v is bumped only when the wire
  format changes, so it never goes down.

  THREE memory bounds, none interchangeable:
    1. enableCpuMemArena:false  — the only one that survives a bad input (BFCArena never
                                  returns what it grew to)
    2. embed() clamps MAX_CHARS — attention is heads x seq^2 per layer (~4.3 GB for ONE of
                                  bge-m3's 24 layers at its 8192-token max)
    3. the two idle timers      — two costs, so two timers
```

`--serve` exists because the model and index cost ~1.5s warm / ~3.1s cold to load, and the
per-prompt recall hook was stuck on its own weak keyword search without it — MRR 0.158 against this
path's 0.547 on the same case set. Holding both in a resident process turns that load into a socket
round-trip. The process idle-exits (`serveIdleMs`) so it cannot become a daemon nobody remembers
starting; the hook respawns it on demand.

**Four callers, one client module.** Each passes its own timeout: recall `search()` 700 ms, the two
MCP servers `searchProject()` 1.5 s, `/memory:doctor`'s `probe()` 3 s and never a spawn, and the
distiller's `dupe()` 10 s per request inside a 60 s wall-clock wait for a cold daemon. Tests run the
real `serve()` and `createHandler()` over a fake embedder (`scripts/lib/search-daemon-fixture.mjs`);
none writes reply JSON by hand.

**`scripts/vault-mcp.mjs` is the daemon's second client.** A read-only HTTP + MCP server for a
claude.ai custom connector: it asks the same socket, spawns `--serve` on a miss and answers that
request from BM25 over the slug's CARD rows, like the recall hook. It never writes to the vault
or an index. The slug guard it shares with `loadIndex()` is `isIndexedSlug()` in
`scripts/lib/memory-semantic.mjs`. Rules and reasons:
[decision record](decisions/2026-10-13-vault-mcp.md).

**`scripts/memory-mcp.mjs` is the third client.** The same ask-spawn-fallback over stdio, one
tool, for local agents. The plugin registers it in `.claude-plugin/plugin.json`.
[Decision record](decisions/2026-12-03-memory-mcp.md).

**Both MCP servers call `searchProject()`** in `scripts/lib/project-search.mjs`. It opens the
slug's cards, trims keyword hits with `shownHits()`, and turns a refusal or a failed spawn into a
`reason` beside keyword hits, never an error. Each server keeps its own input checks, reply shape
and action log. It is a module apart from `search-daemon.mjs` because the recall hook imports that
one and must not load `node:sqlite`.

### Flow 4 — session end (distillation)

```
SessionEnd AND Stop  ──▶ hooks/distill-session.mjs   ONE FILE, TWO MODES
                            │
                            ├─ no argv ─▶ GATE: gatePlan(payload)   hooks/lib/distill-gate.mjs
                            │    (the worker's modules load only on the argv branch)
                            │    isChildRun()                    -> skip
                            │    stop_hook_active                -> skip
                            │    < 15 messages                   -> skip
                            │    not SessionEnd and < 400        -> skip
                            │    not SessionEnd and within 2h    -> skip
                            │    SessionEnd and < 15 lines past
                            │      the last run's line count     -> skip (#139)
                            │    else: recordRun() (time + lines markers)
                            │          + detach() the worker below
                            │
                            └─ argv ────▶ WORKER: distill(transcript, cwd, { llm, index })
                                   │
                                   ├─ projectKey(cwd), fall back to legacy_key if the
                                   │  vault has not been migrated yet
                                   ├─ transcriptToText(); < 200 chars -> stop
                                   │     (hooks/lib/transcripts.mjs: one reader per harness,
                                   │     MEMORY_HARNESS picks it, else the first JSON line)
                                   ├─ runExtractor(): llm.complete — cliLlm() runs
                                   │     claude -p --model haiku, 150 s timeout, 16 MB buffer,
                                   │     env CLAUDE_DISTILL_CHILD=1  ◀── the ONLY thing
                                   │     stopping the child's own Stop hook recursing
                                   │     (--dry-run passes cannedLlm() + silentIndex())
                                   ├─ writeNotes(): per note, index.dupe — daemonIndex()
                                   │     (cosine over cards >= dupeMin), then this run's
                                   │     notes; slug Jaccard only if the daemon is silent.
                                   │     A hit merges instead of writing a new file.
                                   │     A FALSE MERGE DELETES A LESSON.
                                   │     Then at most distillMaxNew (3) new files,
                                   │     most confident first (#268).
                                   ├─ runJudge(): ONE more haiku call over the run's merge
                                   │     pairs; a proved reversal marks the old claim
                                   │     (superseded <date> by [[note#Update <date>]]) and
                                   │     appends the new one to the same note (#156, #221)
                                   └─ index.refresh(): memory-semantic.mjs --index
                                        (600 s) — the dupe check reads that one

  Note the timeout arithmetic: a 15 s hook wrapping work budgeted to 600 s. Correct only
  because detach() in hook-io.mjs is spawn(detached) + unref() + stdio to a log fd — a
  child holding a pipe would keep the gate's event loop alive.
```

### Flow 5 — install

```
Claude Code installs a plugin with `npm ci`, WHICH SKIPS LIFECYCLE SCRIPTS.
That is why /memory:install exists at all.

  npm ci
    └─ postinstall -> scripts/slim-install.mjs        380 MB ──▶ 59 MB
         ├─ delete onnxruntime-node binaries for every platform but this one   176 MB
         │    (+ CUDA/TensorRT providers on linux)
         ├─ replace sharp + @img with stubs/sharp                               17 MB
         └─ replace onnxruntime-web  with stubs/onnxruntime-web                130 MB
              STUB, NEVER DELETE: both are STATIC imports in transformers.node.mjs,
              so removal fails resolution before any code runs. The stubs THROW, so a
              wrong-backend regression is loud instead of a silent WASM fallback.

  /memory:install step 6 -> scripts/share-modules.mjs
         move node_modules to $CLAUDE_MEMORY_HOME, symlink every version dir at it.
         Claude Code does NOT replace the cache on update: 6 versions x 381 MB = 2.2 GB
         measured 2026-08-18. Refuses to run outside a plugins/cache/ path (it deletes
         directories); a git checkout keeps its own. An EMPTY shared dir is
         replaced, a non-empty one without onnxruntime-node is refused: npm ci through
         the old symlink empties it, and an empty one once swallowed the fresh install (#107).
```

### Flow 6 — release

```
  conventional commits ──▶ scripts/release.sh ──▶ writes SIX fields in FOUR files
                                                    package.json                .version
                                                    package-lock.json           .version
                                                    package-lock.json           .packages[""].version
                                                    .claude-plugin/plugin.json  .version
                                                    marketplace.json            .metadata.version
                                                    marketplace.json            .plugins[0].version
  bump rules (release.sh, 13 selftest cases):
     breaking (!: or BREAKING CHANGE) -> minor while major is 0, else major
     any feat:                        -> minor
     fix:/chore:/perf: only           -> patch      (perf is NOT a feature)

  Merging the release PR publishes. There is no manual tagging step.
  The `## [Unreleased]` section becomes the release notes VERBATIM.
```

### Flow 7 — curation (`claude-memory curate`)

```
  recall-<date>.jsonl (injected notes) ─┐  first log line of a day (hook-io.mjs's
  search-<date>.jsonl (CLI, MCP hits)  ─┴▶ day claim) starts a worker that folds
                                          usage before deleting its source logs:
                                           hooks/lib/usage.mjs foldUsage()
                                             ──▶ <vault>/.usage/<host>.tsv  (own file only,
                                                 dates only move forward, synced by git)

  scripts/lib/memory-curate.mjs
     candidates: clean tracked Insights/*/{Mistakes,Patterns}/*.md, excluding pinned notes
     age:        last `git log --no-renames --diff-filter=A` at that path (a note brought
                 back from Archive/ is new again; untracked is new)
     last use:   max over every .usage/*.tsv + this machine's unfolded logs
     cold:       age > COLD_DAYS AND no use during the cold window
     --dry-run ─▶ prints, writes nothing
     run       ─▶ git mv to Archive/<path>, ONE commit of only those paths,
                  rows deleted from each project's local indexes
```

Archive/ and .usage/ are outside `vaultSources()`'s allow-list, so the index, recall, search,
link lint and the insights surface never read them.

## Invariants, and who actually enforces them

The middle column is the point. A rule nobody enforces is a rule that drifts, and this table
exists because a comment once claimed a CI check that did not exist.

| Invariant | Enforced by | Notes |
| --- | --- | --- |
| `lib/` modules import without side effects | **CI** — `ci.yml` "lib/ modules import without side effects" | imports each and fails on *any* output |
| `hooks/lib/` modules import cleanly under a **bad config** too | **CI** step | added 2026-08-19; the side-effect check above runs with a valid model, so it passed a `lib/` whose import graph `console.log`+`exit(1)`s on an unknown one — onto hook stdout, above the fail-open try |
| `node:test` imported only by `*.test.mjs` | **CI** step | a top-level import prints the whole report to stdout, which Claude Code reads |
| `node:sqlite` imported only by entry points and `scripts/lib/index-store.mjs` | **CI** step | added 2026-08-18, narrowed 2026-12-08 ([index store](decisions/2026-12-05-index-store.md)); the side-effect check cannot catch it (it suppresses `ExperimentalWarning`) |
| No Python anywhere | **CI** step | `git ls-files '*.py'` + `git grep -l python -- '*.sh'` |
| Version agrees in 6 fields / 4 files | **CI** `version` job | `release.sh` writes them; never bump by hand |
| Bump derivation is correct | **CI** — `release.sh --selftest`, 13 cases | bash, so it cannot run under `node --test` |
| Install stays slim (<100 MB) and stubs are `0.0.0-stub` | **CI** `install` job | the only place a real `npm ci` runs |
| transformers loads against the stubs | **CI** `install` job | static-import shape check, no weights pulled |
| Formatting | **CI** `format` job — `prettier@3.6.2 --check` | **excludes `*.md`, `*.yml`, lockfile** |
| Test concurrency is 1 | **CI** run command | shared `$CLAUDE_MEMORY_HOME`; `paths.test.mjs` asserts two writes in the same second |
| `main` is protected | **GitHub settings** (not in this repo) | admins and force-pushes included |
| One index per model; a wrong-model index is refused | **code** — the index store's `vectors()` checks `meta.model` | throws for every vector reader; `cards()`, `counts()`, `notes()` still answer |
| Vectors are the profile's width | **code** — `checkVectorWidth()` in the index store, inside `vectors()` | guards the mixed 384/1024 corruption that created the lock |
| One `--index` writer per model | **code** — `.index-<model>.lock`, `mkdir` + stale reclaim | cross-process, and now the *only* index lock (2026-08-18) |
| Resolution has one implementation | **code** — `vault-env.sh` cannot resolve; it `eval`s `node scripts/env.mjs` | there is nothing left to keep in step, so nothing to enforce |
| Shell-bound values are `eval`-safe | **test** — `shellQuote()` round-trips through bash itself | a `$`, backtick or quote in a vault path is an injection otherwise |
| Entry files are thin wrappers over `lib/` | **CI (partial)** — the *Every entry has a lib/ twin* step fails an entry with no `hooks\|scripts/lib/<name>.mjs`, unless allowlisted with a reason | it checks the twin **exists**, not that the entry delegates to it: an empty twin passes. Holds in **12 of 16**. 15 have a twin (only `scripts/env.mjs` does not), but a twin is not the invariant: three entries keep the real behaviour beside one. Re-counted 2026-08-19 after `scripts/prune-logs.mjs` was added as a compliant 16th; see [G1](#g1--the-entrylib-rule-is-inverted-where-it-matters) |
| A hook's timeout is written down once | **code** — `hook-stats.mjs` parses `hooks/hooks.json` at run time | added 2026-08-20 with `--hooks`. No timeout is copied into a log line or into the reader; a second copy would drift and report near-misses that are not |
| No retrieval number without a case set | **NOTHING** — convention | the one standing violation, `MIN_SCORE = 6.0`, got its sweep on 2026-08-19 (item 12); nothing stops the next one |
| Embedding batch size is 1 | **NOTHING** — comment only | padding changes the embedding; competing notes sit ~0.001 apart |
| All mutable state in `$CLAUDE_MEMORY_HOME` | **partial** — `.gitignore` covers `*.db`, `*.log`, `*.sock` | nothing checks the positive case |
| Model profiles never share thresholds | **NOTHING** — comment only | copied thresholds once made both scans report a clean vault |
| Markdown is the source of truth; every index is derived | **NOTHING** — convention | four behaviours rest on it: indexes live outside the plugin, `--rebuild` exists and a model change forces one, `/memory:prune` purges where a plain re-index cannot, and a foreign-model index is refused rather than migrated. A vault that loses its index loses nothing |

---

# Part 2 — how things really work

Everything above is the design. Below is what the code does.

## G1 — the entry/`lib/` rule is inverted where it matters

The stated rule: `hooks/<name>.mjs` owns argv, stdin and stdout **and nothing else**. True for
**12 of the 16** hook and CLI entries, and the two numbers people quote here are different claims:
**15** entries have a `lib/` twin — `scripts/env.mjs`, at 16 lines, is the only one that does not —
but three of those 15 keep the real behaviour in the entry anyway, so having a twin is the weaker
property and 12 is the invariant. `memory-recall.mjs` joined the compliant side on 2026-08-19, and
`scripts/prune-logs.mjs` arrived compliant the same day: 38 lines of argv, `PRUNE_DAYS` and stdout
over a 137-line twin. It is the first entry that was *born* out of a shell script rather than
carved out of an existing `.mjs`, which is why it needed no carving.
In the three below it is still reversed:

| Entry | Entry | Lib | Entry tested? |
| --- | ---: | ---: | --- |
| [`scripts/memory-semantic.mjs`](../scripts/memory-semantic.mjs) | **781** | 892 | no |
| [`scripts/memory-audit-checks.mjs`](../scripts/memory-audit-checks.mjs) | **375** | 344 | no |
| [`scripts/memory-eval.mjs`](../scripts/memory-eval.mjs) | **751** | 381 | no |

`hooks/memory-recall.mjs` was the fourth row — 253 lines over no lib at all. It is now 166 lines of
stdin, the clock and stdout over a 245-line
[`hooks/lib/memory-recall.mjs`](../hooks/lib/memory-recall.mjs) with the gates, the ranking, the
formatting and the log-record shapes, and a test file where the prompt path had none. The entry
itself gained one on 2026-08-20 — `hooks/memory-recall.test.mjs` runs it as a real subprocess
against an isolated `$CLAUDE_MEMORY_HOME` — because the `ms` stamp lives in the entry by design:
only the process can time what a prompt waited for.

**This is not cosmetic.** The four *structural* CI invariants key off the `lib/` boundary, so code left in an
entry is **exempt by construction**. Until 2026-12-08 the `node:sqlite`-only-in-entries rule
actively pushed database code there; the schema and every statement now live in
`scripts/lib/index-store.mjs`. The 781-line file is still the least-checked file in the repo.

The *Every entry has a lib/ twin* step added on 2026-08-19 (item 11) does not change that, and the
gap between what it checks and what this section measures is the reason it is labelled
**CI (partial)** in the invariants table. It asks whether `<dir>/lib/<name>.mjs` exists; all three
entries in the table above have one. It catches the shape `hooks/memory-recall.mjs` was in until 2026-08-19 —
an entry with no twin at all, and therefore exempt from every other check — and nothing beyond it.
An empty twin satisfies it. Read a green run as "the boundary exists", never as "the entry is
thin".

`scripts/memory-semantic.mjs` is a god object with seven responsibilities in one module scope: CLI
parsing, ONNX model lifecycle (`loadEmbedder`/`unloadEmbedder`/`embed`), the indexer, four analysis reports, the search engine
(`loadIndex`; `searchIn` moved to the lib on 2026-08-19), and a network daemon. Dispatch is
straight-line `if (flag('--x')) { ... process.exit() }` — block order *is* precedence, and `flag('--serve')` is
tested in five separate places. The file cannot be imported, only executed, which is why it has no
test.

The split was drawn along *"is it testable?"*, not *"is it a boundary?"*. `searchIn()` — the
function that decides what you actually see — stayed on the untested side until 2026-08-19, when it
moved to `lib/` unchanged and got its first test. It was always pure (a bundle in, ranked rows out),
so nothing but an argv-derived `--layer` binding held it there. That flag was measured-refuted and
deleted on 2026-08-19, and the `preFiltered` parameter it had become went with it.
`loadIndex()` stays, now a few lines over the index store's `vectors()`; the store's reads, model
and width refusals are tested in `scripts/lib/index-store.test.mjs`.

## B1 — `hooks/` and `scripts/` are not layers

```
  hooks/lib/validate-note.mjs ──────────▶ scripts/lib/memory-audit-checks.mjs
  hooks/lib/memory-recall.mjs ──────────▶ scripts/lib/lexical.mjs
  scripts/lib/recall-stats.mjs ─────────▶ hooks/lib/memory-recall.mjs (MAX_CHARS)
  scripts/lib/memory-eval.mjs ──────────▶ hooks/lib/memory-recall.mjs (semanticArm, MAX_NOTES)
  scripts/lib/hook-stats.mjs ───────────▶ hooks/hooks.json (the declared timeouts)
  scripts/lib/hook-stats.mjs ───────────▶ hooks/lib/memory-link-lint.mjs (mocs, for costReport)
  scripts/memory-semantic.mjs ──────────▶ hooks/lib/hook-io.mjs (logHook, its own worker line)
  scripts/env.mjs ──────────────────────▶ hooks/lib/env-shell.mjs
                                                        │
  scripts/lib/memory-semantic.mjs ──┐                    │
  scripts/lib/memory-eval.mjs ──────┤                    │
  scripts/lib/memory-synth-vault.mjs┤                    │
  scripts/lib/model-default.mjs ────┼────────────────────┴──▶ hooks/lib/paths.mjs
  scripts/memory-semantic.mjs ──────┘
```

The arrows point both ways, and #20 added one: `scripts/env.mjs` is the only entry whose `lib/` twin
is neither same-named nor in the sibling directory. That is defensible — it renders what `paths.mjs`
resolves, so it belongs beside it — but it is the pattern breaking again rather than an exception to
it.

2026-08-19 added the `hooks/` → `scripts/` arrow at the top: the recall hook's twin takes `CARD`,
`STOP`, `lexTokens` and `bm25` from `scripts/lib/lexical.mjs` rather than keeping a fourth copy. It
points at that file and **not** at `memory-semantic.mjs`, where the four grew up, because a hook
entry imports its `lib/` twin statically — above the fail-open try and above the arming gate — and
`memory-semantic.mjs`'s module scope exits on an unknown model.
`lexical.mjs` imports nothing at all and costs 0.26-0.42 ms of module init instead of 3.8-4.4 ms
(8 runs each, 2026-08-19, local APFS — module init reads no vault, so the cloud-vs-offline split
does not apply to this figure).

The directory names describe **who invokes the file**, not a dependency direction. There is exactly
one real layer — `paths.mjs` — and it is misfiled under `hooks/`, so eight files reach up through
`../../hooks/lib/` to get it.

Consequence: `validate-note` is a `PostToolUse` hook firing on **every Write/Edit in every session**,
and it pulls the whole `/memory:health` audit engine in by import. Deliberate (the comment says
imported-not-spawned, to avoid a fork), but it puts the audit module's import cost on the edit path.

## Implicit services — three, none with a definition

| Service | Invoked from | Contract lives where |
| --- | --- | --- |
| the search daemon | four callers over a unix socket | `scripts/lib/search-daemon.mjs`, both ends, with an integer `v` (H5, closed) |
| the SQLite index | `memory-semantic.mjs` writes, recall, link-lint, both MCP servers, doctor and the daemon read | nothing shared any more: `scripts/lib/index-store.mjs` owns the filename, schema, `CARD` binding, `meta.model` and vector encoding (2026-12-08) |
| headless `claude` | `lib/distill-session.mjs` → `claude -p --model haiku` | argv, hardcoded model |

## Known hacks

Each of these is load-bearing. None is an accident; most have a dated measurement behind them.

**H1 — `projectKey()` forks bash. — CLOSED 2026-08-18 (#20).** `paths.mjs` used to shell out
(`bash -c '. "$0"; project_key "$1"'`) so the sed pipeline over git remote URLs stayed
single-implementation: the most-called identity function in the system was a subprocess. The
pipeline moved into `normaliseRemote()` and the shell now asks Node instead. Cache miss went
**82.2 → 64.3 ms**; the disk cache stays, because git itself still forks.

What the closure cost, and why it is worth recording: applying the ported pipeline to *both*
branches of `computeProjectKey` silently re-keyed repos with no `origin` remote (`foo.git/` → `foo`).
Caught in review, fixed in #21. A key that moves is a vault folder that moves — when consolidating
two implementations into one, the branch nobody was thinking about is the one that shifts.

**H2 — `useModelCache()` mutates a third-party global.** `transformers.env.cacheDir` is assigned
directly because transformers.js v4 ignores both `HF_HOME` and `TRANSFORMERS_CACHE` (verified
2026-08-15). This one assignment is the only thing keeping 722 MB of weights out of the
version-pinned plugin dir. A rename upstream is silent; `doctor.sh` checks for the symptom.

**H3 — stubs that throw.** `stubs/sharp` and `stubs/onnxruntime-web` are ~1 KB modules replacing
147 MB. They exist rather than being deleted because both are *static* imports. npm `overrides`
cannot do this — pointed at a local stub npm writes a lockfile it then rejects, and Claude Code
installs with `npm ci`. Measured 2026-08-18.

**H4 — `vault-memory-sync.sh` is fenced off by policy.** 163 lines that move files and repoint a
live symlink in a cloud-synced dir. It has cost 24 notes once, and two documents carry a standing
prohibition on porting it. **The fence is unchanged. What changed on 2026-08-19 is the second
half of this entry**: `hooks/vault-memory-sync.test.mjs` drives it as a black box from a scratch
`HOME`, mutation-checked on a throwaway copy of the repo so it is known to *fail* when
the script is broken — so the riskiest file is no longer the least covered one, and a port would
now have a baseline to be diffed against. That was the stated precondition for ever touching it,
not permission: the script is still bash and still must not be ported.

Writing that test found four behaviours to characterise, recorded there as `CHARACTERISED, NOT
ENDORSED` and deliberately left unfixed, because a fix without a test is exactly what lost the
notes. Two are silent loss on the next SessionStart — `mv -n` skips a note whose name already
exists in the vault and the following `rm -rf` deletes it; a subdirectory under a real memory dir
is never migrated and is deleted with its parent. The third is silence rather than loss: refusing
to merge a legacy-slug folder into an existing destination strands those notes under the old key
forever, unreported and unindexed. The fourth is an ordering bug rather than a defect in the
migration itself: the vault is resolved before the marker-file → `config.json` migration runs, so
the session that performs the migration does not honour it. Four markers in the file, four here,
four in the changelog — count them against each other, not from memory. One branch remains uncharacterised — the `Commands/` stub `rmdir` — and a mutant that turns it
into an `rm -rf` still survives the suite. The `~/.claude/CLAUDE.md` migration was deleted in #233:
the script no longer touches either `CLAUDE.md`, and two subtests pin that.

**H5 — the socket protocol is written twice. — CLOSED 2026-12-05 (#256).** Four hand-written
clients, an inline server handler and four test fakes became `scripts/lib/search-daemon.mjs`: one
reply mapper for the socket and `--query --json`, and a protocol version `v` so an outdated daemon
is replaced instead of serving newer clients until it idles out. Flow 3 has the shape;
[decision record](decisions/2026-12-05-search-daemon-protocol.md).

**H6 — text processing is forked three ways** (five until 2026-08-19, and this table listed
only four of them).

| Where | Stopwords | Filter | Splitter |
| --- | ---: | --- | --- |
| `scripts/lib/lexical.mjs` (`STOP`/`lexTokens`), re-exported by `memory-semantic.mjs` | 71 | `len > 2` | `/[^a-z0-9]+/` |
| `scripts/memory-audit-checks.mjs` | 62 | `len > 3` | keeps hyphens |
| `hooks/lib/distill-session.mjs` (`tokens`) | own array | `len > 2` + singularise | `\p{L}\p{N}` |

`scripts/memory-eval.mjs`'s `--mode lexical` was a row this table never listed — its own `len > 2`
splitter and its own inline BM25, undercounting H6 by one the whole time. It moved to
`lexicalRank()` in `scripts/lib/memory-eval.mjs` over the shared pair on 2026-08-19; unlike the
recall merge, that one *did* move ranking (bench seed 7, `cases-paraphrase`: recall@1 55.0% →
50.0%), because the fork had neither stopword removal nor query-term de-duplication.

The recall hook was the fourth row — 71 stopwords with `with` listed twice, its own tokeniser, and
its own inline BM25, so **the fallback scored by a different implementation than the primary path it
falls back from**. `hooks/lib/memory-recall.mjs` imports `STOP`/`lexTokens`/`bm25` from the lib as
of 2026-08-19; the two were equivalent (the duplicate `with` collapses in a `Set`, and the inline
BM25 was `bm25()` with `k1 = 1.2`, `b = 0.75` pre-substituted), so nothing about ranking moved — but
the twin passes both **explicitly**, because `MIN_SCORE` is an absolute BM25 value and a tune made
for the CLI's arm would otherwise rescale it silently.

What had deferred the merge was module-init cost on the prompt path, and that measurement is also
why the shared four live in `scripts/lib/lexical.mjs` rather than in `memory-semantic.mjs` where
they grew up: importing that module costs 3.8-4.4 ms, `lexical.mjs` 0.26-0.42 ms (8 runs each,
warm, marginal after `paths.mjs`, 2026-08-19). The correctness reason in `B1` is the stronger one —
a hook's `lib/` twin is imported above the fail-open try, so it may only reach modules that cannot
print and cannot exit — but the number alone would have decided it too. Recall's gate got its case
set on 2026-08-19 (item 12) — and the sweep did **not** use `--mode lexical`, which scores whole
notes rather than the `(card)` chunks the hook scores. The sweep behind `MIN_SCORE` is recorded in
[docs/decisions/2026-08-19-recall-gate-calibration.md](decisions/2026-08-19-recall-gate-calibration.md),
not in the code comment.

The same 2026-08-19 change also moved `scripts/lib/model-default.mjs`'s import out of a caught
dynamic import (inside `memory-semantic.mjs`) into an uncatchable static one, since it is now
reached from the same statically-imported path.

**H7 — two identity schemes, adjacent. — GONE 2026-11-01.** It lived in the context-mode
`reindex()`, which was deleted with that integration.

**H8 — `config()` is memoised for process lifetime.** Correct for a 40 ms hook. For the 30-minute
daemon it means an edit to `config.json` is invisible until the process idles out, with nothing
surfacing that.

**H9 — the LLM seam is an env var, not an injection. — CLOSED 2026-12-09 (#259).** `distill()`
takes its LLM and its index as required adapters (`hooks/lib/distill-adapters.mjs`), so the
dedup-arm order (R3) is tested in-process against `fakeIndex()` + `scriptedLlm()`.
Both env-var seams are gone; the entry's `--dry-run` passes the canned
adapter. [Decision record](decisions/2026-12-05-distiller-adapters.md).

**H10 — mean pooling on a CLS-documented model.** `bge-small-en` is configured `pool: 'mean'`
*against its own model card*, because on the 28-case EN set cls scores @1 21.4% versus mean's 32.1%.
Whatever the Xenova q8 export does is not what the card describes. **Do not "fix" this.**

**H11 — ten copies of path resolution in Markdown.** All ten `commands/*.md` open with the same
`$STATE`/`$MEM` preamble and several inline `. "$MEM/hooks/lib/vault-env.sh"; project_key "$PWD"`.
Prettier is configured to skip `*.md`, no CI step greps them, and no test executes them. Path
resolution now has **two** implementations rather than four — `paths.mjs`, plus ten hand-copied
Markdown preambles. #20 removed the other two (`vault-env.sh` stopped resolving; `doctor.sh` sources
it). The Markdown copies are untouched and are now the whole of the remaining duplication.

**H12 — two locks guard one resource. — CLOSED 2026-08-18 (#20).**
`$MEM_HOME/.semantic-index.lock` (shell, SessionStart only, 30-minute stale reclaim) sat alongside
`$DB_DIR/.index-<model>.lock` (Node, per model). Only the Node one protected integrity — both
`distill` and `/memory:prune` call `--index` directly and took only that. The shell lock's
contention path was `exit 0` with **no output**, so it deleted work silently. Removed; the per-model
lock is now the only index lock.

**H13 — `vault-env.sh` must load eagerly, in the parent shell.** Its accessors are called as
`$(resolve_vault)`, which runs in a subshell — so a load performed *inside* one sets variables that
die with it, and the next accessor forks `node` again. Five accessors, five forks. It therefore
calls `_memory_env_load "$PWD"` at **source time**, and a caller wanting a different directory
(`vault-memory-sync.sh` takes cwd from the hook payload) must call it itself. Verified with
`bash -x`: one `node` invocation per script. This is a correctness requirement wearing the costume
of an optimisation.

**H14 — `shellQuote()` is an `eval` boundary, not politeness.** `scripts/env.mjs` emits
`NAME='value'` lines that `vault-env.sh` runs through `eval`. A vault path is user-supplied, so a
bare `$`, a backtick or a quote is an injection. POSIX single-quoting suppresses every expansion,
and `'\''` is the only escape it needs. The test's oracle is bash itself: quote it, echo it back,
compare byte for byte.

**H15 — `trimLog()` truncates an oversized log in place, and NOT ATOMICALLY, deliberately
(2026-08-19, raised twice in review of #24).** `openLog()` hands detached children an `O_APPEND`
fd they hold for the whole run — minutes, for a headless `claude`. Two hooks can therefore be
writing while a third trims, and anything appended between the `readSync` and the `writeFileSync`
is overwritten: a microseconds-wide window, firing only past 1 MB, costing at most a debug-log
line. The read is POSITIONED (one `fs.readSync` at `size - LOG_KEEP_BYTES`), so a log that has run
away to hundreds of MB never enters memory — `readFileSync` + slice would be the bug, not the fix.
The retained tail starts mid-line, so everything up to the first newline is dropped (a truncated
first line reads as corrupt rather than partial); a tail with no newline at all keeps its partial
line, since dropping it would discard the whole tail.

The obvious fix — write a temp file and `rename()` — is strictly worse here. Truncating in place
keeps the inode, so every held `O_APPEND` fd goes on landing in the file a reader opens; the loss
is bounded by that one window. A rename leaves those fds pointing at an unlinked inode, so every
child holding one writes the rest of its output into a file nothing can open — seconds of racy
overlap traded for minutes of silently discarded output. Atomicity is the wrong property to buy
when the writers outlive the swap. **Do not "fix" this with a rename.**

**H16 — `takeLock()`'s stale-reclaim race is narrowed, not closed.** `wx` is atomic, so two
sessions racing for a FREE lock always pick one winner. Reclaiming a STALE one cannot be atomic —
unlink and create are two syscalls — and a plain unlink-then-create is wrong: the loser's unlink
deletes the winner's fresh lock and it then claims the empty path, so both believe they hold it and
both start the work this exists to deduplicate. The inode is therefore captured before the
staleness verdict and re-checked after it: a lock that has been replaced in the meantime is
somebody else's, and the caller stands down rather than unlinking it. That narrows the race to the
gap between the re-check and the unlink and does not close it — closing it needs an OS-level lock,
which Node's `fs` does not expose (the upgrade is a native `flock` binding); the residual cost is
one extra re-index in an interleaving of microseconds that also requires the previous owner to be
dead.

## Where failure is silent

The system's defences are excellent where it has already been burned and absent where it has not.
These are the paths where a fault produces no error — ranked by expected cost.

| # | Failure | Mechanism | Blast radius |
| --- | --- | --- | --- |
| ~~R1~~ | ~~**Full re-embed storm**~~ — **CLOSED 2026-08-19 (#27)** | mtime is now a fast-path hint, not the decision: a note whose mtime moved is read and hashed (`contentHash()`), and re-embedded only if the bytes actually changed. Synology churn costs one read per touched note and the new mtime is written back, so the next run takes the fast path again | — |
| ~~R2~~ | ~~**Silently skipped indexing**~~ — **CLOSED 2026-08-18 (#20)** | the shell lock that produced it is deleted; the per-model `--index` lock reports contention to its log instead of `exit 0` | — |
| R3 | **False merge deletes a lesson** | the embedding arm at `dupeMin`, or slug Jaccard when the daemon is silent, unattended, on `haiku`-generated notes; a merge writes an "Also seen" addendum and **looks like success** | one note, unrecoverable |
| R4 | **Recall's keyword arm dies** — **CLOSED 2026-08-19** | changing the card sentinel in `chunkNote()` used to make recall's raw SQL return 0 rows → `avgdl` is `NaN` → all scores `NaN` → abstain, and **abstention is its normal behaviour**, so nothing showed. The sentinel is `CARD` and the one SQL reader, the index store, **binds it as a parameter** (2026-12-08). A rename can no longer miss a site. The source-scan test in `memory-semantic.test.mjs` fails if a bare heading literal is re-inlined into the store | was: keyword arm dead, no signal |
| R5 | **Unbounded `$CLAUDE_MEMORY_HOME`** — **halved 2026-08-19 (#24), `logs/` closed 2026-08-21 (#53)** | growth is unchanged for `db/`, `models/` and `eval/` (no `VACUUM`; per-project × per-model `.db` files accumulate; `models/` accumulates per model; `prune-logs.mjs` touches only the vault) but it is no longer unobserved: `doctor.sh` reports the size of `$STATE` and warns past 2 GB, and the hook logs — the one component that grew without bound — are capped at 1 MB in `logBanner()`/`openLog()`, and the dated JSONL families are deleted past `logRetentionDays()` (30) by `pruneDatedLogs()` on the first append of a new day (#53). `doctor.sh --perf` (#38) now itemises the growth rather than only totalling it: the per-directory split, and one row per index with its size, chunks and whether its model is still the active one — an index on an inactive model is the accumulation this row describes, and the report names it | bounded logs; the rest is multi-GB but now **noticed early**, and attributable |
| R6 | **Weights re-downloaded per version** | H2 breaks on a transformers rename | ~700 MB × versions |
| R7 | **Slimming prunes nothing** | `slim-install.mjs` walks a hardcoded upstream layout and *fails safe* | 380 MB/version; only the `install` CI job notices |
| R8 | **Symlink-dereference bugs** | the class, not an instance: two found so far (`du` without `-L`; the runtime probe in `semantic-index-refresh`). Both fixed, the second now pinned by a test that symlinks `node_modules` and asserts `runtimeInstalled()` sees through it. Every new check against `$CLAUDE_MEMORY_HOME` is another draw — `dirUsage()` in `doctor-perf.mjs` is the third, and skips symlinks rather than dereferencing them; none of the six directories it scans is a link today, so that is a standing precaution against this row, not a fix for a known instance | a check that measures nothing |
| — | **Runaway `claude` recursion** | `isChildRun()` (`CLAUDE_DISTILL_CHILD` or `CBM_GRAPHGEN_CHILD`) is the only guard, on a hook registered for both `SessionEnd` **and** `Stop`; every other hook stands down on it too (#200) | low probability, **unbounded** cost |

There is **no auth and no billing surface** — single user, one unix socket. The nearest analogues:
the slug is a request field, so one connection to the socket can query *every* indexed project, not
only the current one — the socket is `chmod 0600` at `listen()` (unreleased), which restricts that
to the owning user but is defence in depth rather than a guarantee, since macOS does not enforce
unix-socket permissions uniformly; and the `haiku` call above is the only metered thing in the
system.

**Data corruption proper is well defended** — the per-model write lock and the index store's width
and model checks on every vector read. The residual irreversible-loss risk is not in SQLite. It is in the
vault, concentrated in the vault-mutating movers. Both were covered on 2026-08-19:
`scripts/prune-logs.mjs` was ported out of shell and tested (backlog #9), and
`hooks/vault-memory-sync.sh` got a characterisation test while keeping its `H4` fence (backlog
#10). Coverage is not the same as safety here — the pruner's defects were fixed, the sync
script's three were only pinned, so the two silent-loss paths in `H4` are still live and are now
the largest known irreversible-loss risk in the system.

## Declined, and kept declined

**Relocating `paths.mjs` out of `hooks/lib/`.** It is the only real layer in the system and it is
misfiled: eight files reach up through `../../hooks/lib/` to import it. Moving it touches those
import sites, the CI globs and CLAUDE.md — **for conceptual clarity and no behaviour change.**
Still declined after #20, which rewrote the file without moving it: that was the moment a
relocation would have been cheapest, and it still did not pay for itself.

**Making mark-writing a flag on `memory-semantic.mjs`.** `scripts/lib/memory-mark.mjs` writes
`reconcile: manual` into a note's frontmatter, and could have been `--mark` on the tool that already
has `--dupes`. Declined: `memory-semantic.mjs` only ever writes the *index*; a search tool that can
edit vault notes is a search tool that one day edits notes during a `--dupes` run. Kept as its own
script, invoked from `scripts/memory-mark.mjs`.

## The one-paragraph read

A **procedural core with one shared kernel and four out-of-band services**, wearing the folder names
of a layered plugin. `paths.mjs` is the kernel and, since #20, the sole resolver — everything
depends on it, and the two shell programs left on the runtime path — `vault-memory-sync.sh` and
`doctor.sh`, joined by `vault-env.sh` which is sourced rather than run — depend on it too, by
asking. (`release.sh` is the exception that proves the rule: a dev tool, zero references to
`node`, `env.mjs` or `vault-env.sh`, and so no dependency on the kernel at all.) `prune-logs.sh`
was the fifth until 2026-08-19 and never asked: it resolved nothing and took its directory as an
argument, which is why porting it cost nothing anywhere else. `scripts/memory-semantic.mjs`
is a monolith that is simultaneously CLI, schema owner and daemon, and the rest of the system reaches
it over a socket, over SQLite, and over `execFileSync`, never over an import. The `lib/` split is a
**testability seam, not an architectural one**, which is exactly why it holds in the simple modules
and dissolves in the complex ones — including the three #20 added, which comply precisely because
they are simple.

---

# Maintaining this document

- **Part 1 describes intent; Part 2 describes reality.** When you close a gap, Part 1 absorbs the
  new truth and the Part 2 entry stays where it is, marked **CLOSED** with the date and the PR.
  Never delete it. (The first draft said "move the entry to Part 1", and the first three closures —
  `H1`, `H12`, `R2` in #20 — showed why that does not work: once the hack is gone there is nothing
  to *say* in Part 1 beyond what the design section already says, while the record of what was
  wrong, and what closing it cost, is worth keeping exactly where someone hunting the same shape
  will look. `H1` carries the re-keying bug its own closure introduced.)
- **The invariants table is the highest-value section — keep the middle column honest.** "Enforced
  by: NOTHING" is a useful, true statement. A rule listed as enforced when it is not is the exact
  mistake this table was written to prevent.
- **Same conventions as the rest of `docs/`**: every measurement names its conditions, every
  retrieval number names its case set, and a decision that changes gets a new dated record in
  `decisions/` rather than a quiet edit here.
- **This is a guide, not a decision record** — it *should* be edited in place as the code moves.
- Line numbers rot; this document cites **files and function names**, and only names line numbers
  where the exact position is the point. Keep it that way.
