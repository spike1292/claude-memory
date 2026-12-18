---
description: Prune memory — archive old logs, dedup Insight notes (asks before deleting), refresh the search index
---

> **Paths.** Every shell snippet below assumes these two, set first:
> ```bash
> STATE="${CLAUDE_MEMORY_HOME:-$HOME/.claude-memory}"
> MEM="${CLAUDE_PLUGIN_ROOT:-}"; [ -f "$MEM/scripts/memory-semantic.mjs" ] || MEM="$(cat "$STATE/plugin-root")"
> ```
> `$MEM` is the plugin root, `$STATE` is machine-local state (indexes, models, logs, eval cases).

Keep the vault signal-dense. `<slug>` = the project key: normalised git remote of `pwd` (e.g. `gitlab.example.com-teamname-frontend`), NOT the checkout path — run `. "$MEM/hooks/lib/vault-env.sh"; project_key "$PWD"`. Vault root: `<vault>` = `. "$MEM/hooks/lib/vault-env.sh"; resolve_vault`. Best run at **end of session**, after the Stop-hook distiller's final pass.

0. **Take the carry-forward list first — before looking for anything new:**

   ```
   node "$MEM/scripts/memory-audit-checks.mjs" --deferred
   ```

   With `claude-memory` on PATH, `claude-memory audit <flags>` runs the same `memory-audit-checks.mjs`; else the `node` form.

   It prints every `/memory:health` finding whose disposition in `REFLECTIONS.md` still reads *deferred*. Those are items a previous audit judged real and handed to prune; work them before hunting fresh duplicates, and **close each one by editing its disposition row** — "applied", "declined" with a reason, or "deferred" narrowed to whatever genuinely remains. An unedited row stays open forever and the next prune re-reads it.

   Why this is step 0: a deferred item used to survive only if the next prune happened to rank it. Two pairs deferred on 2026-08-08 were still sitting there on 2026-08-14, because the 2026-08-08 prune merged three *different* pairs and nobody ever went back to the row. The ledger is the fix; skipping it puts the leak straight back.

   Run the full `memory-audit-checks.mjs` (no flag) if you want its same-folder Jaccard pairs as a starting point for step 2 — it clusters same-folder first, which is what step 2 requires anyway.

1. **Run the mechanical pass** (safe — it never merges, marks or deletes a note):

   ```
   node "$MEM/scripts/memory-prune.mjs" [--slug <slug>] [--dry-run]
   ```

   The same script is `claude-memory prune` in the npm CLI. It moves logs older than 90 days
   (`PRUNE_DAYS=N`) into `Logs/<slug>/Archive/`, refreshes the index, then prints one candidate pair
   per line, tab-separated: `dupe|cross-dupe  score  layer  note  layer  note`. `--dry-run` moves
   nothing and skips the index. Step 2 starts from the `dupe` lines.

