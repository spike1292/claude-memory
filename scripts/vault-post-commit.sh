#!/bin/sh
# Vault post-commit hook: pull --rebase, then push. Install: README, "Pushing a git-backed vault".
# Every git error goes to $CLAUDE_MEMORY_HOME/logs/vault-sync.log with a timestamp. A pull that dies
# halfway can leave .git/rebase-merge/ holding only `autostash`; the failed-pull path saves and
# clears that state so later pulls can run.
[ -n "$VAULT_SYNC_FG" ] || { VAULT_SYNC_FG=1 "$0" "$@" >/dev/null 2>&1 & exit 0; }

LOG="${CLAUDE_MEMORY_HOME:-$HOME/.claude-memory}/logs/vault-sync.log"
mkdir -p "$(dirname "$LOG")" 2>/dev/null
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >>"$LOG" 2>/dev/null; }
# Runs a command, logs its stderr and a non-zero exit; stdout is dropped.
run() {
  err=$("$@" 2>&1 >/dev/null)
  rc=$?
  [ -z "$err" ] || log "$*: $err"
  [ "$rc" -eq 0 ] || log "failed (exit $rc): $*"
  return "$rc"
}

# Same lock as the 5-minute sync timers (launchd, systemd): a held lock means a pull is running and
# our `rebase --abort` would kill it. No flock on PATH: run unlocked, as before.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$(git rev-parse --git-path vault-sync.lock)"
  flock -n 9 || { log "skipped: .git/vault-sync.lock is held by another sync"; exit 0; }
fi

rm_dir=$(git rev-parse --git-path rebase-merge)
ra_dir=$(git rev-parse --git-path rebase-apply)
# The pre-pull check never deletes rebase state: a live rebase can look stale for a moment. After a
# failed pull, only an autostash-only folder the pull just made is cleared; other state stays for
# /memory:doctor to report and explain how to clear by hand.
if [ -d "$rm_dir" ] || [ -d "$ra_dir" ]; then
  log "rebase state found, not syncing; run /memory:doctor ($rm_dir / $ra_dir)"
  exit 0
fi

branch=$(git branch --show-current)
[ -n "$branch" ] || { log "detached HEAD, not syncing"; exit 0; }
# ponytail: after a failed pull any rebase folder is taken for ours, so a manual rebase started
# during the pull gets aborted too. The vault is not rebased by hand; add a marker check if it is.
if ! run git pull -q --rebase --autostash origin "$branch"; then
  if [ -d "$rm_dir" ] && [ ! -f "$rm_dir/head-name" ] && [ -f "$rm_dir/autostash" ]; then
    stash=$(cat "$rm_dir/autostash")
    ref="refs/keep/autostash-$(date '+%Y%m%d%H%M%S')"
    if ! git rev-parse --verify -q "$stash^{commit}" >/dev/null 2>&1; then
      log "invalid autostash in incomplete rebase state; keeping $rm_dir"
    elif run git update-ref "$ref" "$stash" ""; then
      rm -rf "$rm_dir"
      log "cleared incomplete rebase state; saved autostash as $ref"
    fi
  elif [ -d "$rm_dir" ] || [ -d "$ra_dir" ]; then
    run git rebase --abort
  fi
fi
if ! unmerged=$(git ls-files -u 2>&1); then
  log "not pushing: git ls-files -u failed: $unmerged"
  exit 1
fi
if [ -n "$unmerged" ]; then
  log "not pushing: unmerged paths after the pull (autostash conflict); fix by hand in $(pwd)"
  exit 1
fi
run git push -q origin HEAD
