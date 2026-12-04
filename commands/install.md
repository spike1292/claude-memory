---
description: Install the local embedding runtime and set up machine-local state. Idempotent — safe to re-run.
---

Semantic recall needs a local ONNX runtime that Claude Code's plugin install cannot fully set up on
its own: it runs `npm ci` from the lockfile but **skips lifecycle scripts**, and `onnxruntime-node`
downloads its native binary in a postinstall. So the package directory can exist while the runtime
is unusable. This command closes that gap and never leaves the machine — the weights run locally, so
private notes are never sent anywhere.

Run each step, report pass/fail per step, and stop at the first hard failure.

```bash
STATE="${CLAUDE_MEMORY_HOME:-$HOME/.claude-memory}"
MEM="${CLAUDE_PLUGIN_ROOT:-}"; [ -f "$MEM/scripts/memory-semantic.mjs" ] || MEM="$(cat "$STATE/plugin-root")"
```

1. **Migrate state from the pre-plugin layout**, if this machine ran the `~/.claude` version.
   Move, do not copy — two copies of an index drift apart silently. Skip any that are absent.
   ```bash
   mkdir -p "$STATE"/{db,models,logs,run,eval}
   [ -d "$HOME/.claude/data" ] && {
     mv -n "$HOME/.claude/data"/semantic-*.db      "$STATE/db/"   2>/dev/null
     mv -n "$HOME/.claude/data"/eval-cases-*.jsonl "$STATE/eval/" 2>/dev/null
     mv -n "$HOME/.claude/data"/recall-*.jsonl     "$STATE/logs/" 2>/dev/null
   }; ls "$STATE/db" | head
   ```
   Migrating rather than re-indexing matters: a full re-embed of a large vault takes minutes, and the
   existing indexes are byte-for-byte valid.

   Move any previously-downloaded model weights too — this is ~700 MB you do not want to fetch twice.
   transformers.js keeps them under `<cache>/<org>/<model>/`, so the layout carries over unchanged:
   ```bash
   for c in "$HOME/.claude/node_modules/@huggingface/transformers/.cache" \
            "$MEM/node_modules/@huggingface/transformers/.cache"; do
     [ -d "$c" ] && mv -n "$c"/* "$STATE/models/" 2>/dev/null && rmdir "$c" 2>/dev/null
   done; du -sh "$STATE/models" 2>/dev/null
   ```

2. **Install dependencies.** On a re-run `node_modules` is the symlink step 4 made. Unlink it
   first: npm removes it by recursing through the link, which empties the shared copy.
   ```bash
   cd "$MEM" && { [ -L node_modules ] && rm node_modules; npm ci --no-audit --no-fund; }
   ```
   If `npm ci` fails because the lockfile is out of sync, use `npm install` and report that the
   lockfile needs regenerating.

3. **Force the skipped postinstall.** This is the step the auto-install misses.
   ```bash
   cd "$MEM" && npm rebuild onnxruntime-node
   ```
   Then prove the native binding actually loads — a present directory is not evidence:
   ```bash
   cd "$MEM" && node -e "await import('onnxruntime-node'); console.log('onnxruntime ok')" --input-type=module
   ```

4. **Run setup.** Ask the user for the vault path — it is theirs, not a guess to make. Omit
   `--vault` only if `config.json` already names it or it really is `~/Documents/ClaudeVault`.
   ```bash
   node "$MEM/scripts/memory-setup.mjs" --vault /absolute/path/to/vault
   ```
   The same script is `claude-memory setup` in the npm CLI. It prints one line per step and exits
   non-zero at the first failure:

   - **node** — must be ≥ 22.5 for the built-in `node:sqlite`.
   - **state** — `$STATE/{db,models,logs,run,eval}`. Nothing mutable lives in the plugin, whose
     version-pinned cache dir is replaced on update.
   - **config** — adds `vault` (and `model` with `--model`) to `$STATE/config.json`, keeping every
     other key. A key already set to another value fails unless `--force`. Configuration belongs
     here rather than in `settings.json`'s `env` block: a value written there mid-session does not
     reach that session's hooks.
   - **vault** — the resolved vault (env → config → default) must exist; a `--vault` path is created.
   - **share** — inside a plugin cache, `share-modules.mjs` points every installed version at one
     `node_modules` in `$STATE` (six versions measured 2.2 GB on 2026-08-18). Skipped elsewhere.
   - **slim** — `slim-install.mjs` drops ~320 MB this plugin never executes. It fails safe: a
     failure only means a 380 MB install.
   - **model** — `memory-semantic.mjs --check-embedding`, the one step that fetches the weights
     (~560 MB for `Xenova/bge-m3`, into `$STATE/models`) and proves the vector is stable.
   - **index** — `memory-semantic.mjs --index` for this project.

   Report the `du -sh "$STATE/models"` size. If it is empty but the model step passed, the cache
   redirect is broken — say so loudly.

   > Do **not** warm the model with `node --test scripts/lib/memory-semantic.test.mjs`: it covers
   > the scoring maths only, downloads nothing, and passes while `$STATE/models` stays empty.

5. **Optionally arm per-prompt recall** by setting `"recall": true`. It ships inert, because
   injecting into every prompt changes how every session reads. Mention it; do not enable it unasked.

6. **Finish with `/memory:doctor`** and report its output verbatim.
