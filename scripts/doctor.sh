#!/usr/bin/env bash
# Diagnose a memory-plugin install. Read-only: reports, never repairs.
#
# Every check prints one line: "ok"/"WARN"/"FAIL", what was checked, and — when it fails —
# the fix. Checks that prove a thing WORKS beat checks that a file exists: a present
# node_modules/onnxruntime-node whose postinstall was skipped is the exact failure mode this
# whole command exists for, and a directory test would call it green.
#
# Exit 0 always: this is a report, and a non-zero exit inside a slash command reads as the
# command itself being broken.
#
# `--perf` appends the performance report — server RSS, index sizes, disk split, recall round trip.
# `--stats[=DAYS]` appends the recall analytics report — inject/abstain rates, the reasons, score
# and latency distributions, and which notes never surface. Unlike every other section here it
# prints NOTE NAMES from the vault, so it is the one part of this report that is not safe to paste
# into a public issue.
# `--hooks[=DAYS]` appends the hook analytics report — per-hook invocation counts, duration
# percentiles, the outcome breakdown, and how close each hook ran to the timeout hooks.json
# declares for it. All three are Node (scripts/doctor-perf.mjs), because every line of them loops,
# and all three are read-only.
#
# One entry point rather than a second command: the numbers are only readable next to the wiring
# checks, and a paste of the whole thing is what an issue wants. Separate FLAGS rather than one
# because they answer different questions — "why is this slow", "is this helping" and "is this
# alive" — and combining them would make the common case print a page nobody asked for.
set -uo pipefail

perf=0
stats=0
stats_arg=--stats
hooks=0
hooks_arg=--hooks
actions=0
actions_arg=--actions
for arg in "$@"; do
  case "$arg" in
    --perf) perf=1 ;;
    # `--stats=30` widens the window to 30 daily log files. Passed through verbatim rather than
    # parsed here: doctor-perf.mjs already validates it, and a second parser would be a second
    # place for the default to drift.
    --stats) stats=1 ;;
    --stats=*)
      stats=1
      stats_arg="$arg"
      ;;
    --hooks) hooks=1 ;;
    --hooks=*)
      hooks=1
      hooks_arg="$arg"
      ;;
    --actions) actions=1 ;;
    --actions=*)
      actions=1
      actions_arg="$arg"
      ;;
    *) echo "unknown option: $arg — usage: doctor.sh [--perf] [--stats[=DAYS]] [--hooks[=DAYS]] [--actions[=DAYS]]"; exit 0 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/hooks/lib/vault-env.sh"

STATE=$(memory_home)
VAULT=$(resolve_vault)
fails=0; warns=0

ok()   { printf '  ok   %s\n' "$1"; }
warn() { printf '  WARN %s\n     → %s\n' "$1" "$2"; warns=$((warns+1)); }
fail() { printf '  FAIL %s\n     → %s\n' "$1" "$2"; fails=$((fails+1)); }

echo "memory install: $ROOT"
echo "state:         $STATE"
echo "vault:         $VAULT"
echo

echo "runtime"
if ! command -v node >/dev/null 2>&1; then
  fail "node not on PATH" "hooks that need node exit silently. Install node >=22.5, or check your fnm/nvm default is on PATH for non-interactive shells."
else
  nv=$(node -p 'process.versions.node')
  # node:sqlite DatabaseSync landed in 22.5 and is used unguarded by the engine and the
  # recall hook. Below that they fail with an obscure ERR_UNKNOWN_BUILTIN_MODULE.
  if node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit((a>22||(a===22&&b>=5))?0:1)'; then
    ok "node $nv (>= 22.5, node:sqlite available)"
  else
    fail "node $nv is below 22.5" "the engine uses the built-in node:sqlite, absent before 22.5. Upgrade node."
  fi
fi
# Was a hard fail while every hook was bash and parsed its payload with jq. After the 2026-08-18
# port that is ONE hook — vault-memory-sync.sh — and it degrades: `jq ... || true` then falls back
# to $PWD, which at SessionStart is normally the right directory anyway. A warning states the real
# cost; a failure would send someone installing jq to fix something that is not broken.
command -v jq      >/dev/null 2>&1 && ok "jq"      || warn "jq not on PATH" \
  "only vault-memory-sync.sh needs it, to read cwd from the hook payload; without it that hook falls back to \$PWD, which is wrong only when Claude Code reports a cwd different from the shell's. brew install jq"
