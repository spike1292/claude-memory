# The distiller takes its LLM and its index as adapters

**Date:** 2026-12-05 · **Status:** accepted, not built · Closes architecture.md H9 when built

## Decision

`distill(transcript, cwd, { key, llm, index, now, vault?, session })` is the distiller's interface.
`llm` and `index` are required: lib creates no production adapter, so a test that forgets one gets
a `TypeError`, not a billed `claude -p` call or a 600 s indexer spawn.

- **LLM port, raw completion:** `complete({ call, prompt, usable? }) → Attempt[]`, each attempt
  `{ text, usage?, failed }`, `[]` when no CLI exists, never rejects. The adapter owns the CLI:
  argv per harness, Copilot's per-call sessions, the envelope, and the billing-aware retry —
  which needs `usable(text)` because "salvage first, retry only if nothing was salvaged and
  nothing was billed" is a domain parse. Prompts, fencing, `extractJson`, redaction, the call log
  and the cost lines stay in `distill()`, once for every adapter.
- **Index port:** `{ dupe({ card, slug, layer }), refresh({ cwd, slug }) }`. One port because
  `dupe` answers from the snapshot `refresh` builds, and that staleness is why the in-run arm
  exists; a fake that models it tests that arm, and split ports would let a fake hide it.
- Adapters: `cliLlm()` / `scriptedLlm()` (`--dry-run` is the same canned factory);
  `daemonIndex()` over the search daemon / `fakeIndex()` / `silentIndex()`.
- `DISTILL_DRYRUN` and `DISTILL_VAULT` are deleted. `requireVault()` stays inside `distill()` as
  the default for `vault`, so the write-path guard cannot be lost by a second caller.

Found by four independent interface designs (minimal, flexible, common-caller, ports); all four
put the LLM port at raw completion and joined refresh with dupe without being told to.

## Rejected

- **A domain-level `extract()` / `judge()` port.** Prompt building would be copied into each of
  three CLI adapters, and a fake would skip the fencing and redaction path.
- **Production adapters as defaults in lib, and shorthand shapes** (`llm: { extract: {...} }`).
  Shortest tests, but a forgotten option reaches the real CLI, and a three-shape answer widens
  the interface.
- **A run object spanning many transcripts** (`openRun().distill() … close()`). No backfill caller
  exists, and it adds an ordering obligation: forget `close()` and nothing refreshes.
- **A judge port.** It has one real adapter, so it would be a hypothetical seam.
