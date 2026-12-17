---
description: Retrieval-eval — measure whether memory actually surfaces the right notes for realistic questions (recall@k, MRR)
---

> **Paths.** Every shell snippet below assumes these two, set first:
> ```bash
> STATE="${CLAUDE_MEMORY_HOME:-$HOME/.claude-memory}"
> MEM="${CLAUDE_PLUGIN_ROOT:-}"; [ -f "$MEM/scripts/memory-semantic.mjs" ] || MEM="$(cat "$STATE/plugin-root")"
> ```
> `$MEM` is the plugin root, `$STATE` is machine-local state (indexes, models, logs, eval cases).

Check that the memory can be *found*, not just that it exists. `<slug>` = the project key: normalised git remote of `pwd` (e.g. `gitlab.example.com-teamname-frontend`), NOT the checkout path — run `. "$MEM/hooks/lib/vault-env.sh"; project_key "$PWD"`. Vault root: `<vault>` = `. "$MEM/hooks/lib/vault-env.sh"; resolve_vault`. Prompt-driven; makes no changes on its own.

0. **Two instruments, and they answer different questions.**

   **The generated benchmark** is reproducible anywhere — gold known by construction, no judgement
   calls, and the note set cannot move under you:

   ```
   node "$MEM/scripts/memory-synth-vault.mjs" --out /tmp/bench --notes 300 --seed 7
   node "$MEM/scripts/memory-semantic.mjs" --vault /tmp/bench --slug bench --index --rebuild
   node "$MEM/scripts/memory-eval.mjs" --vault /tmp/bench --slug bench --run --cases /tmp/bench/cases-paraphrase.jsonl
   ```

   With `claude-memory` on PATH, `claude-memory eval <flags>` runs the same `memory-eval.mjs`; else the `node` form.

   Use it as a **tripwire**: its English set is at its ceiling (bge-m3 scores 100%), so it detects
   breakage — a wrong pooling mode took the real vault from @5 67.9% to 25.0% and would collapse
   this — but it cannot show an improvement. Its Dutch set does discriminate between models.

   **The real-vault case sets** are the instrument for small deltas — and the note set moves, which
   is the trap: the same 28 questions scored @1 32.1% and then 28.6% an hour apart with no retrieval
   change, because a note had been added. Before believing a delta of one or two cases, check
   whether notes were written between the runs.

   **Use the versioned case set — do not write fresh questions.**

   ```
   node "$MEM/scripts/memory-eval.mjs" --run --mode semantic
   node "$MEM/scripts/memory-eval.mjs" --run --mode lexical
   ```

   ⚠ **Do not pass `--cases` here.** Without it the script resolves
   `$STATE/eval/eval-cases-<slug>-<style>.jsonl`, scoped to THIS project. `$STATE` is machine-local
   and shared, so a case-set name with no slug in it belongs to whichever project authored one
   first (#97). If this project has no case set yet, author one with `--author` — do not borrow.

   ⚠ `--mode lexical` is a **whole-note** keyword baseline for the semantic arm. It is NOT the
   recall hook: that one scores only the `(card)` chunk, and on the bench vault's own cases the two
   disagree wildly (gold at rank 1 for 50%/25% here against `keywordArm`'s 100%/100%, 2026-08-19).
   A number from here says nothing about `MIN_SCORE` — see its comment in `hooks/lib/memory-recall.mjs`.

   **No retrieval change ships without before/after numbers on the same cases.** Every previous run of this command hand-wrote its questions, so the reported movement measured the question set as much as the retrieval — "0.60 → 1.00" compared two different sets, written by someone who knew the vault and knew what had just been fixed. The versioned set measured **46.4%** where the hand-written one said 94%.

   **Where the questions come from matters more than how many there are.** `--mine <dir>[,<dir>…]`
   reads Claude Code transcript folders (`~/.claude/projects/<cwd-slug>/`) and emits candidate
   questions as `{q}` JSONL with no gold note. Those prompts were typed before any tuning run, in
   the words actually used, so they cannot have been shaped to fit a result — which is what a
   held-out set needs and an authored paraphrase cannot give (#87). Pass every folder belonging to
   the project in one comma-separated call so deduplication spans them. Assign gold notes by hand,
   then pipe to `--author`. **Read what you mined before you keep it**: transcripts contain
   whatever was pasted into a session, including credentials — one mining run here surfaced a
   1Password item id. Case sets stay machine-local and gitignored for this reason.

   **Two kinds of set, and the difference is mechanical.** `--kind tuning` (the default, and what
   every existing set is) may be fitted to. `--kind held-out` resolves its own file
   `$STATE/eval/eval-cases-<slug>-<style>-heldout.jsonl` and is **off-limits to tuning**: not for
   threshold selection, not for fusion-weight sweeps, not consulted while iterating. Every report and
   `--json` envelope echoes the kind — a number whose set kind is unknown is not printable. The kind
   is read off the resolved **filename**, so `--kind` decides which file the default resolves to and
   does not get to assert what an explicit `--cases` path is. Freeze a
   held-out set once it is authored:

   ```
   node "$MEM/scripts/memory-eval.mjs" --kind held-out --freeze
   ```

   That writes a `.sha256` sidecar and prints the hash. Quote the hash wherever you quote a number
   from the set; the questions stay machine-local. `--run` refuses a frozen set that no longer
   matches, and `--author` refuses to overwrite one without `--force`, so "it was not edited to fit
   the result" is enforced rather than promised. Editing a frozen set on purpose is
   `--author --force` followed by `--freeze --force`; the old hash stops being valid at that point.
   `--style` may not end in `heldout`, since that would build a tuning path the reader would read
   as held out, and `--generate` refuses `--kind held-out` outright: it extracts sentences the notes
   already contain, so generating one would put an inflated number behind a held-out label and a
   publishable hash. Every run prints `frozen:` — the hash, or `no` — because deleting a sidecar
   un-freezes a set silently and a consumer has to see that verification did not happen.
   A note `memory-merge.mjs` folded away is followed to its survivor through
   `<vault>/.merge-redirects.jsonl` when `--run` reads a `gold` or `owner` name, so a prune never
   needs a re-freeze: the redirected note is the same lesson, now in the survivor. A pairwise case
   whose owner and gold were merged into one note is unscorable.

   **`--min-rank1 <percent>` turns a report into a gate** — below the floor the process exits
   non-zero, so CI or a tuning loop fails instead of printing a regression nobody reads. Under a
   floor the gate **fails closed**: a case that could not be scored at all blocks the run and is named
   in the output. It still counts as a miss in `recall@k` — an instrument that broke may never
   flatter the number — so read the block and the count, not the percentage. Unscorable means: no
   results, a non-finite score, a window that ties end to end (a `--mode lexical` question sharing
   no token with any note scores every candidate 0, and the "ranking" is directory arrival order),
   a case naming no gold note, or one whose gold notes have *all* gone from the vault. One surviving
   gold member is enough, since `gold` is a disjunction. A set with no recall cases at all gets no
   floor, rather than failing on a zero nobody measured. Soft rather than strict-improvement, and
   why, in [docs/decisions/2026-09-04-eval-gate.md](../docs/decisions/2026-09-04-eval-gate.md).

   **Pairwise cases are cheap headroom on a small set.** A case may carry
   `{"q":…,"gold":["loser"],"owner":"rightful-note"}`; the runner asserts the owner *outranks* the
   named note, and the owner must be found — a question that matches nothing fails rather than
   passing vacuously. These are scored apart from `recall@k`, where the inverted `gold` would count
   as a miss by design, and they fail the run with or without `--min-rank1`.

   **Two typed cases report on their own line and never gate the run.** `"type":"supersede"` is a
   pairwise case whose owner is the newer note and whose `gold` is the note it superseded.
   `"type":"abstain"` with `"gold":[]` is a question the vault cannot answer; it passes only if the
   recall hook's own gate injects nothing, so it is scored in semantic mode only and is skipped
   under `--mode lexical` (`abstain.skipped` in `--json`). The synthetic vault writes both as `cases-supersede.jsonl` and
   `cases-abstain.jsonl`.

   **Injection precision and false injection (#226).** In semantic mode the run also reports what
   the recall hook would *inject*, through its own gate, cap and character budget: **precision** is
   the share of injected notes that are in `gold`, averaged over cases that inject anything;
   **false injection** is how many abstain cases inject anything. `injection` in `--json`. A case
   may name `"file":"src/x.ts"` instead of `"q"`: it is scored on the query a file-scoped recall
   would send — the path segments and the nearest `package.json` name, relative to the repo.

   To see the exact brief for one input, byte for byte, without arming recall or logging:
   `node "$MEM/hooks/memory-recall.mjs" --preview [--cwd <repo>] "<prompt>"` or
   `… --preview --file <path>`. stdout is what the hook injects; stderr is its decision.

   Author *new* cases only to extend coverage, never to re-run an old comparison: write `{"q":…,"gold":["note-name"]}` lines and pipe them to `--author`, which fails if a gold note does not exist. Steps 1-2 below describe how to write good questions; they now feed `--author`, not a throwaway list.

   ⚠ `--generate` produces **extracted sentences**, not paraphrases — BM25 scored 97.5% recall@1 on them (2026-08-15, real-vault generated set; the lexical arm has since moved to the shared tokeniser, which cost 5 points of recall@1 on `cases-paraphrase` — 55.0% to 50.0% on the seed-7 synthetic bench vault — and left `cases-keyword` unchanged at 25.0%). Useful as an index-coverage check; useless as a paraphrase test.

0b. **Building a held-out set WITH the user — the labelling loop.**

   This is the one part of this command that is not the agent's to do alone. Follow it literally.

   **Never author both halves.** If the agent writes the questions *and* picks the gold notes, the
   set is fitted to what the agent already knows, which is the failure #87 exists to prevent. The
   agent mines and filters; the user decides which questions count and which note answers each one.

   1. **Mine.** Find every transcript folder belonging to this project — Claude Code names them
      after the cwd, so one project usually has several, including old ones under a previous home
      directory. Pass them all in one comma-separated `--mine` call so deduplication spans them.

   2. **Filter before showing anything.** Most candidates are instructions ("do 1", "open a PR"),
      not questions. Drop them. Keep only prompts that a future session would plausibly ask *and*
      that some note in this vault could answer. Roughly one in three survives.

   3. **Read every survivor for secrets before it reaches the screen.** Transcripts contain whatever
      was pasted into a session. One mining run here surfaced a 1Password item id. A candidate
      carrying a token, a key, a customer name or an internal hostname is dropped, not redacted.

   4. **Present in batches of about ten.** For each: the question, and the note the agent believes
      answers it, with one line on why. Ask the user to keep, drop, or name a different note. Do not
      proceed to the next batch until the current one is answered.

   5. **Write and freeze.** Pipe the kept cases to `--author --kind held-out`, then `--freeze`.
      Report the case count and the sha256. Quote that hash wherever a number from this set is
      quoted; the questions stay machine-local.

   6. **Say what it is worth.** With `n` cases, one case is `100/n` points of recall@k. Say that
      number out loud, so nobody reads a two-case swing as a result.

   `/memory:doctor` reports whether this project has a held-out set and whether it is frozen, which
   is where a user finds out the gap exists.

1. **Build a question set.** From notes under `Memory/<slug>/` and `Insights/<slug>/`, derive ~15–20 natural-language questions a future session would realistically ask — phrased in the user's words, deliberately **paraphrased**, NOT copied from note titles (paraphrase is what stresses retrieval). For each, record the note(s) that are the correct answer = the gold set.

2. **Retrieve through both channels — they fail differently.** Run each question through:
   - `claude-memory search "..." -k 5` when installed, else `node "$MEM/scripts/memory-semantic.mjs" --query "..." -k 5` — a vector arm plus a BM25 arm, rank-fused: the vectors bridge "firewall"→`WAF` or "short outage"→`cutover`, the BM25 arm catches exact identifiers (ticket keys, `--parallel=2`, file paths).
   - the `MEMORY.md` MOC hooks, which are auto-loaded and therefore have 100% L1 coverage by construction — a note reachable from its hook is not truly lost, whatever search returns.

   ⚠ **Scoping the semantic tool by layer is REFUTED** (measured 2026-08-15: EN @5 67.9% →
   53.6%). Filtering the note set instead of re-ranking it deletes gold answers living in Insights
   from the window rather than out-ranking them; the `--layer` flag that did it was removed on
   2026-08-19. A layer *quota*
   (`MEMORY_FUSE_RESERVE`) was also tried and refuted: at k=5 it changes nothing, because the top-5
   already contains a Memory note — just not the right one. The misses are the gold note losing to a
   similar SIBLING, which no layer rule can reach.

3. **Report the model and the fetch window with every number.** Every semantic figure is
   model-dependent, and a rank-window change (fusion weight, quotas) is invisible if the harness
   fetches wider than a session reads — promoted items sort to the bottom, so scoring @5 from a k=10
   fetch shows nothing at @5. `memory-eval.mjs` prints the model; pass `--fetch-k 5` to measure what
   a session actually receives.

   **Score** at @5:
   - **recall@k** per channel — fraction of questions whose gold note is returned.
   - **MRR** — mean of 1/(rank of first gold hit), 0 if absent.
   - List the **concrete misses**: questions where the right note ranked low or was absent.

4. **Diagnose each miss — but check the note's own alias line before concluding anything.** Two diagnoses have already been wrong here (2026-08-14): "the note lacks aliases" when it contained the failing phrasing verbatim, and "scoping fixes it" when scoping had only been tested with near-verbatim alias phrases. A miss is one of: **corpus competition** (gold is matched but buried — confirm with a deep `-k 40` run before treating it as a vocabulary problem), **vocabulary gap** (aliases written in the *note's* jargon rather than an outsider's words — the fix is outsider phrasing, not more phrasings), **MOC hook too vague**, or **a genuine gap** to capture later. Run the deep-`k` check first; it distinguishes the top two, which need opposite fixes.

5. **Report** the two numbers, the miss list with fixes, and a one-line verdict — is the memory retrievable? Offer to apply the MOC/keyword fixes; editing note bodies needs confirmation.