command -v claude  >/dev/null 2>&1 && ok "claude CLI" \
  || warn "claude CLI not on PATH" "the distiller and the graph-report refresh shell out to it headlessly; both degrade to no-ops."

echo
echo "optional integrations"
# Not required; the plugin's own retrieval path does not read from it. Reported so its absence
# is a known state rather than a mystery, and so what that costs is stated precisely.
# codebase-memory-mcp is an MCP server, not a CLI, so PATH cannot see it. The Graph layer is the
# observable evidence: a GRAPH_REPORT.md exists only if the server has run for this project.
# One fork for the whole report: project_key shells out to node, and three sections need it.
slug=$(project_key "$PWD")
if [ -f "$VAULT/Graph/$slug/GRAPH_REPORT.md" ]; then
  ok "codebase-memory-mcp — L4 graph digest present for $slug"
else
  warn "no L4 graph digest for this project (optional)" \
    "L1-L3 memory is unaffected. If codebase-memory-mcp is configured, run /memory:graph-report to create one; if it is not, skip L4 entirely — nothing else depends on it."
fi

echo
echo "embedding runtime"
if [ ! -d "$ROOT/node_modules/@huggingface/transformers" ]; then
  fail "@huggingface/transformers not installed" "semantic recall is off; only keyword search answers. Run /memory:install"
