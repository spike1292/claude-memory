# docs

`CLAUDE.md` is loaded into context at the start of **every** session, so it stays lean and links
here. That is the same unbounded-growth problem the plugin already documents for `MEMORY.md` —
anything auto-loaded pays its length on every turn, forever. Detail that is read *occasionally*
belongs in a file you open on purpose.

## Decision records

Dated, and superseded rather than edited when the answer changes.

| | |
| --- | --- |
| [Bun: evaluated and declined](decisions/2026-08-17-bun.md) | Why the plugin is Node-only. The blocker is `node:sqlite`, not the native deps. |
| [Shell vs Node in hooks](decisions/2026-08-17-shell-vs-node-hooks.md) | Fork count decides, not language. What is ported, what must not be, and the measurement traps. |
| [The last three gate hooks move to Node](decisions/2026-08-18-node-hooks.md) | Supersedes the "do not port" list above. The floors were right; they were quoted about hooks that never ran at them. |
| [One resolver: Node resolves, shell asks](decisions/2026-08-18-single-resolver.md) | Retires the "two mirrors" rule. What it cost the shell side, and what it bought. |
| [Orchestrating a change](decisions/2026-08-19-orchestrated-change.md) | `Implement → Verify → Document → Review → Land`, why `Document` precedes `Review`, and the nine lessons the six backlog runs paid for. |
| [Hook startup cost](decisions/2026-08-20-hook-startup-cost.md) | What a hook actually pays before its first line runs, and why no hook is import-bound. |
| [Types and linting](decisions/2026-08-20-types-and-linting.md) | JSDoc checked by `tsc --noEmit`, still no build step, and the measurements that declined a linter. |
| [Claude Code's auto memory reads our `MEMORY.md`](decisions/2026-08-22-auto-memory.md) | Co-operate rather than separate, the 25 KB load cap that becomes ours to report, and what to do about a second writer's frontmatter stamps. |
| [The distiller dedups on embeddings](decisions/2026-08-23-embedding-reconcile.md) | Why the body-overlap arm caught 0 of 25, and why one predicate now serves both callers. |
| [Where a comment lives](decisions/2026-08-23-comment-reader-distance.md) | Reader distance decides, not line count — and the count that shows why length would have deleted the load-bearing blocks first. |
| [The eval gate](decisions/2026-09-04-eval-gate.md) | Soft, opt-in and fail-closed — the −52.8-point ablation behind it, and why a hard gate would stall on sets this small. |
| [The prose ceiling](decisions/2026-09-05-prose-ceiling.md) | Comments may not outnumber code; CI fails at 1.00. Supersedes the reader-distance record's "No CI guard", and buries the scanner that scored 0. |
| [A third memory system: `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`](decisions/2026-09-05-cowork-auto-memory.md) | Not `autoMemoryDirectory` — a separate, global, typed-note feature. Why `/memory:doctor` warns rather than tries to merge it. |
| [A soft cost budget for `MEMORY.md`](decisions/2026-10-10-moc-cost-budget.md) | Tokens per session start beside the load cap; the budget picked from five MOCs, warn only, never trims. |
| [`SUPERSEDED_DEMOTE` = 0.9](decisions/2026-10-10-superseded-demote.md) | The sweep: every value from 0.98 down passes; why 0.9 without a cost signal, and when to re-sweep. |
| [A haiku judge decides when a merge is a reversal](decisions/2026-10-10-reversal-judge.md) | Haiku vs local NLI on real merge pairs: hits, false alarms, cost per call, and why NLI was rejected. |
| [FRESH-2 window: 90 days](decisions/2026-10-12-freshness-window.md) | Stamps flagged at 7/30/60/90/180 days on the real vault, and why only `as of` stamps count. |
| [`/memory:health` reads what the scans name](decisions/2026-10-12-health-read-scope.md) | Bytes for every note vs the scans' output, and where the below-threshold band and its 15-pair cap come from. |
| [No fact-drift CI check](decisions/2026-10-13-fact-drift-scanner.md) | A second scanner for one figure stated two ways: what it caught, what it flagged on HEAD, and why it did not ship. |
| [The link lint caches wikilink targets](decisions/2026-10-13-link-lint-cache.md) | Per-note `mtimeMs:size:ino` stamp; bench before/after at 1,100 Insights notes, and the cold-cache case it could not measure. |
| [`vault-mcp`, a read-only MCP server](decisions/2026-10-13-vault-mcp.md) | Bearer token from a file, `Origin` refused, MCP `2026-07-28` only, project required, keyword fallback without recall's gates. |
| [`memory-mcp`, a stdio MCP search tool](decisions/2026-12-03-memory-mcp.md) | One tool over stdio for local agents, registered by the plugin; vault-mcp stays the HTTP connector. |
| [The search daemon gets one protocol module and a protocol version](decisions/2026-12-05-search-daemon-protocol.md) | Why a wire-format integer with newest-wins takeover, not the plugin version and not a refusal. |
| [One index store owns the index file](decisions/2026-12-05-index-store.md) | The `node:sqlite` CI rule narrowed to one lib module, and why passing the opener in was a one-adapter seam. |
| [The distiller takes its LLM and its index as adapters](decisions/2026-12-05-distiller-adapters.md) | Raw-completion LLM port, one index port for dupe and refresh; four designs compared and what was rejected. |
| [The distiller has a write budget](decisions/2026-12-11-distiller-write-budget.md) | At most 3 new notes a session, 8 phrasings a note, harness-enforced lessons skipped; the replay behind it. |
| [qwen3-0.6b and a reranker do not beat bge-m3](decisions/2026-12-14-qwen3-and-reranker.md) | Both measured on the synthetic and real case sets; qwen3 loses on Dutch, the reranker loses on the real vault and costs seconds per query. |

## Guides

| | |
| --- | --- |
| [Usage](usage.md) | For a user, not a contributor: what lands in each layer, which command to run when, turning recall on, and the failures you will hit. |
| [Vision](vision.md) | What this is for, what it refuses to be, the principles behind the repeated decisions, the admitted gaps, and where the open issues point. Sourced; edited in place, not dated. |
| [Rules explained](rules-explained.md) | The reasoning, measurements and incidents behind each one-line rule in `CLAUDE.md`, kept out of it because `CLAUDE.md` loads into every session. |
| [Architecture](architecture.md) | The shape of the system, the flows, the invariants and who enforces them — plus a "how things really work" half for the gaps between the two. |
| [Retrieval](retrieval.md) | Why retrieval is shaped as it is: the two arms, rank fusion, the two gates, chunking and its silent traps, model profiles, the duplicate predicate, the server, and how it is evaluated. |
| [Comparison](comparison.md) | Against Claude Code's auto memory and the systems in the research notes: store, write trigger, retrieval, locality, weight, licences, and where ours loses. Dated. |
| [Optional integrations](optional-integrations.md) | `codebase-memory-mcp` — what it adds, what its absence costs. |
| [Hook startup baseline](hook-startup-baseline.md) | What every hook costs at startup today, with its conditions and the command that regenerates it. Replaced in place. |
| [CI, review, and releases](ci-and-releases.md) | Branch protection, the review workflows, the release flow. |
| [Ponytail audit, 2026-08-19](2026-08-19-ponytail-audit.md) | A repo-wide scan for over-engineering: nine cuts, ranked; eight applied, one declined with its reason. |

## Plans

Dated like the decision records. What is *about* to be done, in what order, and what done looks
like — where a decision record says why something already is the way it is. Plan mode writes to
`~/.claude/plans/`, which is a symlink into a private vault; move an approved plan here so it is
visible to whoever reads the repo. Keep the Status section current, and delete a plan once every
step has shipped — the changelog is the record from then on.

- [Deepen four modules, 2026-12-17](plans/2026-12-17-deepen-four-modules.md): project search, index refresh, distiller, doctor checks; four PRs.

The refactor-backlog plan lived here from 2026-08-18 until 2026-08-19, when its sixth
and last run merged and it was deleted under the rule above — #24, #27, #28, #29, #30 and #31 are
what it produced, the changelog records what shipped, and the part of it that was not specific to
that backlog was rewritten as [a decision record](decisions/2026-08-19-orchestrated-change.md),
which is what the rule means by a plan becoming one. The backlog itself outlived its execution and
went the same way; what survived it is in `architecture.md` — Part 2's open markers, and the one
item that was declined.

## Research notes

Dated like the other two. What was read, what it said, and what — if anything — is worth taking.
A research note answers "what does the outside world do", where a decision record answers "why is
ours this way, and what did we measure" and a plan answers "what are we about to do". It cites its
sources by URL and ours by path, and it is written to stop the same reading being redone.

A research note is **not** a work queue. When it produces work, the work becomes issues and the note
stays as it was written; it is not updated to track what shipped.

| | |
| --- | --- |
| [obsidian-second-brain](research/2026-08-21-obsidian-second-brain.md) | The repo several of our own checks came from. What is already ours, what was deliberately rejected, and the three items left. |
| [Seven agent-memory systems](research/2026-08-21-agent-memory-systems-survey.md) | claude-mem, Mem0, Graphiti, Zep, memory-mcp, memsearch and the above, adversarially verified. Four mechanisms survive; the vendor benchmark numbers do not. |
| [Comparison evidence](research/2026-08-21-comparison-evidence.md) | The evidence behind #42: Claude Code's own memory, basic-memory, Cursor, Copilot, Letta, Obsidian plugins — plus licence, install weight, and where ours loses. |
| [Code comments](research/2026-09-06-comment-density.md) | What style guides mandate about comment content, what the staleness literature measures, and why every volume threshold in the wild is a *lower* bound. Sonar removed its own; the famous "20%" is a measured average its authors said predicts nothing. |
| [Agent memory, Aug → Oct 2026](research/2026-10-10-agent-memory-landscape.md) | What moved since the survey: Mem0 went ADD-only, Graphiti's invalidation read from code, Hindsight and the 2026 benchmarks. Seven ranked ideas; contradiction handling leads. |
| [agentmemory](research/2026-10-31-agentmemory.md) | rohitg00/agentmemory, 30k★: a capture-everything memory server for ~15 agents. Its benchmark, an independent one, what reviewers say, and why we do not switch. One idea taken (#223). |
| [Code graph alternatives](research/2026-11-01-code-graph-alternatives.md) | Nine alternatives to codebase-memory-mcp, from Serena to GitNexus, with the one (vendor-run) accuracy test. Keep cbm; the built-in `LSP` tool covers Serena's part. |

## Conventions for these documents

- **Every measurement names its conditions.** A hook timing means nothing without saying whether
  the vault was cloud-backed or pinned to local disk — the same hook measures 166 ms or 131 ms on
  that difference alone. Same rule as retrieval numbers naming their case set.
- **Record what was tried and rejected, with the numbers.** The point of the Bun record is that
  nobody has to re-derive it — including the part everyone gets wrong (the native dependencies are
  fine).
- **A decision record is a snapshot.** If the answer changes, add a new dated record and link back
  rather than quietly editing history. Appending *evidence* on a subject a record already covers is
  not editing history and is preferred to a second file on the same subject — it is what a comment
  moved out of the code does. It is the answer changing that needs a new record.
