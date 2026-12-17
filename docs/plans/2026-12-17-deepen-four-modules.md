# Deepen four modules

Four PRs, in this order. Each adds its term to `CONTEXT.md`, updates `docs/architecture.md` where the
module map changes, and has its own `## [Unreleased]` entry. Delete this plan when step 4 ships.

## 1. Project search

`scripts/lib/project-search.mjs`: `searchProject({q,k,slug},{timeoutMs,sock?,spawn?}) → {arm, hits, reason?}`.
Only the two MCP servers call it; the recall hook keeps `search()`. A refused or missing daemon
gives keyword hits plus a reason, not an error. Each server keeps its own input checks and action log.

Check: `node --test scripts/lib/project-search.test.mjs scripts/lib/memory-mcp.test.mjs scripts/lib/vault-mcp.test.mjs`.

## 2. Index refresh

`scripts/lib/index-refresh.mjs`: `refreshIndex({files,index,embed,rebuild,heartbeat,progress}) →
{notes,stale,touched,backfilled,dropped,chunks,rebuilt}`. It owns the model-change rebuild, the
two-level skip, the hash backfill and the `replaceFile` write, and prints nothing. The mkdir lock
stays in `scripts/memory-semantic.mjs`: older installed versions share the db. The empty-index
check moves into `cardVectors()`.

Check: a real index-store in a temp dir with a fake embed — mtime same (no read), only mtime moved
(touched), content changed (re-embedded), note deleted (rows dropped), NULL hash (backfilled), model
changed (cleared) — and the embed call count stays batch 1.

## 3. Distiller

- `parseEnvelope` and `copilotAnswer` move to `hooks/lib/distill-adapters.mjs` with their tests.
- `hooks/lib/transcripts.mjs`: `transcriptMessages(file)`. Raw `MEMORY_HARNESS` picks the reader;
  else the first parseable line picks it, once per file. No retry on zero messages.
- `opencode.mjs` `writeTranscript` writes the Claude shape; the opencode reader goes.
- The gate moves to `hooks/lib/distill-gate.mjs`; `flattenTranscript` stays.

Check: `node --test hooks/lib/`, and `node scripts/bench-hooks.mjs -n 20 --notes 50` before and after.

## 4. Doctor checks

`scripts/lib/doctor-checks.mjs`, run once as `scripts/doctor-perf.mjs --checks`, prints
`section\tstatus\tmsg\tfix` rows: MEMORY.md cap, cost, duplicate keys, index chunk count, socket,
graphgen lock. `doctor.sh` parses them in one loop; node version, jq, du, node_modules and the vault
git check stay in bash. A check that throws gives a fail row naming it; a dead fork gives one
"node checks did not run" row. `doctor.sh` still exits 0.

Check: `doctor-checks.test.mjs` — lock none / live in window / live past window / dead pid / cut to
`123`; index none / empty / N chunks. `node --test scripts/doctor.test.mjs`.

## Status

- 1. Project search: merged (#284).
- 2. Index refresh: merged (#285).
- 3. Distiller split: in review.
- 4: not started.