else
  ok "@huggingface/transformers present"
  # The point of this check: Claude Code's plugin auto-install runs `npm ci` but skips
  # lifecycle scripts, so onnxruntime-node's native binary may never have been fetched.
  # Loading it is the only way to tell.
  if (cd "$ROOT" && node --input-type=module -e 'await import("onnxruntime-node")' >/dev/null 2>&1); then
    ok "onnxruntime-node native binding loads"
  else
    fail "onnxruntime-node present but will not load" "its postinstall was skipped. Run /memory:install (npm rebuild onnxruntime-node)"
  fi
  # Same skipped-lifecycle-script gap, different symptom: nothing breaks, the install is just
  # 320 MB of binaries that cannot load here (other platforms, browser WASM, image pipeline).
  # Claude Code keeps every installed version of a plugin — it does not replace the cache on
  # update. Six versions of this plugin measured 381 MB each, 2.2 GB total, on 2026-08-18. The
  # runtime is identical across them, so one shared copy in $STATE is the whole fix.
  if [ -L "$ROOT/node_modules" ]; then
    ok "node_modules shared from $STATE ($(du -shL "$ROOT/node_modules" 2>/dev/null | cut -f1 | tr -d ' '))"
  else
    case "$ROOT" in
      */plugins/cache/*)
        vers=$(dirname "$ROOT")
        n=$(find "$vers" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')
        tot=$(du -sm "$vers" 2>/dev/null | cut -f1)
        if [ "${n:-1}" -gt 1 ]; then
          warn "$n installed versions, ${tot} MB total — each keeps its own node_modules" \
            "run /memory:install, or: (cd \"$ROOT\" && node scripts/share-modules.mjs)"
        fi
        ;;
    esac
  fi

  # -L on purpose: once node_modules is a symlink into $STATE, du without it measures the link
  # (0 MB) and this check would pass by measuring nothing.
  nm_mb=$(du -smL "$ROOT/node_modules" 2>/dev/null | cut -f1)
  if [ "${nm_mb:-0}" -gt 150 ]; then
    warn "node_modules is ${nm_mb} MB" "unslimmed. Run /memory:install, or: (cd $ROOT && node scripts/slim-install.mjs)"
  else
    ok "node_modules slimmed (${nm_mb:-?} MB)"
  fi
fi

if [ -d "$STATE/models" ] && [ -n "$(ls -A "$STATE/models" 2>/dev/null)" ]; then
  # -L: models/ is the largest thing in $STATE and the one directory the size breakdown below
  # deliberately does not re-walk, so this line is its only measurement. Without -L a symlinked
  # models/ reports 0 here and nothing else would catch it (2026-08-19, review of #24).
  ok "model weights cached in state ($(du -shL "$STATE/models" 2>/dev/null | cut -f1))"
else
  warn "no model weights in $STATE/models" "first query downloads ~700 MB. Run /memory:install to warm them."
fi
# Weights inside the plugin are discarded by the next /plugin update, silently costing a
# 700 MB re-download. Catch the redirect having failed.
if [ -d "$ROOT/node_modules/@huggingface/transformers/.cache" ]; then
  warn "weights are cached inside the plugin, not in $STATE/models" \
       "a /plugin update will discard them. The HF cache redirect in hooks/lib/paths.mjs is not taking effect."
fi

echo
echo "state size"
# Unbounded growth stays invisible until someone trips over it: the 2.2 GB of duplicated
# node_modules above was found by accident, and everything else under $STATE has exactly the
# same shape with nothing watching it. -L for the same reason as the node_modules check —
# once a subdirectory is a symlink into a shared install, du without it measures the link (0)
# and this section would report a healthy state by measuring nothing (2026-08-18).
#
# The total measures $STATE itself, not the sum of the directories below it. Summing a fixed list
# omits whatever is not on the list — and the first review of this section caught it omitting
# node_modules/, the one directory the 2.2 GB incident above was actually about. One walk of the
# real thing cannot drift from what is in there; a hand-maintained list can, and did.
state_mb=$(du -smL "$STATE" 2>/dev/null | cut -f1)
# Breakdown of what the total is made of. models/ and node_modules/ are reported above with their
# own thresholds, so they are not repeated here — du walks them once for the total and that is
# already the slowest part of this report.
for d in db logs eval run cache; do
  [ -d "$STATE/$d" ] || continue
  ok "$d/ $(du -shL "$STATE/$d" 2>/dev/null | cut -f1 | tr -d ' ')"
done
# What retention actually left behind, beside the size above. The oldest date is the check: the
# dated files are pruned when a NEW day's file is created, so a machine that stopped writing logs
# keeps whatever it had, and the only way to see that is to print the date rather than the policy.
# The date is read from the FILENAME, like every other date in this system.
if [ -d "$STATE/logs" ]; then
  # The SAME families pruneDatedLogs() deletes, named again because a shell cannot import the
  # constant. A `[a-z-]*` prefix here read a stray `backup-2018-05-05.jsonl` as ours and printed
  # "oldest 2018-05-05" — retention looking eight years broken while working perfectly. `sed -E`:
  # BSD basic regex has no alternation.
  oldest=$(ls "$STATE/logs" 2>/dev/null |
    sed -nE 's/^(recall|search|hooks|distill|actions)-([0-9]{4}-[0-9]{2}-[0-9]{2})\.jsonl$/\2/p' | sort | head -1)
  # `?` and not the default: in the degraded branch vault-env.sh could not ask node — no node at
  # all, which the runtime section above FAILs on, or a node that ran and failed, which it does not.
  # Either way this line restates no number it did not resolve.
  keep_days=$(log_retention_days)
  ok "logs/ dated files: keep ${keep_days:-?}d, oldest ${oldest:-none}"
fi
# ~722 MB of the expected total is the ONNX weights in models/, so the threshold has to sit well
# above that. Past 2 GB something else grew: eval/ only appends, and db/ keeps one index per model
# PER PROJECT, so a machine with many repos accumulates indexes nothing ever deletes. logs/ is the
# one directory that now bounds itself — by size for the free-form logs, by age for the dated ones.
if [ "${state_mb:-0}" -gt 2048 ]; then
  warn "state is ${state_mb} MB" "db/, models/ and eval/ are not pruned automatically (logs/ is). Run /memory:prune for the vault, then delete db/semantic-*.db for projects you no longer index and old eval/ runs."
else
  ok "state total ${state_mb:-?} MB"
fi

echo
echo "vault"
vs=$(vault_source)
echo "  resolved from: $vs"
case "$vs" in
# Prefix match, not `=`: vault-env.sh's degraded (no-node) path reports
# "built-in default (node unavailable)", a second built-in-default source this must also catch.
built-in\ default*)
  warn "vault has no explicit source" "distillation (SessionEnd/Stop) now aborts and writes nothing instead of using this default — set \$CLAUDE_VAULT or \"vault\" in $(config_file)"
  ;;
esac
if [ -d "$VAULT" ]; then
  ok "vault exists"
  # #83: informational only — reports "any depth" (nested inside an ambient repo counts), unlike
  # autoCommit() in distill-session.mjs, which requires the vault to be the repo ROOT before it
  # will ever commit, so a vault nested in an unrelated repo never gets written to.
  if command -v git >/dev/null 2>&1 && git -C "$VAULT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    ok "vault kind: git-backed"
    for rb in rebase-merge rebase-apply; do
      rbdir=$(git -C "$VAULT" rev-parse --path-format=absolute --git-path "$rb" 2>/dev/null)
      [ -d "$rbdir" ] || continue
      fail "vault git: $rb folder found, so the post-commit hook does not sync" \
        "if a rebase or am is really running, finish or abort it. If not: first check no git process runs (pgrep -x git), then, if $rbdir/autostash exists, git -C $VAULT update-ref refs/keep/autostash-\$(date +%F) \$(cat $rbdir/autostash), then rm -rf $rbdir. This script never deletes."
    done
    # #116: the local tracking ref only — no fetch, so it works offline and never touches auth.
    if ahead=$(git -C "$VAULT" rev-list --count '@{u}..HEAD' 2>/dev/null); then
      behind=$(git -C "$VAULT" rev-list --count 'HEAD..@{u}' 2>/dev/null || echo 0)
      # The SessionStart warning's bound, so the two agree; 20 only when node cannot be asked.
      limit=$(node -e '
        import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) =>
          process.stdout.write(String(m.DRIFT_LIMIT)),
        );' "$ROOT/hooks/lib/vault-push-check.mjs" 2>/dev/null) || limit=20
      if [ "$ahead" -gt "$limit" ] || [ "$behind" -gt "$limit" ]; then
        fail "vault git: $ahead ahead and $behind behind upstream (last fetch)" \
          "sync has stopped. Run git pull --rebase --autostash in $VAULT, then git push; see $STATE/logs/vault-sync.log for why the hook did not."
      elif [ "$ahead" -gt 0 ] && [ "$behind" -gt 0 ]; then
        warn "vault git: diverged, $ahead ahead and $behind behind upstream" \
          "a push is rejected until the two sides are merged, so nothing pushes again. Run git pull --rebase in $VAULT and fix any conflict (README, \"Pushing a git-backed vault\")."
      elif [ "$ahead" -ge "$limit" ]; then
        warn "vault git: $ahead commits ahead of upstream" \
          "the plugin never pushes, so these notes exist on this machine only. Push the vault, or add a post-commit push hook (README, \"Pushing a git-backed vault\")."
      elif [ "$behind" -ge "$limit" ]; then
        warn "vault git: $behind commits behind upstream (last fetch)" \
          "nothing pulls into this vault. Run git pull --rebase in $VAULT and check $STATE/logs/vault-sync.log."
      else
        ok "vault git: $ahead commits ahead of upstream"
      fi
    else
      ok "vault git: no upstream, not pushed anywhere"
    fi
  else
    ok "vault kind: plain directory"
  fi
  [ -w "$VAULT" ] && ok "vault writable" || fail "vault not writable" "hooks cannot write notes. Check permissions on $VAULT"

  # "Pointed at the WRONG vault" is the failure that matters, and an existence check
  # cannot see it: on 2026-08-15 a misresolution silently created an empty scaffold at
  # the default path and repointed the memory symlink at it. Everything read as fine.
  # So: count the notes, and if there are none, go looking for a populated vault
  # elsewhere before calling this healthy.
  n=$(find "$VAULT" -type f -name '*.md' 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" -gt 0 ]; then
    ok "vault holds $n notes"
  else
    other=""
    # ponytail: the CloudStorage glob is macOS-only and matches nothing on Linux, where the
    # recorded previous vault ($STATE/vault) is the only candidate that carries. Add a Linux
    # sync path when someone runs this on Linux and can name a real one — guessing produces
    # candidates that are never hit and never noticed.
    for cand in "$HOME/Documents/ClaudeVault" \
                "$(head -n1 "$STATE/vault" 2>/dev/null)" \
                "$HOME/Library/CloudStorage"/*/*/Claude; do
      [ -n "$cand" ] && [ -d "$cand" ] && [ "$cand" != "$VAULT" ] || continue
      [ "$(find "$cand" -type f -name '*.md' 2>/dev/null | head -1)" ] && { other="$cand"; break; }
    done
    if [ -n "$other" ]; then
      fail "vault is EMPTY but a populated vault exists at $other" \
           "you are pointed at the wrong one — nothing will be recalled and new notes land in the empty one. Fix: set \"vault\": \"$other\" in $(config_file)"
    else
      warn "vault is empty" "expected on a first install; notes appear as you work."
    fi
  fi
  # #138/#140: a leading `-` is legacyKey(), a path slug. Right for a non-git project, and where a
  # deleted worktree's key fell back to. Counted, never named (a slug is a local path) or moved.
  ps=$(find "$VAULT/Memory" "$VAULT/Insights" "$VAULT/Logs" "$VAULT/Graph" -mindepth 1 -maxdepth 1 \
         -type d -name '-*' 2>/dev/null | sed 's|.*/||' | LC_ALL=C sort -u)
  if [ -n "$ps" ]; then
    warn "$(printf '%s\n' "$ps" | wc -l | tr -d ' ') path-shaped project folder(s)" \
         "fine for a non-git project; otherwise its notes fell back from a deleted directory and nothing searches them — refile by hand under the real key. List: find <vault>/{Memory,Insights,Logs,Graph} -mindepth 1 -maxdepth 1 -name '-*'"
  else
    ok "no path-shaped project folders"
  fi
