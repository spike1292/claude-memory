# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Each rule here is one line. The reasoning, measurements and incidents behind it are in
[docs/rules-explained.md](docs/rules-explained.md) — tooling rules under its `Commands`, architecture rules
under `Architecture`, process rules under `Conventions` and `Working on this repo`. **Read the
matching section there before changing a rule or the code it guards.** The module map, flows and known hacks
are in [docs/architecture.md](docs/architecture.md).

## What this is

A Claude Code **plugin** (`memory@claude-memory`) — hooks, slash commands, and a skill that give
Claude Code a layered memory backed by a plain-Markdown Obsidian vault. No build step, no
application; the deliverables are the files, loaded from a version-pinned cache dir.

It also ships as the npm package `@spike1292/claude-memory` (`bin` → `scripts/claude-memory.mjs`).
`package.json`'s `files` decides the tarball — check with `npm pack --dry-run` after adding a runtime
file outside `hooks/`, `scripts/` or `stubs/`. Command bodies keep calling `$MEM/scripts/...`.

**This repo is the engine. The vault is not in it and must never be** — notes and generated eval
case sets are private. See the Sharing section of `README.md`.

## Commands

```bash
node --test                                    # every *.test.mjs beside its module
node --test --test-concurrency=1               # CI's exact form — suites share state; parallel passes for the wrong reason
node --test hooks/lib/distill-session.test.mjs # one file
scripts/release.sh --selftest                  # bash; node --test cannot run it
scripts/doctor.sh                              # the /memory:doctor body; always exits 0
bun fmt --check                                # Bun formatter, reads .prettierrc.json; `bun fmt` writes
bun check                                      # type check, checkJs + strict; CI fails on any diagnostic
bun lint                                       # rules and exceptions in bunfig.toml
bun audit --audit-level=high                   # CI's Audit step; its --ignore list is in ci.yml
git config core.hooksPath .githooks            # once per clone: pre-commit runs bun fmt/lint --staged
npm run prose                                  # comment/code ceiling 1.00 on touched .mjs
node scripts/bench-hooks.mjs -n 20 --notes 50  # hook startup cost; never the real vault
```

Real pipeline, always on a synthetic vault (`--vault`/`--slug`), **never the real vault**:

```bash
node scripts/memory-synth-vault.mjs --out /tmp/bench --notes 300 --seed 7
node scripts/memory-semantic.mjs --vault /tmp/bench --slug bench --index --rebuild
node scripts/memory-eval.mjs --vault /tmp/bench --slug bench --run --cases /tmp/bench/cases-paraphrase.jsonl
node scripts/memory-semantic.mjs --query "..." [-k 5] | --coverage | --dupes | --clusters | --check-embedding
node hooks/distill-session.mjs --dry-run <transcript> <cwd>    # no LLM call, no index
```

When testing hooks, isolate `HOME`, not just `CLAUDE_VAULT` — `vault-memory-sync.sh` repoints the
live `~/.claude/projects/*/memory` symlink.

## Rules — tooling

- Bun 1.5.0 (CI pins it) is dev tooling only: `bun install`, `bun check`, `bun lint`, `bun fmt`. Never a devDependency — those ship into every user's plugin cache. `package-lock.json` stays: Claude Code runs `npm ci` on plugin install and fails without it. Update it first, then regenerate `bun.lock` from it. CI compares the two.
- Types are JSDoc checked by `bun check`; no `dist/`, source stays runnable `.mjs`. Document each lint exception where it applies. The `check`/`lint`/`fmt` scripts call the built-in with `--no-script`; never remove that flag (the script would call itself).
- Bun formats code only — never `*.md`, `*.yml`, `package-lock.json`.
- `postinstall` slimming (`scripts/slim-install.mjs`, `scripts/share-modules.mjs`) is load-bearing: **stub `sharp`/`onnxruntime-web`, never delete**; npm `overrides` cannot do it; it fails silently, only CI's `install` job notices.
- Do not write assertion counts anywhere — the runner reports them.
- Route heavy output (`node --test`, eval sweeps, `--dupes`…) through context-mode `ctx_execute`; its schemas are deferred, load them with `ToolSearch` first. Nothing in the repo may assume context-mode is installed.

## Rules — architecture

