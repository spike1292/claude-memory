# Using the memory day to day

For someone who has installed the plugin and wants to use it well. Install, configuration and
what each hook does are in the [README](../README.md); why it is shaped this way is in
[vision.md](vision.md); working **on** the repo is [CLAUDE.md](../CLAUDE.md).

## The layers, from your side

**L1 — `Memory/<project>/`: facts and decisions.** One note per fact, indexed by `MEMORY.md`,
which Claude Code loads at every session start. You write these, or ask Claude to ("remember
that…"). If a fact is wrong, edit or delete the note and its MOC line. If the MOC grows past
Claude Code's load cap, the session-start lint and `/memory:doctor` say so; what leaves the MOC is
your call.

**L2 — `Logs/<project>/`: session summaries.** Written only when you run `/memory:save`, read back
by `/memory:resume`. A missing log means nobody saved that session; nothing writes one for you.

**L3 — `Insights/<project>/`: patterns, mistakes, decisions.** Written by the `distill-session`
hook at session end, from the transcript. Recent `Mistakes/` titles come back at the next session
start. If a lesson is wrong or a duplicate, run `/memory:health` or `/memory:prune`; both ask before
they delete.

**L4 — `Graph/<project>/`: codebase graph digest.** Written by the `graph-staleness-check` hook
when commits move past the last digest, or by `/memory:graph-report`. Needs `codebase-memory-mcp`;
without it the layer stays empty and nothing else changes. Hand notes go under `## Notes` and
survive a regeneration.

**`permanent/`: cross-project notes.** Written only by `/memory:adopt`, from a
`/memory:synthesize` draft you reviewed.

## Which command, when

| Command | Run it when… |
| --- | --- |
| `/memory:save` | you stop mid-task and want the next session to pick up where you are |
| `/memory:resume` | you start a session on work a saved log describes |
| `/memory:challenge` | you are about to commit to a decision and want the vault's past failures on the same topic |
| `/memory:health` | notes look contradictory, stale or orphaned |
| `/memory:prune` | logs pile up, insights repeat, or notes you deleted still turn up in search |
| `/memory:synthesize` | several notes say parts of one thing and should become one `permanent/` note |
| `/memory:adopt` | you reviewed a `/memory:synthesize` draft and want it in `permanent/` |
| `/memory:eval` | you changed something that could move retrieval, and want a number before and after |
| `/memory:graph-report` | the graph digest is missing or out of date and you want it now |
| `/memory:install` | first install, or the runtime reports itself missing; safe to re-run |
| `/memory:doctor` | anything above behaves oddly; read-only, so run it first |

For the note conventions when you write a note by hand, load `/memory:protocol`.

## Recall is opt-in

Off by default. Set `"recall": true` in `~/.claude-memory/config.json` (or
`MEMORY_RECALL_ENABLED=1`). From the next prompt on, each prompt you send gets a short brief of the
best-matching notes added to its context — or nothing, when no note scores well enough. Without
recall, notes reach Claude only through `MEMORY.md`, the session-start hooks, and searches Claude
chooses to run. `/memory:doctor --stats` shows how often recall answered and how often it stayed
silent.

## Harnesses

The hooks are the same scripts in every harness; only the payload and output shape differ, and
every log line names its `harness`. Install steps are in the [README](../README.md#other-harnesses).

| | Claude Code | Copilot CLI | Codex CLI | opencode v2 | Oh My Pi (omp) |
| --- | --- | --- | --- | --- | --- |
| Session-start context | yes | yes | yes | yes, in the `context` hook | yes, with the first prompt's message |
| Per-prompt recall | yes | yes, on `userPromptTransformed` | yes | yes, read in `prompt`, injected in `context` | yes, `before_agent_start` |
| Note validation after a write | yes | not verified | yes, on `apply_patch` | yes, `write` and `edit` | yes, `write` and `edit` |
| Distill at session end | `claude -p` | `copilot -s` | `codex exec` | `claude -p`, on idle and on unload | `claude -p`, on `session_stop` and `session_shutdown` |
| Distill cost in `--hooks` | yes | no (AI credits) | no (no usage in stdout) | yes, through `claude -p` | yes, through `claude -p` |
| `/memory:*` commands, `protocol` skill | yes | no | no | no | loaded by omp, not verified |
| Embedding runtime installed for you | yes, `/memory:install` | not verified | no, run `npm ci` once | no, run `npm ci` once | no, run `npm ci` once |

What Codex CLI cannot do:

- **No slash commands or skills.** Run the scripts the commands wrap (`scripts/doctor.sh`,
  `scripts/memory-semantic.mjs --query`) by hand.
- **Plugin hooks run only after you trust them** with `/hooks` in the Codex TUI, and again after
  each plugin update changes them. `codex exec` skips untrusted hooks without a word.
- **No `npm ci` on install**, so without it recall falls back to keyword search and the distiller
  cannot re-index. A plugin update replaces the folder; run it again.
- **SessionEnd is capped at 3 s by Codex.** The distill gate decides in ~35 ms and detaches the
  worker, so this does not bite.
- The graph refresh still shells out to `claude`; without it on `PATH` the L4 layer stays as is.

What opencode v2 cannot do:

- **No session-end event.** An idle turn runs the distiller's Stop path, which its own gate
  debounces, and plugin unload (server stop) runs SessionEnd for each session it saw. A session
  that never goes idle before a crash is not distilled.
- **The distiller still needs `claude` on `PATH`.** opencode has no headless one-shot CLI a
  detached worker can call without the server.
- **Plugin options are not read.** The vault and recall come from `~/.claude-memory/config.json`,
  as for every harness.
- **Only the v2 plugin API** (`@opencode/cli` 2.x). opencode 1.x (`opencode-ai`) does not load it.
- The project is the plugin instance's `ctx.location.directory`, not each session's own directory.

What Oh My Pi (omp) cannot do:

- **It does not run `hooks/hooks.json`.** omp loads only `hooks/pre|post/<tool>.sh` from a Claude
  plugin, so the hooks run through the omp extension in `omp/index.js` (`package.json`
  `omp.extensions`). Without it, omp loads the skills and commands but no hook.
- **The distiller still needs `claude` on `PATH`.** It reads omp's own session file, but the
  extraction call is `claude -p`.
- **Subagents get nothing.** omp rebinds extensions to every subagent; the extension skips them, so
  only the main session gets context and recall, and only it is distilled.
- **Session-start context is part of the first prompt's message**, not a system prompt. It stays in
  the session history, so it is sent once, not on every request.
- **`session_shutdown` waits at most 2 s.** The distill gate detaches its worker in ~30 ms, so this
  does not bite. A crash before shutdown skips SessionEnd; `session_stop` still runs the Stop path,
  which only distils a long session.
- **Do not turn on omp's own memory backend** (`memory.backend`, mnemopi or hindsight) to get this
  plugin's memory. It is a separate store; the two do not share notes.

## Failure modes you will hit

- **Empty vault after a config change mid-session.** A setting added to `settings.json` does not
  reach a session already running, and the vault falls back to the default path. Put settings in
  `config.json` — see [Configuration](../README.md#configuration). `/memory:doctor` prints a FAIL
  line when the vault is empty while a populated one exists.
- **A note written on another device is not found here.** The vault syncs by whatever you use
  (git push/pull, a cloud client); until that has run, the note is not on this disk. Once it is,
  the next session start re-indexes it.
- **Stale graph report.** It regenerates in the background at session start once commits move past
  it, so the first session after a big change may still read the old one. Run
  `/memory:graph-report` to force it.
- **An optional integration is missing.** Without `codebase-memory-mcp`, L4 is empty. Recall and the vault keep working. Details:
  [optional-integrations.md](optional-integrations.md).

More symptoms and fixes: [Troubleshooting](../README.md#troubleshooting).