else
  fail "vault does not exist: $VAULT" "create it, or set \"vault\" in $(config_file)"
fi
# Config belongs in the plugin's own file, not in ~/.claude/settings.json `env` — that is
# the ecosystem convention, and a file is read when the hook runs rather than depending on
# what the process inherited or when the value was written.
if [ ! -f "$(config_file)" ]; then
  warn "no config file at $(config_file)" \
       "running on defaults and env vars. Run /memory:install to write one."
fi
if [ -f "$ROOT/.claude-plugin/plugin.json" ]; then
  [ -f "$STATE/plugin-root" ] && ok "plugin-root breadcrumb written" \
    || warn "no $STATE/plugin-root" "written by the SessionStart hook; /memory:* commands fall back to it when CLAUDE_PLUGIN_ROOT is unset or not this plugin. Start a new session."
fi

# Claude Code's own auto memory loads MEMORY.md — the file this plugin's L1 index IS, via the
# symlink — and keeps only what fits AUTO_MEMORY_CAP (no digits here: the cap lives in
# hooks/lib/memory-link-lint.mjs and nowhere else). It reports nothing when it drops the rest, and
# for a file it did not write it checks nothing at all. So this is one of the two places the
# truncation is ever said out loud (the other is the SessionStart lint).
# docs/decisions/2026-08-22-auto-memory.md
echo
echo "auto memory (Claude Code loads MEMORY.md; what does not fit is dropped silently)"
# #199: the hook used to link in a `_` folder; Claude Code reads the `-` sibling. Counted, never
# named (a slug is a local path) or removed.
orph=0
for m in "$HOME"/.claude/projects/*_*/memory; do
  [ -L "$m" ] || continue
  d=${m%/memory}; n=${d##*/}
  compgen -G "$d/*.jsonl" >/dev/null && continue
  compgen -G "${d%/*}/${n//_/-}/*.jsonl" >/dev/null && orph=$((orph+1))
done
if [ "$orph" -gt 0 ]; then
  warn "$orph memory link(s) in a folder Claude Code never reads" \
       "its sibling with \`-\` for \`_\` holds the transcripts, and the hook now links there. Remove the old folder by hand. List: ls -d ~/.claude/projects/*_*/memory"
else
  ok "every memory link sits where Claude Code reads"
fi
if command -v node >/dev/null 2>&1; then
  # The EXIT STATUS decides, not the output: an import error, a rejected promise or a bad $ROOT all
  # print nothing, and "nothing" is also what an empty vault prints. Reading emptiness as health is
  # the healthy-looking lie the rest of this file exists to avoid.
  # The module path travels in argv, like the graphgen block below — interpolating $ROOT into the
  # JS source puts a filesystem path inside a string literal, and pathToFileURL is needed anyway:
  # import() of a bare absolute path is read as a package specifier.
  if cap_lines=$(node -e '
    import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) =>
      process.stdout.write(m.capReport(process.argv[2], process.argv[3]).join("\n")),
    );' "$ROOT/hooks/lib/memory-link-lint.mjs" "$VAULT" "$slug" 2>/dev/null); then
    if [ -n "$cap_lines" ]; then
      while IFS=$'\t' read -r status msg fix; do
        case "$status" in
          ok) ok "$msg" ;;
          warn) warn "$msg" "$fix" ;;
          fail) fail "$msg" "$fix" ;;
          # A status capReport grows later must not vanish here — silence reading as health is the
          # failure this whole section exists to end.
          *) warn "unrecognised auto-memory status: $status" "$msg" ;;
        esac
      done <<< "$cap_lines"
    else
      ok "no MEMORY.md in the vault yet"
    fi
  else
    fail "could not measure MEMORY.md against the load cap" \
         "node could not read hooks/lib/memory-link-lint.mjs from $ROOT. Truncation of MEMORY.md is silent everywhere else, so this check going quiet is the failure. Re-run: node -e 'import(\"$ROOT/hooks/lib/memory-link-lint.mjs\")'"
  fi
  # #109: what loading it costs per session start, beside whether it fits.
  if cost_lines=$(node -e '
    import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) =>
      process.stdout.write(m.costReport({ vaultDir: process.argv[2], slug: process.argv[3], logDir: process.argv[4] }).join("\n")),
    );' "$ROOT/scripts/lib/hook-stats.mjs" "$VAULT" "$slug" "$STATE/logs" 2>/dev/null); then
    [ -n "$cost_lines" ] && while IFS=$'\t' read -r status msg fix; do
      case "$status" in
        ok) ok "$msg" ;;
        warn) warn "$msg" "$fix" ;;
        *) warn "unrecognised auto-memory cost status: $status" "$msg" ;;
      esac
    done <<< "$cost_lines"
  else
    warn "could not estimate what MEMORY.md costs per session start" \
         "node could not read scripts/lib/hook-stats.mjs from $ROOT. Re-run: node -e 'import(\"$ROOT/scripts/lib/hook-stats.mjs\")'"
  fi
  # #269: a `merge=union` vault keeps both machines' lines, frontmatter keys included.
  if dup_lines=$(node -e '
    import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) =>
      process.stdout.write(m.dupKeyReport(process.argv[2], process.argv[3]).join("\n")),
    );' "$ROOT/hooks/lib/validate-note.mjs" "$VAULT" "$slug" 2>/dev/null); then
    while IFS=$'\t' read -r status msg fix; do
      case "$status" in
        ok) ok "$msg" ;;
        warn) warn "$msg" "$fix" ;;
        *) warn "unrecognised frontmatter status: $status" "$msg" ;;
      esac
    done <<< "$dup_lines"
  else
    warn "could not check frontmatter for duplicate keys" \
         "node could not read hooks/lib/validate-note.mjs from $ROOT. Re-run: node -e 'import(\"$ROOT/hooks/lib/validate-note.mjs\")'"
  fi
