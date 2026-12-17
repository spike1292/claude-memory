# claude-memory

A layered memory for coding agents, kept as plain Markdown in an Obsidian vault and searched by a
local embedding model. This file names the concepts; `docs/architecture.md` says how they are built.

## Language

### Search

**Search daemon**:
The one process per machine, keyed by embedding model, that holds the model warm and answers
search and dupe requests for every project.
_Avoid_: server, serve socket, search server

**Protocol version**:
The integer every search daemon request and reply carries, bumped only when the wire format
changes; a client that meets an older daemon replaces it.
_Avoid_: plugin version, release version

**Keyword fallback**:
The BM25 ranking over a project's cards that answers a search when the search daemon does not.
_Avoid_: lexical fallback, FTS

**Project search**:
One search over one project's index for an MCP server: the search daemon first, else the keyword
fallback with the reason it was used.
_Avoid_: daemon search, MCP search

**Index**:
The derived, per-project, per-model store of a vault's chunks and their vectors; losing it loses
nothing the Markdown does not hold.
_Avoid_: database, db, semantic db

**Index refresh**:
One pass that brings a project's index up to date with its notes: it re-embeds only notes whose
bytes changed and drops rows for deleted notes.
_Avoid_: reindex, index build

**Card**:
The one chunk per note that stands for the whole note — its title and summary — and is what
dedup, the keyword fallback and recall output compare.
_Avoid_: summary chunk, CARD row

### Distillation

**Distiller**:
The background run at the end of a session that turns its transcript into insights, merging each
into an existing note when it restates one.
_Avoid_: extractor (that is its first LLM call), summariser

**Transcript**:
The JSONL file a harness writes for one session. Each harness has its own line format;
`hooks/lib/transcripts.mjs` reads every format into Claude-shaped messages.
_Avoid_: log, history

**Insight**:
A lesson note in one of three layers: Pattern, Mistake or Decision.
_Avoid_: lesson file, learning

**Dedup arm**:
One of the ways the distiller decides a new insight restates an existing note: embedding (the
search daemon's nearest card), in-run (notes written earlier in the same run), or slug (filename
overlap, only when the daemon is silent).
_Avoid_: matcher, reconcile arm

**Judge**:
The one LLM call per distillation that labels each merge pair as same, extends or reverses.
_Avoid_: reviewer, verifier

### Curation

**Cold note**:
An Insights Mistake or Pattern older than 90 days (`COLD_DAYS` in
`scripts/lib/memory-curate.mjs`) that no machine has used (recall or search) during that window.
_Avoid_: stale note, unused note

**Archive**:
The vault folder for cold notes. Out of recall and search, kept in git, and one move brings a note
back. Unlike `.trash/`, whose notes live on in a survivor, an archived note's text exists nowhere
else.
_Avoid_: trash, attic

### Analytics

**Action**:
One thing the plugin does that leaves a record: a hook run, a recall decision, a slash-command
run, a CLI run, or an MCP tool call.
_Avoid_: event, call, invocation

**Child run**:
An action fired inside a headless agent that the plugin itself spawned. It is not user activity.
_Avoid_: machine run, background run

**Doctor check**:
One `/memory:doctor` test that reports ok, warn or fail with a fix. The node ones live in
`scripts/lib/doctor-checks.mjs`; the rest stay in `doctor.sh`.
_Avoid_: probe (that is the search-daemon liveness call), lint

**Harness**:
The agent program that ran an action: Claude Code, Copilot CLI, Codex, opencode or omp. Unknown
when nothing names one, such as a CLI run from a plain terminal.
_Avoid_: agent, client
