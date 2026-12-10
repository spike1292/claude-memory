#!/bin/sh
# Vault post-commit hook: pull --rebase, then push. Install: README, "Pushing a git-backed vault".
# Every git error goes to $CLAUDE_MEMORY_HOME/logs/vault-sync.log with a timestamp. A pull that dies
# halfway leaves .git/rebase-merge/ holding only `autostash`; every later pull and `rebase --abort`
# then fail, so that folder is cleared first (autostash kept under refs/keep/).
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

for name in rebase-merge rebase-apply; do
  dir=$(git rev-parse --git-path "$name") || continue
  [ -d "$dir" ] && [ ! -e "$dir/head-name" ] || continue
  if [ -s "$dir/autostash" ]; then
    sha=$(cat "$dir/autostash")
    ref="refs/keep/autostash-$(date +%F-%H%M%S)"
    if git cat-file -e "$sha^{commit}" 2>/dev/null && run git update-ref "$ref" "$sha"; then
      log "stale $dir: autostash $sha saved as $ref"
    else
      log "stale $dir: autostash $sha could not be saved"
    fi
  fi
  rm -rf "$dir" && log "cleared stale $dir (no head-name, so no rebase was running)"
done

branch=$(git branch --show-current)
run git pull -q --rebase --autostash origin "$branch" || run git rebase --abort
if [ -n "$(git ls-files -u)" ]; then
  log "not pushing: unmerged paths after the pull (autostash conflict); fix by hand in $(pwd)"
  exit 1
fi
run git push -q origin HEAD