else
  warn "cannot measure MEMORY.md without node" "install node >= 22.5; nothing else here needs it more."
fi

echo
echo "cowork auto memory (a separate, global feature — not this plugin, not Claude Code's own auto memory)"
# A THIRD memory surface, distinct from the autoMemoryDirectory one covered above: one folder for
# every repo on the machine, with its own typed-note convention. docs/decisions/2026-09-05-cowork-auto-memory.md
if [ -n "${CLAUDE_COWORK_MEMORY_PATH_OVERRIDE:-}" ]; then
  warn "CLAUDE_COWORK_MEMORY_PATH_OVERRIDE is set: $CLAUDE_COWORK_MEMORY_PATH_OVERRIDE" \
       "repo lessons belong in this vault (Memory/$slug), not there — that folder is global and unrelated to this plugin. See docs/decisions/2026-09-05-cowork-auto-memory.md"
else
  ok "CLAUDE_COWORK_MEMORY_PATH_OVERRIDE not set"
fi

echo
echo "index"
# activeModel(), via vault-env.sh — never a default of our own. "?" only when node could not be asked.
model="${MEMORY_ENV_MODEL:-?}"
echo "  project: $slug  model: $model"
# Asked of the index store, which owns the filename and the table; prints none | err | <chunks>.
n=nonode
command -v node >/dev/null 2>&1 && n=$(node --disable-warning=ExperimentalWarning -e '
  import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) => {
    try { const i = m.openIndex(process.argv[2], { model: process.argv[3] });
      console.log(i ? i.counts().chunks : "none"); } catch { console.log("err") }
  }, () => console.log("err"))' "$ROOT/scripts/lib/index-store.mjs" "$slug" "$model" 2>/dev/null)