2. **Dedup insights** (needs judgment). **Start from the `dupe` lines, not from titles.** For the
   card text beside each pair, or another threshold, run the scan itself:

   ```
   node "$MEM/scripts/memory-semantic.mjs" --dupes [--min 0.75] [--top 30]
   ```

   With `claude-memory` on PATH, `claude-memory semantic <flags>` runs the same scan; else the `node` form.

   It ranks same-folder pairs by embedding similarity in well under a second, and cross-folder pairs are excluded by construction. **Use it in preference to token overlap.** On 2026-08-14 the Jaccard scan in `memory-audit-checks.mjs` reported **0 pairs ≥0.45** across 987 notes while eleven real duplicates sat in them — notes that restate one idea in different words ("origin owns Cache-Control" / "cache-control at origin not CloudFront" / "cache-control source should follow the content source") share a concept but almost no vocabulary. That is the same keyword-vs-meaning gap that makes keyword search miss paraphrased questions. Keep the Jaccard list as a secondary signal; it still catches literal restatements cheaply.

   **Calibration is per-model — do not carry a threshold across models.** Run it with no `--min` and trust the profile default (`bge-m3` 0.75, `bge-small-en` 0.86, `e5-multi` 0.95). The number does not transfer **in either direction**: e5-multi packs similarities into a high narrow band, so bge-small-en's 0.86 returns **29,560 pairs** under it — noise that reads like a backlog. bge-m3's band sits low and wide, so e5-multi's 0.95 returned **0 pairs on a 74-note set holding 16 real duplicates** — a clean bill of health that was pure miscalibration (measured 2026-08-17; that is why the default is now 0.75). **High similarity is not proof** — under the old model `aws-cra1-login` and `aws-cra2-login` scored 0.890 and must never be merged: same shape, opposite content (two different AWS orgs). And a clean run is not proof either: two real duplicates in that same set scored **below 0.70** and were found only by reading. The scan proposes; you judge.

   Read the notes the scans name, not the folder: as in `/memory:health` step 1
   (`commands/health.md`), a full-corpus read is not the intended path.

   Then, for each candidate, find notes that describe the **same** lesson or that a later note supersedes.
   - **Cluster within each folder FIRST, then look across folders.** Cross-type pairs (a Mistake plus its matching Decision) are complementary by design and get kept — so if a greedy pass assigns a note to a cross-type cluster first and marks it consumed, it never gets compared against its real same-type twin and the duplicate survives the prune. That is precisely how `cloudfront-function-code-budgeting-with-esbuild` and `…-size-budgeting-with-esbuild` (Jaccard 0.67) slipped through on 2026-08-07 and were only caught by the next audit. Same-folder first, always.
   - Propose a concrete merge plan: which note survives, what content folds in, which become redundant.
   - **Do NOT delete anything without explicit confirmation** (vault rule). On confirmation, run the merge — do not hand-write one:

     ```bash
     node "$MEM/scripts/memory-merge.mjs" --dry-run <survivor> <redundant> [...]   # read what it would touch
     node "$MEM/scripts/memory-merge.mjs" <survivor> <redundant> [...]
     # many groups: --plan plan.json, holding [["survivor", "redundant", ...], ...]
     ```

     With `claude-memory` on PATH, `claude-memory merge <flags>` runs the same `memory-merge.mjs`; else the `node` form.

     It checks the whole plan first and changes nothing if any name is missing, ambiguous, used twice, or in a different folder from its survivor. Then it folds each redundant body into the survivor under a `**Merged <date> (<title>):**` line, unions the `_Also asked as:` aliases, points every `[[redundant]]` link in the vault at the survivor, drops the survivor's links to itself, and **moves** the redundant notes to `<vault>/.trash/pruned-<date>/` (auto mode refuses an `unlink` of a vault note). It exits 1 if any link to a moved note is left. It appends each `redundant → survivor` pair to `<vault>/.merge-redirects.jsonl`, which `/memory:eval` follows for `gold` and `owner`, so frozen case sets stay valid with no re-freeze. Same-folder only: a cross-folder restatement (step 3c) is merged by hand.

     With `gitAutoCommit` on and the vault its own repo root, the merge ends in one commit of exactly what it touched: the survivors, the edited linkers, the old path of each moved note and `.merge-redirects.jsonl`. Work staged before it stays staged and out of it; `.trash/` is never staged. If the commit fails, the merge still stands and stderr says `merge commit failed: <git's error>`: fix that, then commit those files by path. With auto-commit off, commit them yourself by path (`git -C <vault> add -- <files>` and `git rm --cached` the moved paths), never `git add -A`; `/memory:doctor` warns while a deleted note or a day-old untracked one is left uncommitted.
   - **Mark every pair you KEEP, in the same breath as deciding it** — do not leave it to memory:

     ```bash
     node "$MEM/scripts/memory-mark.mjs" <note-a> <note-b>
     ```

     With `claude-memory` on PATH, `claude-memory mark <flags>` runs the same `memory-mark.mjs`; else the `node` form.

     This writes `reconcile: manual` into both notes' frontmatter, which stops the distiller ever auto-folding a later restatement into them. It is not optional bookkeeping: **cross-linking two notes RAISES their similarity**, so an audit that correctly relates a kept pair pushes it toward the merge bar — `equivalence-testing-over-survival-testing` / `mutation-testing-proves-test-validity` moved 0.754 → 0.762 when the back-link was added, crossing 0.75. Without the mark the same four pairs are proposed every prune until one is accepted by mistake. Four correct keeps on 2026-08-22 went unmarked because this was an instruction rather than a command; run the command.
   - **Union the aliases on merge** (mandatory; `memory-merge.mjs` does it): before deleting a redundant note, fold every distinctive `_Also asked as:` paraphrase from it into the survivor's alias line. Dropping a deleted note's aliases silently shrinks retrieval coverage — a `/memory:eval` miss that looks like a vocabulary gap but is really merge-loss. Dedup near-identical phrasings; keep the union.

