# The distiller has a write budget

**Date:** 2026-12-11 · **Status:** shipped (#268)

## Decision

- **At most `distillMaxNew` new notes per session** (default 3; `config.json` or
  `MEMORY_DISTILL_MAX_NEW`; 0 means merge only). Candidates are sorted by confidence (high,
  medium, unstated, low; the extractor's order breaks ties) and each still goes through the dedup
  arms first, so a merge into an existing note never counts against the budget. The rest are
  dropped and counted as `capped` on the worker line.
- **`_Also asked as:` keeps the newest 8 phrasings.** `capAliases()` runs on every path that
  writes the line (new note, merge, reversal), so an older note with more is trimmed on its next
  write and never rewritten otherwise.
- **A small fixed denylist** (`HARNESS_ENFORCED`) skips lessons the harness already enforces by
  blocking the action, such as a chained or foreground `sleep`. Counted as `skipped`.
- The similarity check before a write is the existing one: `index.dupe` at `PROFILE.dupeMin`, then
  this run's notes, then the slug arm when the daemon is silent. A merge adds at most one dated
  `**Also seen**` line per note per day. No new threshold.

## Measurement

Replay of every logged extract answer in `$CLAUDE_MEMORY_HOME/logs/distill-*.jsonl`
(2026-11-27 to 2026-12-11, 102 sessions, all projects) through `distill()` into a scratch vault per
code version, `fakeIndex()` (so the slug arm decides every dedup), sessions in log order:

| Code | New notes | Merged | Capped | Skipped |
| --- | --- | --- | --- | --- |
| `main` (acf99ee) | 551 | 74 | — | — |
| this change, N = 3 | 265 | 40 | 328 | 2 |

52% fewer new notes. Merges fall too: some of `main`'s merges were into notes that only existed
because an earlier session had written past the budget.

Not measured: the embedding arm. In production it merges more candidates than the slug arm, and
those never count against the budget, so the live reduction is probably somewhat lower than 52%.

## Rejected

- **A second, stricter similarity threshold just for the budget.** `dupeMin` is per-model and was
  set by `--dupe-eval`; a second number would need its own case set, and the issue asked for the
  search recall already uses.
- **Ranking by the dupe score** (least similar first). Only the embedding arm has a score, so a
  silent daemon would leave the cap with no order.