case "$n" in
  nonode) warn "cannot read the index without node" "see the runtime section above." ;;
  none)   warn "no index for this project" "recall abstains silently. It builds on the next SessionStart if $VAULT/Memory/$slug exists." ;;
  err|"") warn "index unreadable for $slug ($model)" "run /memory:prune to rebuild, or delete it and let the SessionStart hook re-index." ;;
  0)      warn "index is empty" "nothing to recall. Check Memory/$slug exists in the vault, then start a new session." ;;
  *)      ok "index has $n chunks" ;;
esac
# One server per MODEL, serving every project — not per slug+model, which held one ~1.3GB model
# per indexed repo. The path is socketPath()'s, so it cannot drift from the clients'.
sock=$(node -e 'import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) => console.log(m.socketPath(process.argv[2], process.argv[3])))' \
  "$ROOT/scripts/lib/search-daemon.mjs" "$model" "$STATE" 2>/dev/null)
[ -S "$sock" ] && ok "resident search server listening" \
  || warn "search server not running" "first recall of the session spawns it (~1.5s), then answers take ~60ms. Not an error."
stale=$(find "$STATE/run" -name 'search-*.sock' ! -name "search-$model.sock" 2>/dev/null | wc -l | tr -d ' ')
# `|| true`: a false test is the LAST command here, and this script must exit 0 whatever it finds.
[ "${stale:-0}" -gt 0 ] && warn "$stale leftover socket(s) in run/" \
  "from the per-project scheme or another model. The next server start evicts them." || true