2b. **`--dupes` and `--clusters` are calibrated for bge-m3 as of 2026-08-17** (0.75 / 0.72), by the
   sweep below. They were **0.95 / 0.92**, copied from e5-multi and never measured, and at those
   values both scans reported nothing on a vault holding 16 real duplicates and 2 uncovered topics.
   If you change the model, redo this — and until you have, treat a clean run as unmeasured rather
   than as a clean vault.

   | `--dupes --min` | 0.95 | 0.90 | 0.86 | 0.84 | 0.80 | **0.75** |
   | --- | --- | --- | --- | --- | --- | --- |
   | pairs (74-note set) | 0 | 0 | 1 | 6 | 9 | **16** |

   Real duplicates occupied 0.75–0.869; the first coincidental pair appeared at 0.714.
   Since 2026-10-10 (#100) `--dupes` hides pairs where either note is `reconcile: manual`; the counts
   above were taken before that filter, so a recalibration sweep reads lower on a marked vault.
   `--clusters` returned 0 topics at ≥0.76 and 2 real ones at **0.72**. Recalibrating is exactly
   this: sweep, then read the boundary pairs and find where real duplicates stop and coincidence
   starts. Note the tail — 2 real duplicates fell below 0.70 and no threshold would have surfaced
   them, so the sweep bounds the scan's reach, it does not eliminate reading.

3. **Refresh the index again after any merge** so retrieval reflects the pruned state — step 1's refresh ran before the merges: `node "$MEM/scripts/memory-semantic.mjs" --index` (incremental: re-embeds only notes whose CONTENT changed — a moved mtime costs one read and a hash — and drops rows for deleted notes, so it is seconds after a prune). **Run it here even though a SessionStart hook also refreshes it** — that hook fires at the *start* of the next session, and until then retrieval would keep answering with notes this prune just deleted. (Routine freshness after *new* notes is automatic — the distiller re-indexes at SessionEnd; this step matters mainly for **deletions**.)
   - Verify: query a deleted note's title — it should no longer surface.

3b. **Check for consolidation gaps** (occasionally — not every prune):

   ```
   node "$MEM/scripts/memory-semantic.mjs" --clusters
   ```

   Dedup asks "are these two notes the same?"; this asks the opposite question — **"are these twenty notes one topic that nothing summarises?"** It clusters across folders (a topic is normally a Pattern + a Mistake + a Decision) and reports clusters with no `permanent/` note as central to them as their own typical member. That is the `staging → promotion` step of the knowledge lifecycle, which has otherwise never happened: **965 Insights against 5 `permanent/` notes.** Two clusters found this way — 9 notes on cache-policy quota, 6 on Cache-Control ownership — had each sat unnoticed for weeks.

   **It finds where a note is missing; it does not write one.** Writing a synthesis note asserts a claim no single note makes, which is exactly where the distiller has confabulated before. Run `/memory:synthesize` to draft it — it writes into `Staging/<slug>/`, never into `permanent/` — then `/memory:adopt` to promote the draft past a held-out eval gate (#87/#96). `--propose --top 8` does the same cluster-finding as `--clusters` but writes the staged skeletons directly, if you would rather queue candidates than draft them here.

3c. **Cross-folder duplicates** (the case same-folder dedup is built to miss, on purpose — #96): run `node "$MEM/scripts/memory-semantic.mjs" --cross-dupes` after the index refresh.

   Within each topic cluster from 3b, this looks for members in DIFFERENT folders that are near-duplicates rather than complementary — the same lesson restated as a Pattern in one place and a Mistake in another, which same-folder-first dedup (step 2) is built to never compare against each other. It reuses raw cosine within the cluster, not `dupeScore()` — `dupeScore()` scoring 0 across folders is correct for step 2's merge predicate, and this is a different question asked only inside a cluster that already looks like one topic.

   **Never auto-merge across folders** — a Pattern and its matching Mistake are the *intended* shape, and only a human can tell that case apart from two notes restating one lesson. For a genuine restatement: pick a survivor, fold the rest in as step 2 does, then mark every note in the decision (kept as duplicates *or* kept as intentionally complementary) with `node "$MEM/scripts/memory-mark.mjs" <note-a> <note-b> [...]` — the same reasoning as step 2's mark call: an unmarked keep is proposed again next prune, and cross-linking notes to explain the decision raises their similarity further.

4. Report: N logs archived, M duplicates merged, index refreshed (K notes across Insights+Memory), and anything left for manual review.

Occasionally (every few prunes) run `/memory:eval` afterwards to catch retrieval regressions — if recall@5 drops, add paraphrase aliases to the notes that missed.