- Every Node hook/script is a thin entry over `hooks/lib/` or `scripts/lib/`; logic and tests go in the `lib/` twin. Entry filenames are a contract (`hooks.json`, `commands/*.md`).
- A `lib/` module imports without side effects (CI checks).
- Resolution (vault, `$CLAUDE_MEMORY_HOME`, recall, `project_key`, `legacy_key`) lives only in `hooks/lib/paths.mjs`. `vault-env.sh` evals `node scripts/env.mjs`; `shellQuote()` is a correctness boundary.
- No Python, no Bun at runtime. Bash + Node ≥ 22.5 only.
- Settings resolve env → `$CLAUDE_MEMORY_HOME/config.json` → default, read when the hook runs. Never move them into `settings.json`'s `env`.
- All mutable state lives in `$CLAUDE_MEMORY_HOME/` (`db/ models/ logs/ run/ eval/`), never in the plugin dir.
- Never resolve an absolute install path (`BASH_SOURCE`, `import.meta.url`). `${CLAUDE_PLUGIN_ROOT}` is reliable only in `hooks.json`; command bodies use the `plugin-root` breadcrumb.
- Project identity is the normalised git remote (`project_key`), not the checkout path.
- Retrieval: model profiles are not interchangeable — dim, chunk size, prefixes, pooling and dupe/cluster thresholds are per-model, and wrong pooling is silent; batch size stays 1; one duplicate predicate (`dupeScore()`/`bestDupe()`) for both callers; dedup changes re-run `--dupe-eval` and quote caught/total with false count; `reconcile: manual` blocks both dedup arms.
- Indexes are keyed per model; the active model comes only from `scripts/lib/model-default.mjs`.
- `memory-recall.mjs` must never make a prompt wait on `--serve`.
- One `--serve` per machine, keyed by model, with three memory bounds (`enableCpuMemArena: false`, `MAX_CHARS` clamp, `modelIdleMs`/`serveIdleMs`). Only an `ECONNREFUSED` socket may be unlinked.
- `codebase-memory-mcp` is optional and off the retrieval path. Do not re-add a second index. Describe precisely what degrades without it.
- Two shell files remain (`vault-memory-sync.sh`, `doctor.sh`). **Do not port `vault-memory-sync.sh`.**
- Read a hook payload with `readStdin()` + `payload()`, never `Response`. Do not hand-time hooks — use `bench-hooks.mjs`; quote no timing without vault backing and real note counts.
- Exactly one JSONL appender: `appendJsonl()` in `hook-io.mjs`. Dated filenames are the rotation; no size cap. Every headless `claude -p` argv comes from `headlessArgv()`.
- `MEMORY_MACHINE_RUN` is a label, never a guard — it stamps `machine: true` and `--hooks` leaves those lines out; recursion guards are the `*_CHILD` variables.
- Log retention: size cap for free-form logs, age cap (`pruneDatedLogs()`, UTC, day claim with `wx`) for dated JSONL. Do not replace the day-claim guard without reading `docs/decisions/2026-08-21-log-retention-day-claim.md`.
- Hook timeouts live in `hooks.json` only. A gate logs its decision; the work logs itself. The indexer's worker line is guarded by `MEMORY_INDEX_HOOK`. A detaching gate decides its outcome on `detach()`'s pid.
- Cost fields are optional and omitted, never zero; never print an estimate like a measurement; never estimate distiller cost from transcript length.
- `MEMORY.md` load cap is `AUTO_MEMORY_CAP` in `hooks/lib/memory-link-lint.mjs` — report it, never trim the MOC, never copy the number. `/memory:doctor` names only the current project; other slugs are private remotes.
- Hooks are best-effort and never block; every hook stands down in a child run (`isChildRun()` / `standDown()`).
- Exception: `distill-session`'s worker calls `paths.requireVault()` and aborts rather than writing to a guessed vault. `vault-memory-sync.sh` is the known unclosed case.
- A reason string an outcome mapper decides on is a constant (`GATE_REASONS`, `REASONS`), not a literal.
- The project-key cache stamp is `<seconds>:<size>:<inode>`; all three fields are load-bearing.

## Rules — process

- No retrieval number ships without a case-set run; name the set and its kind (`tuning` / `held-out`); held-out quotes its frozen sha256.
- Load `/memory:protocol` before writing or auditing a vault note.
- A comment's home is reader distance: this function → comment; a past choice → `docs/decisions/`; a live hack → `docs/architecture.md`; restates code → delete.
- Comments may not outnumber code (CI, ceiling 1.00). The fix is moving facts, never blind deletion; `node scripts/prose-guard.mjs --all` is the backlog.
- A local review loop ends on a CLEAN round. Run a cut pass after round three. Test the round trip, not each half.
- `jq` is assumed by hooks, not by `vault-env.sh` (BSD `sed -E` fallback).
- Porting runtimes: JS `\w` is ASCII (use `\p{L}\p{N}` + `u`); `toISOString()` is UTC.
- Version lives in five places; never bump by hand — `scripts/release.sh` writes all five.

## Working on this repo

**`main` is protected. Never commit or push to it directly** — branch, push, open a PR, merge.

```bash
git switch -c fix/short-description
git push -u origin HEAD && gh pr create --fill
```

CI, the review workflows and releases: [docs/ci-and-releases.md](docs/ci-and-releases.md).

- `claude-review.yml`'s inline prompt carries this repo's invariants. When a rule changes, change it there too. Run it locally (`node scripts/review-prompt.mjs`) before pushing.
- PR descriptions, commit messages and review replies are terse: what changed, why, how verified.
- Merging the release PR publishes (GitHub release + npm). No manual tag or `npm publish`.
- Put the changelog entry under `## [Unreleased]` in the same PR.
- Plans go in `docs/plans/<YYYY-MM-DD>-<slug>.md`, committed — not left in `~/.claude/plans/` (a private vault). Delete a plan once all its steps shipped.

## Agent skills

- Issue tracker: GitHub Issues on `spike1292/claude-memory` via `gh`; PRs are not a request surface. [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)
- Triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. [docs/agents/triage-labels.md](docs/agents/triage-labels.md)
- Domain docs: single-context. Decisions in `docs/decisions/` (dated, not numbered); plans in `docs/plans/`; outside-world research in `docs/research/`, indexed in [docs/README.md](docs/README.md). [docs/agents/domain.md](docs/agents/domain.md)