# The graph-regen lock (#34). Held = a full re-index is running somewhere on this machine and every
# other session will nudge instead of starting a second one. Read-only: never reclaim it here.
lock="$STATE/run/graphgen.lock"
if [ -f "$lock" ]; then
  lock_pid=$(awk '{print $1}' "$lock" 2>/dev/null)
  lock_at=$(awk '{print $2}' "$lock" 2>/dev/null)
  # Each field validated SEPARATELY before any arithmetic, because a lock truncated mid-write to
  # just "123" leaves a digit-only pid and an empty age — concatenating them hid that, and the age
  # then defaulted to 0 and reported a 56-year-old lock instead of a gone owner. An unusable age
  # zeroes the pid too, so both land on the same verdict lockHolder() reaches via Number.isFinite.
  case "${lock_pid:-}" in (*[!0-9]*|'') lock_pid=0 ;; esac
  case "${lock_at:-}" in (*[!0-9]*|'') lock_pid=0; lock_at=0 ;; esac
  age=$(( $(date +%s) - ${lock_at:-0} ))
  # The staleness window is ASKED FOR, not copied: a second 3600 here would drift the moment
  # LOCK_MAX_SECONDS moves, and doctor would then call a held lock stale (or the reverse).
  # Deliberately NOT guarded by `command -v node`, unlike the perf block: a missing node leaves
  # lock_max empty and the branch below already reports that, where the perf block has no output
  # to fall back to. Do not "fix" this into a guard that silently skips the check.
  # pathToFileURL, not a bare path: import() of an absolute path is read as a package specifier.
  lock_max=$(node -e 'import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) => console.log(m.LOCK_MAX_SECONDS))' \
    "$ROOT/hooks/lib/graph-staleness-check.mjs" 2>/dev/null)
  case "${lock_max:-}" in (*[!0-9]*|'') lock_max='' ;; esac
  # `-gt 0`: `kill -0 0` signals our own process group and succeeds, so pid 0 would read as alive.
  if [ "${lock_pid:-0}" -le 0 ] || ! kill -0 "$lock_pid" 2>/dev/null; then
    warn "stale graphgen lock in run/" "its owner is gone. The next stale session reclaims it; nothing to do."
  elif [ -z "$lock_max" ]; then
    warn "graphgen lock held by live pid $lock_pid (${age}s)" "could not read LOCK_MAX_SECONDS, so whether it is still within its window is unknown. See the runtime section."
  elif [ "$age" -lt "$lock_max" ]; then
    ok "graph re-index running (pid $lock_pid, ${age}s) — other sessions will not start a second one"
  else
    warn "stale graphgen lock in run/" "held for ${age}s, past the ${lock_max}s window. The next stale session reclaims it; nothing to do."
  fi
fi

echo
echo "eval case sets"
# Reported because the gap is invisible otherwise: a project with no held-out set has no way to tell
# a retrieval improvement from a case set fitted to the result, and nothing else in the tool says so.
# Names counts and kinds only, never a question — these files hold vault content (#87).
# Globbed, not rebuilt: defaultCasesPath() is the one place a case-set filename is constructed, and
# a second copy here would also miss every style but `semantic`.
# Reported inside the loop, never accumulated into a string: `for f in $list` word-splits, and
# $CLAUDE_MEMORY_HOME may contain a space.
_held="" _tuning=0
for f in "$STATE"/eval/eval-cases-"$slug"-*.jsonl; do
  [ -f "$f" ] || continue
  case "$f" in
    *-heldout.jsonl) _held="$f" ;;
    *)
      _tuning=$((_tuning + 1))
      # Style only. The slug is this project's and doctor echoes it already, but the line is long
      # enough without it.
      _style=$(basename "$f" .jsonl); _style=${_style##*-}
      ok "tuning set ($_style): $(grep -c . "$f") cases"
      ;;
  esac
done
[ "$_tuning" -eq 0 ] && echo "  none   tuning set: not authored for this project"
if [ -n "$_held" ]; then
  if [ -f "$_held.sha256" ]; then
    ok "held-out set: $(grep -c . "$_held") cases, frozen"
  else
    warn "held-out set is not frozen" \
         "a set nobody pinned can be edited to fit a result. Run /memory:eval and freeze it."
  fi
else
  warn "no held-out set for this project" \
       "tuning against a set you also score on overfits to it. Run /memory:eval to mine candidates from your own past prompts and label them — you pick the answers, that is the point."
fi

echo
echo "recall"
if [ "$(recall_config)" = "true" ]; then
  ok "per-prompt recall armed (\"recall\": true in $(basename "$(config_file)"))"
elif [ "${MEMORY_RECALL_ENABLED:-}" = "1" ]; then
  warn "recall armed by env var only" \
       "works where the environment reaches the hook, but a value added mid-session does not. Prefer \"recall\": true in $(config_file)"
else
  warn "per-prompt recall is OFF" "ships inert by design. Arm it with \"recall\": true in $(config_file)"
fi
# Recall logs every decision, including abstentions. No log at all means it never ran.
if recall_enabled && [ -z "$(ls "$STATE/logs"/recall-*.jsonl 2>/dev/null)" ]; then
  warn "recall is armed but has never logged a decision" \
       "expected until a session runs with it armed; if it persists, the hook is not firing."
fi

if [ "$perf" -eq 1 ]; then
  # Read-only like everything else here: it never starts a server, loads a model or re-indexes, so
  # a missing socket is reported as "not measured" rather than spawned into existence.
  if command -v node >/dev/null 2>&1; then
    echo
    echo "performance"
    # `^.` and not `^`: indenting a blank line would leave trailing whitespace behind.
    # --disable-warning, not `2>/dev/null`: node:sqlite is experimental below 22.22 and its warning
    # lands MID-REPORT (the handle is opened lazily, while the index table is being built), but
    # stderr still has to reach the reader — a crash in doctor-perf.mjs must not vanish.
    node --disable-warning=ExperimentalWarning "$ROOT/scripts/doctor-perf.mjs" "$PWD" 2>&1 |
      sed 's/^./  &/'
  else
    echo
    warn "cannot report performance without node" "see the runtime section above."
  fi
fi

if [ "$stats" -eq 1 ]; then
  # Reads the recall logs and this project's index. Writes nothing, starts nothing: with no logs
  # it reports "not measured" rather than arming recall to produce some.
  if command -v node >/dev/null 2>&1; then
    echo
    node --disable-warning=ExperimentalWarning "$ROOT/scripts/doctor-perf.mjs" "$PWD" "$stats_arg" 2>&1 |
      sed 's/^./  &/'
  else
    echo
    warn "cannot report recall stats without node" "see the runtime section above."
  fi
fi

if [ "$hooks" -eq 1 ]; then
  # Reads the hook logs and hooks.json. Writes nothing and runs no hook: with no logs it reports
  # "not measured" rather than firing one to produce some.
  if command -v node >/dev/null 2>&1; then
    echo
    node --disable-warning=ExperimentalWarning "$ROOT/scripts/doctor-perf.mjs" "$PWD" "$hooks_arg" 2>&1 |
      sed 's/^./  &/'
  else
    echo
    warn "cannot report hook stats without node" "see the runtime section above."
  fi
fi

if [ "$actions" -eq 1 ]; then
  # Reads the actions logs only (#278).
  if command -v node >/dev/null 2>&1; then
    echo
    node --disable-warning=ExperimentalWarning "$ROOT/scripts/doctor-perf.mjs" "$PWD" "$actions_arg" 2>&1 |
      sed 's/^./  &/'
  else
    echo
    warn "cannot report action stats without node" "see the runtime section above."
  fi
fi

echo
if [ "$fails" -gt 0 ]; then
  # Not "semantic recall will not work": every failure here WAS a recall blocker until the auto
  # memory section landed, and an over-cap MEMORY.md breaks nothing about recall — the index is
  # built from the notes. This line is what people paste into issues, so it names no cause.
  echo "$fails failure(s), $warns warning(s) — see each FAIL above for what is broken and how to fix it."
elif [ "$warns" -gt 0 ]; then
  echo "no failures, $warns warning(s) — core memory works; see the warnings for what is degraded."
else
  echo "all checks passed."
fi
exit 0
