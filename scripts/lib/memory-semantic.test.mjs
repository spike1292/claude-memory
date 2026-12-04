// Tests for scripts/lib/memory-semantic.mjs.
// Run: node --test scripts/lib/memory-semantic.test.mjs
//
// The scoring maths and chunking only. The DB, the embedding pipeline and the CLI live in
// scripts/memory-semantic.mjs and are exercised by running it.
//
// NO retrieval number ships from here: recall/MRR come from memory-eval.mjs against a fixed case
// set. These assertions pin SHAPE (chunk boundaries, fusion order, vector width), which is what
// silently broke twice — mean-vs-cls pooling and a padded batch both produced confident, wrong
// rankings without erroring.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as paths from '../../hooks/lib/paths.mjs';
import {
  MAX_CHARS,
  MODELS,
  centroid,
  chunkNote,
  clusterNotes,
  contentHash,
  cosine,
  fuseRRF,
  buildBundle,
  buildLexDocs,
  searchIn,
  mergeProjectRows,
  DIM,
  evictableSockets,
  mtimeCache,
  singleFlight,
  fuseReserved,
  samefolderPairs,
  reportPairs,
  bestDupe,
  dupeScore,
  pairKey,
  sweepDupes,
  socketIsLive,
  stripFrontmatter,
  consolidationGaps,
  mistakesFirst,
  crossFolderPairs,
  vaultSources,
  indexInput,
  parseArgs,
  VALUE_FLAGS,
} from './memory-semantic.mjs';
import { CARD, bm25, lexTokens } from './lexical.mjs';

/** @typedef {import('./memory-semantic.mjs').LexDoc} LexDoc */

test('the dedup sweep counts what it claims to count', () => {
  // This produces the ONE number the predicate is judged by. Every column stays plausible-looking
  // when a denominator is wrong, so it is asserted rather than eyeballed.
  const dupes = new Set([pairKey('a', 'b'), pairKey('c', 'd'), pairKey('e', 'f')]);
  const keeps = new Set([pairKey('g', 'h')]);

  // Fires on one real duplicate, one adjudicated keep, and one pair nobody has judged.
  const r = sweepDupes(
    [
      { a: 'b', b: 'a' },
      { a: 'g', b: 'h' },
      { a: 'x', b: 'y' },
    ],
    dupes,
    keeps,
  );
  assert.deepEqual(r, { fires: 3, caught: 1, missed: 2, falses: 2, keepsProposed: 1 });

  // Pair order must not decide the verdict: a truth file is hand-written and the audit prints its
  // pairs in score order, so the two disagree about which note comes first as a matter of course.
  assert.equal(pairKey('a', 'b'), pairKey('b', 'a'));

  // A bar that fires on nothing is the shipped body arm's result, and it must read as 0 caught
  // rather than as a clean run.
  assert.deepEqual(sweepDupes([], dupes, keeps), {
    fires: 0,
    caught: 0,
    missed: 3,
    falses: 0,
    keepsProposed: 0,
  });

  // A duplicate reported twice is one finding, not two — otherwise `false` could go negative.
  const dup = sweepDupes(
    [
      { a: 'a', b: 'b' },
      { a: 'b', b: 'a' },
    ],
    dupes,
    keeps,
  );
  assert.deepEqual(dup, { fires: 1, caught: 1, missed: 2, falses: 0, keepsProposed: 0 });
});

test('the dedup predicate is one predicate', () => {
  // The write-time reconcile and the --dupes audit MUST agree on what a duplicate is. They did not
  // before: the writer scored word overlap and the audit scored embeddings, so the audit could not
  // serve as the writer's acceptance check and an arm catching 0 of 25 survived five days of daily
  // evidence. This test is that agreement, asserted as a round trip rather than at each end.
  const near = new Float32Array([0.6, 0.8]);
  const mid = new Float32Array([0.66, 0.75]); // ~0.996 with `near`
  const far = new Float32Array([-0.8, 0.6]);
  const items = [
    { note: 'a', layer: 'Patterns', vec: near },
    { note: 'b', layer: 'Patterns', vec: mid },
    { note: 'c', layer: 'Patterns', vec: far },
    { note: 'd', layer: 'Decisions', vec: near },
  ];

  // Cross-layer scores ZERO, never a cosine: a Pattern and a Mistake on one topic are
  // complementary by design. Returning the real cosine and filtering elsewhere would let a caller
  // that forgot the filter merge across folders while still looking correct.
  assert.equal(dupeScore(items[0], items[3]), 0, 'cross-layer pairs are not duplicates');
  assert.ok(dupeScore(items[0], items[1]) > 0.99);

  const hit = bestDupe(items, { layer: 'Patterns', vec: near }, 0.9);
  assert.ok(hit, 'the near twin is over the bar');
  assert.equal(hit.note, 'a', 'top-1 is the BEST match, not the first over the bar');

  assert.equal(
    bestDupe(items, { layer: 'Patterns', vec: far }, 0.9)?.note,
    'c',
    'a candidate matching only the far note still finds it when it clears the bar',
  );
  assert.equal(
    bestDupe(items, { layer: 'Mistakes', vec: near }, 0.9),
    null,
    'a layer with no notes has no duplicate, however close the vectors',
  );
  assert.equal(bestDupe([], { layer: 'Patterns', vec: near }, 0.9), null);

  // The round trip: every pair the audit fires on must be a pair the writer would have merged, and
  // nothing else. Two tests pinning one end each would both stay green while the ends drifted.
  for (const bar of [0.5, 0.9, 0.99]) {
    const fromAudit = new Set(samefolderPairs(items, bar).map((p) => [p.a, p.b].sort().join('/')));
    /** @type {Set<string>} */
    const fromWriter = new Set();
    for (const cand of items) {
      const others = items.filter((x) => x.note !== cand.note);
      const best = bestDupe(others, cand, bar);
      if (best) fromWriter.add([best.note, cand.note].sort().join('/'));
    }
    for (const pair of fromWriter)
      assert.ok(fromAudit.has(pair), `writer would merge ${pair} at ${bar}, audit does not see it`);
  }
});

test('reportPairs: a pair with either end marked reconcile: manual is neither shown nor counted', () => {
  const near = new Float32Array([0.6, 0.8]);
  const items = ['a', 'b', 'c', 'd'].map((note) => ({ note, layer: 'Patterns', vec: near }));
  const asked = /** @type {string[]} */ ([]);
  const pairs = reportPairs(items, 0.9, (note) => (asked.push(note), note === 'c'));
  assert.deepEqual(
    pairs.map((p) => pairKey(p.a, p.b)),
    [pairKey('a', 'b'), pairKey('a', 'd'), pairKey('b', 'd')],
  );
  assert.deepEqual([...asked].sort(), ['a', 'b', 'c', 'd'], 'each note is read once, not per pair');
  assert.equal(reportPairs(items, 0.9, () => false).length, 6, 'unmarked: every same-folder pair');
});

test('consolidationGaps: --clusters and --propose (#96) share one computation', () => {
  const c1 = new Float32Array([1, 0]),
    c2 = new Float32Array([0.99, 0.141]),
    c3 = new Float32Array([0.97, 0.24]);
  const topic = [
    { note: 'a', layer: 'Patterns', vec: c1 },
    { note: 'b', layer: 'Mistakes', vec: c2 },
    { note: 'c', layer: 'Decisions', vec: c3 },
    { note: 'd', layer: 'Patterns', vec: c1 },
  ];
  // no permanent/ note anywhere near this topic — a real gap
  const farPermanent = [{ note: 'unrelated', layer: 'permanent', vec: new Float32Array([0, 1]) }];
  const { gaps } = consolidationGaps(topic, farPermanent, 0.95, 4);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].members.length, 4);
  assert.equal(gaps[0].best.note, 'unrelated');
  assert.ok(gaps[0].best.s < gaps[0].typical, 'the permanent/ note sits outside the topic spread');
  assert.equal(gaps[0].borderline, false);

  // a permanent/ note that sits INSIDE the cluster's own spread closes the gap
  const coveringPermanent = [{ note: 'already-covered', layer: 'permanent', vec: c1 }];
  assert.equal(consolidationGaps(topic, coveringPermanent, 0.95, 4).gaps.length, 0);

  // below minSize, a real cluster is not reported as a gap at all
  assert.equal(consolidationGaps(topic, farPermanent, 0.95, 5).gaps.length, 0);
});

test('consolidationGaps: a permanent/ note linking ≥60% of members covers the cluster (#188)', () => {
  const c1 = new Float32Array([1, 0]),
    c2 = new Float32Array([0.99, 0.141]),
    c3 = new Float32Array([0.97, 0.24]);
  const topic = ['a', 'b', 'c', 'd', 'e'].map((note, i) => ({
    note,
    layer: 'Patterns',
    vec: [c1, c2, c3][i % 3],
  }));
  const far = new Float32Array([0, 1]);
  const linking = (/** @type {string[]} */ links) => [
    { note: 'broad', layer: 'permanent', vec: far, links: new Set(links) },
  ];

  const all = consolidationGaps(topic, linking(['a', 'b', 'c', 'd', 'e']), 0.95, 4);
  assert.equal(all.gaps.length, 0, 'far by cosine, but it links every member');
  assert.deepEqual(
    all.covered.map((c) => [c.by, c.linked, c.members.length]),
    [['broad', 5, 5]],
  );

  const three = consolidationGaps(topic, linking(['a', 'b', 'c', 'unrelated']), 0.95, 4);
  assert.equal(three.gaps.length, 0, '3/5 is exactly 60%');

  const two = consolidationGaps(topic, linking(['a', 'b']), 0.95, 4);
  assert.equal(two.gaps.length, 1, '2/5 falls back to cosine, which says gap');
  assert.equal(two.covered.length, 0);

  const nearNoLinks = consolidationGaps(
    topic,
    [{ note: 'p', layer: 'permanent', vec: c1 }],
    0.95,
    4,
  );
  assert.equal(nearNoLinks.gaps.length, 0, 'no links: cosine still decides');
  assert.equal(nearNoLinks.covered.length, 0, 'cosine coverage is not link coverage');
});

test('mistakesFirst: a cluster with a Mistake outranks a larger one without (#150)', () => {
  const gap = (/** @type {string[]} */ layers) => ({ members: layers.map((layer) => ({ layer })) });
  const big = gap(['Patterns', 'Patterns', 'Decisions', 'Patterns', 'Memory']);
  const small = gap(['Patterns', 'Mistakes', 'Decisions', 'Patterns']);
  const mid = gap(['Patterns', 'Patterns', 'Decisions', 'Memory']);
  assert.deepEqual(mistakesFirst([big, mid, small]), [small, big, mid]);
});

test('crossFolderPairs: same lesson, different folder — a different question from dupeScore', () => {
  const near = new Float32Array([0.6, 0.8]);
  const mid = new Float32Array([0.66, 0.75]); // ~0.996 with `near`, cross-layer
  const cluster = [
    { note: 'pattern-a', layer: 'Patterns', vec: near },
    { note: 'mistake-b', layer: 'Mistakes', vec: mid }, // near-duplicate of a, different folder
    { note: 'pattern-c', layer: 'Patterns', vec: near }, // same-folder near-duplicate of a
  ];
  // dupeScore would score the same-folder pair, never the cross-folder one
  assert.equal(dupeScore(cluster[0], cluster[1]), 0);
  assert.ok(dupeScore(cluster[0], cluster[2]) > 0.99);

  const pairs = crossFolderPairs(cluster, 0.9);
  // mistake-b is near BOTH Patterns notes, so it pairs with each cross-folder — never with itself,
  // never same-folder (pattern-a/pattern-c, dupeScore's job, is excluded).
  assert.equal(pairs.length, 2, 'every cross-folder pair over the bar, no same-folder pair');
  for (const p of pairs) {
    assert.notEqual(p.a.layer, p.b.layer);
    assert.ok([p.a.note, p.b.note].includes('mistake-b'));
    assert.ok(p.s > 0.99);
  }

  assert.equal(
    crossFolderPairs(cluster, 0.999).length,
    0,
    'a floor above every score fires on nothing',
  );
});

test('scoring, chunking and fusion', () => {
  const fm = stripFrontmatter('---\nname: x\ndescription: "A thing"\n---\nbody here\n');
  assert.equal(fm.meta, 'A thing');
  assert.equal(fm.body.trim(), 'body here');
  assert.equal(stripFrontmatter('no frontmatter').meta, '');
  const doc =
    '---\ndescription: D\n---\nintro\n\n## First\nalpha text long enough to be worth embedding here\n\n## Second\nbeta text long enough to be worth embedding here\n';
  const ch = chunkNote('my-note', doc);
  assert.equal(ch[0].heading, '(card)');
  assert.ok(ch[0].text.startsWith('my-note: D'));
  assert.deepEqual(
    ch.slice(1).map((c) => c.heading),
    ['First', 'Second'],
  );
  assert.ok(ch[1].text.includes('my-note: D — First'), 'section chunks must carry note identity');
  assert.equal(
    chunkNote('n', '---\ndescription: D\n---\n## H\ntiny\n').length,
    1,
    'sub-threshold sections dropped',
  );
  // a section longer than the window splits, and every piece keeps the identity header
  const long = chunkNote(
    'n',
    `---\ndescription: D\n---\n## H\n${'x'.repeat(MAX_CHARS * 2 + 100)}\n`,
  );
  assert.equal(long.length, 4, 'card + 3 slices');
  assert.ok(long.every((c) => c.text.startsWith('n')));
  const v = new Float32Array([0.6, 0.8]);
  assert.ok(Math.abs(cosine(v, v) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(v, new Float32Array([-0.8, 0.6]))) < 1e-6);
  // dedup: same-folder only, sorted, threshold respected
  const near = new Float32Array([0.6, 0.8]),
    far = new Float32Array([-0.8, 0.6]);
  const mid = new Float32Array([0.66, 0.75]); // ~0.996 with `near`
  const pairs = samefolderPairs(
    [
      { note: 'a', layer: 'Patterns', vec: near },
      { note: 'b', layer: 'Patterns', vec: mid },
      { note: 'c', layer: 'Patterns', vec: far },
      { note: 'd', layer: 'Decisions', vec: near }, // cross-folder twin of `a` — must NOT pair
    ],
    0.9,
  );
  assert.equal(pairs.length, 1, 'only the same-folder near pair');
  assert.deepEqual([pairs[0].a, pairs[0].b], ['a', 'b']);
  assert.equal(pairs[0].layer, 'Patterns');
  assert.equal(
    samefolderPairs(
      [
        { note: 'a', layer: 'P', vec: near },
        { note: 'b', layer: 'P', vec: far },
      ],
      0.9,
    ).length,
    0,
  );
  // clustering: cross-folder by design, single-linkage, singletons dropped
  const c1 = new Float32Array([1, 0]),
    c2 = new Float32Array([0.99, 0.141]),
    c3 = new Float32Array([0.97, 0.24]);
  const groups = clusterNotes(
    [
      { note: 'a', layer: 'Patterns', vec: c1 },
      { note: 'b', layer: 'Mistakes', vec: c2 }, // different folder — must still cluster
      { note: 'c', layer: 'Decisions', vec: c3 }, // only close to b: single-linkage chains it in
      { note: 'lonely', layer: 'Patterns', vec: new Float32Array([0, 1]) },
    ],
    0.95,
  );
  assert.equal(groups.length, 1, 'one topic; the singleton is dropped');
  assert.equal(groups[0].length, 3);
  assert.deepEqual(
    new Set(groups[0].map((g) => g.layer)),
    new Set(['Patterns', 'Mistakes', 'Decisions']),
  );
  // centroid of identical vectors is that vector; of a spread, it is normalised
  assert.ok(Math.abs(cosine(centroid([c1, c1]), c1) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(centroid([c1, c2, c3]), c1) - 1) < 0.05);
  // fuseReserved: promotion must respect K, never evict a reserved item, and stay score-ordered
  const mk = (/** @type {string} */ n, /** @type {number} */ s, /** @type {string} */ layer) => ({
    r: { note: n, layer },
    s,
  });
  const isMem = (/** @type {{ r: { layer: string } }} */ x) => x.r.layer === 'Memory';
  const feed = [
    mk('i1', 0.9, 'Patterns'),
    mk('i2', 0.8, 'Patterns'),
    mk('i3', 0.7, 'Patterns'),
    mk('m1', 0.6, 'Memory'),
    mk('m2', 0.5, 'Memory'),
  ];
  let f = fuseReserved(feed, 3, 1, isMem);
  assert.deepEqual(
    f.map((x) => x.r.note),
    ['i1', 'i2', 'm1'],
    'weakest non-reserved is evicted, not the strongest',
  );
  assert.equal(f.length, 3, 'fusion must never exceed K');
  assert.ok(
    f.every((x, i) => i === 0 || f[i - 1].s >= x.s),
    'result stays score-ordered',
  );
  // already satisfied -> untouched; nothing to promote -> untouched
  assert.deepEqual(
    fuseReserved([mk('m1', 0.9, 'Memory'), mk('i1', 0.8, 'Patterns')], 2, 1, isMem).map(
      (x) => x.r.note,
    ),
    ['m1', 'i1'],
  );
  assert.deepEqual(
    fuseReserved([mk('i1', 0.9, 'Patterns'), mk('i2', 0.8, 'Patterns')], 2, 1, isMem).map(
      (x) => x.r.note,
    ),
    ['i1', 'i2'],
  );
  // an all-reserved window must not cannibalise itself to make room
  assert.equal(
    fuseReserved(
      [mk('m1', 0.9, 'Memory'), mk('m2', 0.8, 'Memory'), mk('m3', 0.7, 'Memory')],
      2,
      3,
      isMem,
    ).length,
    2,
  );
  // the alias line must become its own chunk, stripped of markdown, carrying the note identity
  const aliased = chunkNote(
    'cra2-facts',
    '---\nname: x\ndescription: d\n---\n## Body\nSome long prose about ECS task counts and subnet exhaustion that has nothing to do with the question.\n\n_Also asked as: can I trust the dashboards for alarm thresholds, do we have NAT gateways._\n',
  );
  const ali = aliased.find((c) => c.heading === '(aliases)');
  assert.ok(ali, 'alias line must produce a chunk of its own');
  assert.ok(ali.text.includes('cra2-facts'), 'alias chunk must carry the note identity');
  assert.ok(
    ali.text.includes('alarm thresholds') && !ali.text.includes('subnet exhaustion'),
    'alias chunk must hold ONLY the questions — mixing in body prose is the dilution being fixed',
  );
  assert.ok(!/_$/.test(ali.text.trim()), 'trailing markdown underscore stripped');
  assert.ok(!ali.text.includes('d\n'), 'alias chunk leads with the NAME, not the long description');
  // A WRAPPED alias block must survive whole. The first version used /m with $, which anchors to
  // end-of-LINE, so it kept only line 1 — and the single-line fixture above could never catch it.
  const wrapped = chunkNote(
    'n',
    '---\nname: x\n---\n## B\nbody prose here to fill the section out.\n\n_Also asked as: first question here,\nsecond question here,\nthird question about alarm thresholds._\n',
  );
  const wali = /** @type {{ heading: string, text: string }} */ (
    wrapped.find((c) => c.heading === '(aliases)')
  );
  assert.ok(
    wali.text.includes('first question') &&
      wali.text.includes('third question about alarm thresholds'),
    'every line of a wrapped alias block must be kept',
  );
  assert.equal(
    chunkNote('n', '---\nname: x\n---\n## B\nprose with no alias line at all here.\n').filter(
      (c) => c.heading === '(aliases)',
    ).length,
    0,
  );
  // ---- lexical arm + fusion
  assert.deepEqual(
    lexTokens('The WAF rule, and a 403!'),
    ['waf', 'rule', '403'],
    'stopwords and punctuation dropped',
  );
  const docs = [
    { toks: lexTokens('the alarm threshold was calibrated on a quiet period') },
    { toks: lexTokens('unrelated note about cookies and sessions') },
    { toks: lexTokens('alarm alarm alarm') },
  ];
  const sc = bm25(docs, lexTokens('alarm threshold'));
  assert.ok(sc[0] > sc[1], 'a matching doc must outscore a non-matching one');
  assert.equal(sc[1], 0, 'no shared term means no score');
  assert.ok(
    sc[0] > sc[2],
    'matching BOTH terms must beat repeating one — saturation, not raw count',
  );

  // fusion consumes RANKS, so a channel with a compressed score band cannot dominate by scale
  const semR = ['a', 'b', 'c'],
    lexR = ['c', 'z', 'a'];
  assert.deepEqual(
    fuseRRF(semR, lexR, 1, 3),
    ['a', 'c', 'b'],
    "agreement wins, then each channel's best",
  );
  assert.deepEqual(
    fuseRRF(semR, lexR, 1000, 2),
    ['a', 'b'],
    'a large weight collapses to vector order',
  );
  assert.deepEqual(fuseRRF(semR, lexR, 0, 2), ['c', 'z'], 'zero weight collapses to keyword order');
  assert.equal(fuseRRF(semR, lexR, 1, 10).length, 4, 'union of both lists, deduplicated');
  // a note only ONE channel found must still be reachable — that is the entire point
  assert.ok(fuseRRF(semR, lexR, 1, 4).includes('z'), 'keyword-only find must survive fusion');

  // ---- profile invariants. The bge-m3 "too slow" verdict came from ITS profile carrying maxChars
  // 4000 while everyone else had 1800: the A/B varied model AND chunk size, and nothing complained.
  // Chunk size must stay comparable across models or a model comparison measures the chunking.
  const sizes = Object.values(MODELS).map((m) => m.maxChars);
  const spread = Math.max(...sizes) / Math.min(...sizes);
  assert.ok(
    spread <= 1.25,
    `maxChars spread ${spread.toFixed(2)}x across models — a model A/B would be confounded by chunk size`,
  );
  for (const [k, m] of Object.entries(MODELS)) {
    // pooling must be stated, never inherited: it is silent when wrong (bge-m3 @5 25.0% vs 67.9%)
    // and the right answer contradicts the model card for bge-small.
    assert.ok(m.pool === 'cls' || m.pool === 'mean', `${k}: pool must be declared explicitly`);
    assert.ok(m.dim > 0 && m.maxChars > 0 && typeof m.id === 'string', `${k}: incomplete profile`);
  }

  // ---- property check against REAL notes, not fixtures. The truncation bug survived a green
  // unit test because I wrote the fixture from the same wrong model as the code — one alias line,
  // so end-of-line and end-of-string looked identical. Real notes wrap; assert on those instead.
  // Skipped silently when no vault is reachable, so the selftest still runs anywhere.
});

test('real notes chunk cleanly — and the check names the project it got', (t) => {
  // Resolve the vault HERE: this block runs long before the module-level VAULT/SLUG consts, so
  // referencing them threw a dead-zone ReferenceError that the catch below reported as "no vault".
  // The check meant to find silent failures was itself failing silently. Skips must name a reason.
  let checked = 0,
    skipReason = '',
    project = '(unresolved)';
  try {
    const vroot = paths.vault();
    const vslug = paths.projectKey(process.cwd());
    project = vslug;
    const dirs = [
      path.join(vroot, 'Memory', vslug),
      path.join(vroot, 'permanent', 'tools'),
      path.join(vroot, 'Insights', vslug, 'Mistakes'),
    ];
    for (const d of dirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs
        .readdirSync(d)
        .filter((x) => x.endsWith('.md'))
        .slice(0, 80)) {
        const raw = fs.readFileSync(path.join(d, f), 'utf8');
        const block = raw.match(/^_Also asked as:([\s\S]*?)(?:\n\s*\n|(?![\s\S]))/m);
        if (!block || block[1].length > MAX_CHARS - 200) continue; // over-long blocks may legally clip
        const chunks = chunkNote(f.slice(0, -3), raw);
        const ali = chunks.find((c) => c.heading === '(aliases)');
        assert.ok(ali, `${f}: has an alias block but produced no alias chunk`);
        const lastWord = block[1]
          .replace(/[_.\s]+$/, '')
          .split(/\s+/)
          .pop();
        assert.ok(
          ali.text.includes(/** @type {string} */ (lastWord)),
          `${f}: alias chunk lost its tail ("${lastWord}") — a wrapped block was truncated`,
        );
        checked++;
      }
    }
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e; // a real finding must never look like a skip
    skipReason = `${/** @type {Error} */ (e).constructor.name}: ${/** @type {Error} */ (e).message.split('\n')[0]}`;
  }
  // A check that quietly verifies nothing is worse than no check: it reads as a passing test.
  assert.ok(
    checked > 0 || skipReason,
    'real-note check matched no notes and gave no reason — it is not running',
  );
  // Print BOTH: an early abort after N successes used to render as a clean "+N checked", hiding
  // the error that stopped it. A count is not evidence of completion.
  assert.ok(!skipReason, `real-note check aborted after ${checked} notes — ${skipReason}`);
  // Name the project AND the count. Running this from ~/.claude silently audits the CONFIG repo
  // instead of the work vault — hit SEVEN times on 2026-08-15, and there it quietly shrank a
  // 345-note check to 6 while still printing a pass. Coverage that depends on cwd must say which
  // cwd it got and how much it actually covered, or a shrunken run reads as a clean one.
  t.diagnostic(`chunk-checked ${checked} real notes in ${project}`);
});

// socketIsLive — the guard that keeps one bge-m3 per slug+model instead of six.
//
// Costs nothing to test and everything to get wrong in the safe direction: a false "dead" makes a
// duplicate steal the socket and orphan a live server holding ~800MB.
test('contentHash: stable, byte-sensitive, and blind to everything else', () => {
  const note =
    '---\ndescription: D\n---\n## H\nalpha text long enough to be worth embedding here\n';
  // Deterministic across calls and across processes — the whole incremental path rests on it.
  assert.equal(contentHash(note), contentHash(note));
  assert.match(contentHash(note), /^[0-9a-f]{64}$/);
  // One byte moves it. The pair below is what mtime cannot tell apart and what this replaces.
  assert.notEqual(contentHash(note), contentHash(note.replace('alpha', 'alpho')));
  // A Buffer and its decoded string agree — the indexer hands it the Buffer it just read.
  assert.equal(contentHash(Buffer.from(note, 'utf8')), contentHash(note));
  // Whitespace is content: it reaches the chunk text, so it must reach the hash.
  assert.notEqual(contentHash(note), contentHash(note + '\n'));
  // Reading the same bytes twice hashes the same regardless of when — a synced file whose mtime
  // was rewritten hashes to what the index already holds, which is the entire point.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contenthash-'));
  const f = path.join(dir, 'n.md');
  fs.writeFileSync(f, note);
  const before = contentHash(fs.readFileSync(f, 'utf8'));
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(f, future, future);
  assert.equal(contentHash(fs.readFileSync(f, 'utf8')), before, 'mtime must not reach the hash');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('socketIsLive: live socket, stale file, and absent path', async () => {
  const net = await import('node:net');
  // Short base dir on purpose — macOS sun_path caps a unix socket path at 104 bytes, and the
  // scratchpad paths this repo is usually tested from blow straight past it with EINVAL.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sock-'));
  const sock = path.join(dir, 's');

  assert.equal(await socketIsLive(path.join(dir, 'nope')), false, 'absent path is not live');

  const server = net.createServer(() => {});
  await new Promise((r) => server.listen(sock, /** @type {() => void} */ (r)));
  assert.equal(await socketIsLive(sock), true, 'a listening socket must read as live');

  // Close the server but leave the file: exactly what a SIGKILLed serve leaves behind, and the
  // only case that may be unlinked.
  await new Promise((r) => server.close(r));
  fs.writeFileSync(sock, ''); // close() removes it; recreate the leftover
  assert.equal(await socketIsLive(sock), false, 'a socket file nobody is bound to is not live');

  fs.rmSync(dir, { recursive: true, force: true });
});

// evictableSockets — the one-resident-server rule. Pure filtering, so it is cheap to pin down; the
// connect-and-quit half is exercised end-to-end by running two servers.
test('evictableSockets: siblings only, never self, never strays', () => {
  // Under the model-keyed scheme the server's own name is search-<model>.sock; everything else
  // under run/ is a leftover — an old per-slug socket, or a server for a model no longer active.
  const own = 'search-bge-m3.sock';
  const names = [
    own,
    'search-bge-small-en.sock', // a server for a model that is no longer the active one
    'search-repo-a-bge-m3.sock', // per-slug names left by the version before the rename,
    'search-repo-b-bge-m3.sock', // which is why the migration needs no special case
    'search-repo-c-bge-small-en.sock',
    'notes.db', // the run dir is not sockets-only
    'search-repo-d.sock.tmp',
  ];
  const out = evictableSockets(names, own);
  assert.ok(
    !out.includes(own),
    'a server must never evict itself — that is a self-inflicted outage',
  );
  assert.deepEqual(out.sort(), [
    'search-bge-small-en.sock',
    'search-repo-a-bge-m3.sock',
    'search-repo-b-bge-m3.sock',
    'search-repo-c-bge-small-en.sock',
  ]);
  assert.equal(evictableSockets([own], own).length, 0, 'a lone server evicts nobody');
});

// serveIdleMs — the knob that decides how long 800MB-1.4GB sits doing nothing.
test('serveIdleMs: env wins, then config, then a sane default', (t) => {
  const prev = process.env.MEMORY_SERVE_IDLE_MS;
  t.after(() => {
    if (prev === undefined) delete process.env.MEMORY_SERVE_IDLE_MS;
    else process.env.MEMORY_SERVE_IDLE_MS = prev;
  });

  delete process.env.MEMORY_SERVE_IDLE_MS;
  assert.equal(paths.serveIdleMs(), 30 * 60 * 1000, 'default is 30 minutes');

  process.env.MEMORY_SERVE_IDLE_MS = '60000';
  assert.equal(paths.serveIdleMs(), 60000, 'env overrides');

  // Garbage must not disable the timer — that is how a 1.4GB process becomes permanent.
  for (const bad of ['', 'soon', '0', '-1', 'NaN']) {
    process.env.MEMORY_SERVE_IDLE_MS = bad;
    assert.equal(paths.serveIdleMs(), 30 * 60 * 1000, `"${bad}" must fall back, not disable`);
  }
});

// modelIdleMs — the timer that actually reclaims the 1.3GB. Separate from serveIdleMs because the
// process and the model are two different costs; conflating them is why the process timeout had to
// be short.
test('modelIdleMs: env wins, then config, then a sane default', (t) => {
  const prev = process.env.MEMORY_MODEL_IDLE_MS;
  t.after(() => {
    if (prev === undefined) delete process.env.MEMORY_MODEL_IDLE_MS;
    else process.env.MEMORY_MODEL_IDLE_MS = prev;
  });

  delete process.env.MEMORY_MODEL_IDLE_MS;
  assert.equal(paths.modelIdleMs(), 5 * 60 * 1000, 'default is 5 minutes');

  process.env.MEMORY_MODEL_IDLE_MS = '30000';
  assert.equal(paths.modelIdleMs(), 30000, 'env overrides');

  for (const bad of ['', 'soon', '0', '-1', 'NaN']) {
    process.env.MEMORY_MODEL_IDLE_MS = bad;
    assert.equal(paths.modelIdleMs(), 5 * 60 * 1000, `"${bad}" must fall back, not disable`);
  }

  // The model must go before the process does, or unloading it never happens.
  delete process.env.MEMORY_MODEL_IDLE_MS;
  assert.ok(
    paths.modelIdleMs() < paths.serveIdleMs(),
    'model idle must be shorter than process idle, or the unload is dead code',
  );
});

// buildLexDocs — the keyword arm's units. Per-chunk vs per-note is a scoring decision, so the shape
// is pinned rather than assumed.
test('buildLexDocs: chunk mode keeps rows, note mode concatenates', () => {
  const rows = [
    { note: 'a', layer: 'Memory', heading: '(card)', text: 'cutover rollback' },
    { note: 'a', layer: 'Memory', heading: '(body)', text: 'canary deployment' },
    { note: 'b', layer: 'Patterns', heading: '(card)', text: 'latency budget' },
  ];

  const chunk = buildLexDocs(rows, 'chunk');
  assert.equal(chunk.length, 3, 'chunk mode is one doc per row');
  assert.ok(chunk[0].toks.length > 0, 'each doc is tokenised');

  const note = buildLexDocs(rows, 'note');
  assert.equal(note.length, 2, 'note mode is one doc per note');
  const a = /** @type {LexDoc} */ (note.find((d) => d.note === 'a'));
  assert.equal(a.heading, '(note)');
  for (const w of ['cutover', 'rollback', 'canary', 'deployment'])
    assert.ok(a.toks.includes(w), `note doc must carry "${w}" from both of its chunks`);
  assert.equal(
    /** @type {LexDoc} */ (note.find((d) => d.note === 'b')).layer,
    'Patterns',
    'layer survives the merge',
  );

  // Anything that is not exactly 'note' means chunk — the env var is free text.
  assert.equal(buildLexDocs(rows, undefined).length, 3);
  assert.equal(buildLexDocs([], 'note').length, 0, 'an empty index is not an error');
});

// singleFlight — the guard that stops a concurrent reload leaking a ~1.3GB onnxruntime session.
// Tested here rather than through the server because a regression is SILENT: it costs memory, not
// correctness, so no answer changes and nothing throws.
test('singleFlight: N concurrent callers cause exactly one load', async () => {
  let loads = 0;
  let release;
  const cell = singleFlight(() => {
    loads++;
    return new Promise((r) => (release = () => r({ id: loads })));
  });

  const all = [cell.get(), cell.get(), cell.get(), cell.get()];
  assert.equal(loads, 1, 'four concurrent get()s must share ONE in-flight load');
  /** @type {() => void} */ (/** @type {unknown} */ (release))();
  const got = await Promise.all(all);
  assert.equal(loads, 1, 'still one after they resolve');
  for (const g of got) assert.equal(g.id, 1, 'every caller gets the same instance');
  assert.equal(new Set(got).size, 1, 'literally the same object — a second would be the leak');

  // Cached: a later get() must not reload.
  assert.equal((await cell.get()).id, 1);
  assert.equal(loads, 1, 'a resolved value is reused, not reloaded');
});

test('singleFlight: take() hands the value over and the next get() reloads', async () => {
  let loads = 0;
  const cell = singleFlight(async () => ({ id: ++loads }));

  const first = await cell.get();
  const taken = cell.take();
  assert.equal(taken, first, 'take() returns the live value so the caller can release it');
  assert.equal(cell.take(), null, 'taking twice must not hand out the same value again');

  const second = await cell.get();
  assert.equal(second.id, 2, 'after a take() the next get() loads afresh');
  assert.notEqual(second, first);
});

test('singleFlight: a failed load clears the slot instead of poisoning it', async () => {
  let attempts = 0;
  const cell = singleFlight(async () => {
    if (++attempts === 1) throw new Error('cold start failed');
    return { id: attempts };
  });

  await assert.rejects(() => cell.get(), /cold start failed/);
  // The bug this guards: a rejected promise left in the slot would reject every later call forever,
  // so recall would stay dead for the life of the process after one transient failure.
  assert.equal((await cell.get()).id, 2, 'the next call retries rather than replaying the failure');
});

test('singleFlight: take() during an in-flight load lets that load land', async () => {
  let loads = 0;
  let release;
  const cell = singleFlight(() => {
    loads++;
    return new Promise((r) => (release = () => r({ id: loads })));
  });

  const pending = cell.get();
  assert.equal(cell.take(), null, 'nothing is loaded yet, so there is nothing to release');
  /** @type {() => void} */ (/** @type {unknown} */ (release))();
  const v = await pending;
  assert.equal(v.id, 1, 'the caller still gets its value');
  assert.equal(await cell.get(), v, 'and the arrived value is now the cached one');
  assert.equal(loads, 1, 'the take() must not have triggered a second load');
});

test('singleFlight: take() refuses while the value is borrowed', async () => {
  let loads = 0;
  const cell = singleFlight(async () => ({ id: ++loads, disposed: false }));

  let releaseWork;
  const work = new Promise((r) => (releaseWork = r));
  const inFlight = cell.borrow(async (v) => {
    // The idle timer fires here, mid-inference. Disposing now would free the session underneath
    // native code — a crash, not a wrong answer.
    assert.equal(cell.busy(), true, 'the cell must report itself in use');
    assert.equal(cell.take(), null, 'take() must refuse while borrowed');
    await work;
    return v.id;
  });

  /** @type {() => void} */ (/** @type {unknown} */ (releaseWork))();
  assert.equal(await inFlight, 1);
  assert.equal(cell.busy(), false, 'no longer in use once the borrow returns');
  assert.ok(cell.take(), 'and now it may be taken and disposed');
});

test('singleFlight: a throwing borrow still releases the value', async () => {
  const cell = singleFlight(async () => ({ id: 1 }));
  await assert.rejects(() =>
    cell.borrow(async () => {
      throw new Error('inference blew up');
    }),
  );
  // Without the finally, one failed request would pin the session for the life of the process —
  // the unload would refuse forever and the 1.3GB would never come back.
  assert.equal(cell.busy(), false, 'a failed borrow must not leave the cell permanently busy');
  assert.ok(cell.take(), 'so the idle timer can still reclaim it');
});

// mtimeCache — reload-when-written. One expression, and every way of getting it wrong is silent.
test('mtimeCache: serves cached until the source is newer, and reloads on a failed stat', () => {
  let loads = 0;
  const cache = mtimeCache((key) => ({ key, id: ++loads, loadedAt: 1000 }));

  const a = cache.get('projA', 999);
  assert.equal(a.id, 1, 'first get loads');
  assert.equal(cache.get('projA', 999).id, 1, 'not newer than loadedAt — cached');
  assert.equal(cache.get('projA', 1000).id, 1, 'equal is not newer — still cached');
  assert.equal(loads, 1);

  assert.equal(cache.get('projA', 1001).id, 2, 'written since load — reloads');

  // The direction that matters: a failed stat yields NaN, and NaN <= x is false, so it RELOADS.
  // Written the other way round (`mtimeMs > loadedAt`) NaN would be false and serve a stale index
  // forever, which reads identically and is wrong.
  const before = loads;
  cache.get('projA', NaN);
  assert.equal(loads, before + 1, 'an unreadable source must reload, never serve stale silently');

  cache.get('projB', 0);
  assert.equal(cache.size(), 2, 'projects are cached independently');
});

// R4 in docs/architecture.md: the card heading is a wire value with one producer here and four
// consumers — buildBundle below, two SQL reads in scripts/memory-semantic.mjs, and the recall hook.
// A rename that misses one is silent: the keyword arm SELECTs 0 rows and the hook abstains, which
// is what it does whenever it has nothing to say. Asserting `CARD === '(card)'` would be worthless
// — it passes after exactly that rename. So assert the producer's OWN output reaches the consumer.
//
// All four consumers now BIND CARD, so drift is impossible rather than merely watched: recall's
// SELECT moved behind hooks/lib/memory-recall.mjs on 2026-08-19 and the hook imports the constant.
// What remains below is the guard against that being undone — a re-inlined literal would restore
// exactly the silent failure R4 described.
test('CARD: chunkNote emits it and every consumer still agrees', () => {
  const chunks = chunkNote('n', '---\ndescription: D\n---\nintro body\n');
  const card = chunks.find((c) => c.heading === CARD);
  assert.ok(card, 'chunkNote must emit a chunk headed CARD');

  // Fed the producer's own headings, never hand-written ones — that is what makes this a divergence
  // test rather than a restatement of the literal.
  const rows = chunks.map((c) => ({ note: 'n', layer: 'Memory', ...c }));
  const bundle = buildBundle('s', '/tmp/x.db', rows);
  assert.equal(bundle.cardByNote.get('n'), card.text, 'buildBundle must find the card by CARD');

  // Every SQL consumer binds CARD as a parameter, so none of them can drift. The one that used to
  // spell the heading out is hooks/memory-recall.mjs; this reads its source to confirm it still
  // does not. Matched loosely on purpose: prettier owns .mjs formatting, so an exact-text
  // assertion would fail on a re-wrap with a message about a rename that never happened.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const recall = fs.readFileSync(path.join(here, '../../hooks/memory-recall.mjs'), 'utf8');
  assert.match(recall, /\bCARD\b/, 'hooks/memory-recall.mjs must import the constant');
  // All three quote forms, because prettier normalises .mjs to single quotes only for strings it
  // rewrites — a hand-added double-quoted or templated SQL string would satisfy a single-quote-only
  // negative match and pass this test while restoring exactly the R4 failure.
  assert.doesNotMatch(
    recall,
    /heading\s*=\s*['"`]/,
    'hooks/memory-recall.mjs must BIND the card heading, never spell it out — an inlined literal is\n' +
      'the silent-abstention failure R4 was about',
  );
});

// buildBundle — everything after the SQL. Both of its decisions fail silently: dropping alias
// chunks changes retrieval without erroring, and a missing card map degrades every brief to raw
// chunk text that still looks like a result.
test('buildBundle: card map, alias ablation, and the lex mode it is given', () => {
  const rows = [
    { note: 'a', layer: 'Memory', heading: '(card)', text: 'a: the card line' },
    { note: 'a', layer: 'Memory', heading: '(aliases)', text: 'how do we cut over?' },
    { note: 'a', layer: 'Memory', heading: '(body)', text: 'cutover rollback detail' },
    { note: 'b', layer: 'Patterns', heading: '(body)', text: 'latency budget' },
  ];

  const b = buildBundle('projA', '/tmp/x.db', rows, { lexMode: 'chunk' });
  assert.equal(b.slug, 'projA');
  assert.equal(b.dbPath, '/tmp/x.db');
  assert.equal(b.rowsUsed.length, 4, 'alias chunks are kept by default — they earn their matches');
  assert.equal(b.cardByNote.get('a'), 'a: the card line', 'the card is what a brief displays');
  assert.equal(b.cardByNote.get('b'), undefined, 'a note with no card falls back to chunk text');
  assert.ok(b.loadedAt > 0, 'loadedAt is what mtimeCache compares against');

  const ablated = buildBundle('projA', '/tmp/x.db', rows, { dropAliases: true, lexMode: 'chunk' });
  assert.equal(ablated.rowsUsed.length, 3, 'the ablation switch removes alias chunks');
  assert.ok(!ablated.rowsUsed.some((r) => r.heading === '(aliases)'));
  assert.equal(
    ablated.lexDocs.length,
    3,
    'and the keyword arm sees the ablated set, not the full one',
  );

  // lexMode is threaded through rather than read from the environment here — the entry owns env.
  assert.equal(buildBundle('p', '/d', rows, { lexMode: 'note' }).lexDocs.length, 2);
  assert.equal(buildBundle('p', '/d', rows, { lexMode: 'chunk' }).lexDocs.length, 4);
});

// searchIn — the whole query path after the SQL, and the one function that decides what a session
// actually sees. It lived untested in the 966-line entry until 2026-08-19.
//
// The trap this test is built to avoid: a fixture where the fused order happens to equal one arm's
// order passes while the other arm is dead. bge-m3 scoring @5 25.0% mean-pooled vs 67.9% cls-pooled
// is what a silently broken arm looks like — confident, plausible, wrong. So the corpus is rigged so
// the three orders are all DIFFERENT, and the default weight produces the one that neither arm can
// produce alone:
//   vector alone   a b c   (cosine 1.0 / 0.9 / 0.8)
//   keyword alone  c b     (c has both query terms, b one, a none)
//   fused, w=2     b c a   <- b's second place on BOTH arms beats a first place on either
test('searchIn: RRF fuses both arms, and neither arm alone gives the answer', () => {
  // vec is read as `new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM)`, so these must be real
  // DIM-wide buffers; cosine() is a bare dot product, so component 0 IS the score.
  const vec = (/** @type {number} */ x) => {
    const f = new Float32Array(DIM);
    f[0] = x;
    return new Uint8Array(f.buffer);
  };
  // Deliberately NOT in cosine order: a fixture whose row order already is the expected order lets a
  // vector arm that ignores its scores entirely pass.
  const rows = [
    {
      note: 'c',
      layer: 'Memory',
      heading: '(body)',
      text: 'elephant palindrome puzzle notes',
      vec: vec(0.8),
    },
    {
      note: 'a',
      layer: 'Memory',
      heading: '(body)',
      text: 'quarterly figures for the northern depot',
      vec: vec(1.0),
    },
    {
      note: 'b',
      layer: 'Memory',
      heading: '(body)',
      text: 'elephant seals near the northern depot',
      vec: vec(0.9),
    },
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  const qvec = new Float32Array(DIM);
  qvec[0] = 1;
  const q = 'elephant palindrome';
  const order = () => searchIn(index, q, qvec, 3).map((x) => x.r.note);

  const w = process.env.MEMORY_FUSE_W;
  const reserve = process.env.MEMORY_FUSE_RESERVE;
  delete process.env.MEMORY_FUSE_W; // exercise DEFAULT_FUSE_W, the weight that actually ships
  delete process.env.MEMORY_FUSE_RESERVE; // the layer quota is off by default and stays off here
  try {
    // w=0 turns fusion off entirely: this is the vector arm's own ranking, nothing else.
    process.env.MEMORY_FUSE_W = '0';
    assert.deepEqual(order(), ['a', 'b', 'c'], 'vector arm alone ranks by cosine');
    // A weight that small makes the keyword rank dominate every fused score, so this is the keyword
    // arm's own ranking — including that `a`, which matches no query term, is last.
    process.env.MEMORY_FUSE_W = '0.0001';
    assert.deepEqual(order(), ['c', 'b', 'a'], 'keyword arm alone ranks by BM25');

    delete process.env.MEMORY_FUSE_W;
    assert.deepEqual(
      order(),
      ['b', 'c', 'a'],
      'fused order is neither arm alone — a dead arm would return one of the two above',
    );
    // Scores ride along from the vector arm even when the keyword arm decided the position; the
    // callers print them and the eval harness scores them.
    assert.deepEqual(
      searchIn(index, q, qvec, 3).map((x) => +x.s.toFixed(2)),
      [0.9, 0.8, 1.0],
    );
    // k truncates the fused list, not each arm's list — the window is applied after fusion.
    assert.deepEqual(
      searchIn(index, q, qvec, 2).map((x) => x.r.note),
      ['b', 'c'],
    );
  } finally {
    if (w === undefined) delete process.env.MEMORY_FUSE_W;
    else process.env.MEMORY_FUSE_W = w;
    if (reserve === undefined) delete process.env.MEMORY_FUSE_RESERVE;
    else process.env.MEMORY_FUSE_RESERVE = reserve;
  }
});

// MEMORY_FUSE_RESERVE is the only thing that promotes a Memory row into the window. It is 0 by
// default and refuted at k=5; this pins what it does when someone turns it on.
test('searchIn: the reserve promotes an L1 note into the window', () => {
  const vec = (/** @type {number} */ x) => {
    const f = new Float32Array(DIM);
    f[0] = x;
    return new Uint8Array(f.buffer);
  };
  const rows = [
    { note: 'm1', layer: 'Memory', heading: '(body)', text: 'three', vec: vec(0.1) },
    { note: 'i2', layer: 'Insights', heading: '(body)', text: 'two', vec: vec(0.8) },
    { note: 'i1', layer: 'Insights', heading: '(body)', text: 'one', vec: vec(0.9) },
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  const qvec = new Float32Array(DIM);
  qvec[0] = 1;
  const w = process.env.MEMORY_FUSE_W;
  const reserve = process.env.MEMORY_FUSE_RESERVE;
  process.env.MEMORY_FUSE_W = '0'; // isolate the quota from fusion; the query below matches nothing
  process.env.MEMORY_FUSE_RESERVE = '1';
  try {
    assert.deepEqual(
      searchIn(index, 'zzz', qvec, 2).map((x) => x.r.note),
      ['i1', 'm1'],
      'the weakest Insights note gives up its slot to L1',
    );
    process.env.MEMORY_FUSE_RESERVE = '0';
    assert.deepEqual(
      searchIn(index, 'zzz', qvec, 2).map((x) => x.r.note),
      ['i1', 'i2'],
      'reserve off: the window is pure cosine order',
    );
  } finally {
    if (w === undefined) delete process.env.MEMORY_FUSE_W;
    else process.env.MEMORY_FUSE_W = w;
    if (reserve === undefined) delete process.env.MEMORY_FUSE_RESERVE;
    else process.env.MEMORY_FUSE_RESERVE = reserve;
  }
});

const unitVec = (/** @type {number} */ x) => {
  const f = new Float32Array(DIM);
  f[0] = x;
  return new Uint8Array(f.buffer);
};
const unitQuery = () => {
  const q = new Float32Array(DIM);
  q[0] = 1;
  return q;
};
/**
 * @template T
 * @param {string | undefined} value
 * @param {() => T} fn
 * @returns {T}
 */
function withFuseW(value, fn) {
  const w = process.env.MEMORY_FUSE_W;
  if (value === undefined) delete process.env.MEMORY_FUSE_W;
  else process.env.MEMORY_FUSE_W = value;
  try {
    return fn();
  } finally {
    if (w === undefined) delete process.env.MEMORY_FUSE_W;
    else process.env.MEMORY_FUSE_W = w;
  }
}
const MARK = '(superseded 2026-03-02 by [[new]])';

test('searchIn: a superseded claim ranks below its replacement but is still returned', () => {
  const old = {
    note: 'old',
    layer: 'Insights',
    heading: '(body)',
    text: `purge requests carry one hundred paths ${MARK}`,
    vec: unitVec(0.95),
  };
  const fresh = {
    note: 'new',
    layer: 'Insights',
    heading: '(body)',
    text: 'purge requests carry five thousand paths',
    vec: unitVec(0.9),
  };
  const q = 'purge requests paths';
  for (const fw of ['0', undefined])
    withFuseW(fw, () => {
      const index = buildBundle('p', '/d', [old, fresh], { lexMode: 'chunk', dim: DIM });
      assert.deepEqual(
        searchIn(index, q, unitQuery(), 2).map((x) => [x.r.note, +x.s.toFixed(2)]),
        [
          ['new', 0.9],
          ['old', 0.95],
        ],
        `MEMORY_FUSE_W=${fw}: demoted in order, raw cosine kept for the recall gate`,
      );
      const alone = buildBundle('p', '/d', [old], { lexMode: 'chunk', dim: DIM });
      assert.deepEqual(
        searchIn(alone, q, unitQuery(), 2).map((x) => x.r.note),
        ['old'],
      );
    });
});

test('searchIn: the marker demotes its own chunk, not the rest of a multi-claim note', () => {
  const rows = [
    {
      note: 'mixed',
      layer: 'Memory',
      heading: 'Limits',
      text: `one hundred paths ${MARK}`,
      vec: unitVec(0.95),
    },
    {
      note: 'mixed',
      layer: 'Memory',
      heading: 'Owners',
      text: 'the edge team',
      vec: unitVec(0.94),
    },
    { note: 'other', layer: 'Memory', heading: '(body)', text: 'unrelated', vec: unitVec(0.93) },
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  withFuseW('0', () =>
    assert.deepEqual(
      searchIn(index, 'zzz', unitQuery(), 2).map((x) => [x.r.note, +x.s.toFixed(2)]),
      [
        ['mixed', 0.95],
        ['other', 0.93],
      ],
    ),
  );
  // MEMORY_FUSE_LEX=note folds a note into one keyword doc; an inline marker in one section must
  // not demote it, a note-level field still does.
  const folded = buildBundle('p', '/d', rows, { lexMode: 'note', dim: DIM });
  assert.deepEqual(
    folded.lexDocs.filter((d) => folded.superseded?.has(d)),
    [],
  );
  const dead = chunkNote('dead', '---\nsuperseded_by: "[[new]]"\n---\n\nbody\n').map((c) => ({
    ...c,
    note: 'dead',
    layer: 'Memory',
    vec: unitVec(0.5),
  }));
  const deadIndex = buildBundle('p', '/d', dead, { lexMode: 'note', dim: DIM });
  assert.equal(deadIndex.lexDocs.filter((d) => deadIndex.superseded?.has(d)).length, 1);
});

test('searchIn: a marked note is demoted through its alias chunk too', () => {
  const rows = [
    {
      note: 'old',
      layer: 'Insights',
      heading: 'Detail',
      text: `two gigabytes ${MARK}`,
      vec: unitVec(0.5),
    },
    {
      note: 'old',
      layer: 'Insights',
      heading: '(aliases)',
      text: 'how much heap',
      vec: unitVec(0.95),
    },
    {
      note: 'new',
      layer: 'Insights',
      heading: '(aliases)',
      text: 'how much heap',
      vec: unitVec(0.9),
    },
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  withFuseW(undefined, () =>
    assert.deepEqual(
      searchIn(index, 'how much heap', unitQuery(), 2).map((x) => x.r.note),
      ['new', 'old'],
    ),
  );
});

test('searchIn: demotion never lowers the score a note reports to the recall gate', () => {
  const rows = [
    {
      note: 'mixed',
      layer: 'Memory',
      heading: 'Limits',
      text: `one hundred paths ${MARK}`,
      vec: unitVec(0.6),
    },
    {
      note: 'mixed',
      layer: 'Memory',
      heading: 'Owners',
      text: 'the edge team',
      vec: unitVec(0.545),
    },
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  withFuseW('0', () =>
    assert.deepEqual(
      searchIn(index, 'zzz', unitQuery(), 1).map((x) => +x.s.toFixed(2)),
      [0.6],
    ),
  );
});

test('searchIn: note-level superseded_by demotes every chunk of the note', () => {
  const dead = [
    '---',
    'description: heap ceiling',
    'superseded_by: "[[heap-new]]"',
    'superseded_on: 2026-03-02',
    '---',
    '',
    '## Limit',
    'Workers run with a heap ceiling of two gigabytes and restart when they reach it.',
    '',
    '## Owners',
    'The platform team owns the worker fleet and its restart policy for every region.',
    '',
  ].join('\n');
  const chunks = chunkNote('heap-old', dead);
  assert.ok(chunks.length >= 3, 'card plus two sections');
  const fresh = {
    note: 'heap-new',
    layer: 'Memory',
    heading: CARD,
    text: 'heap ceiling',
    vec: unitVec(0.9),
  };
  const rows = [
    ...chunks.map((c) => ({ ...c, note: 'heap-old', layer: 'Memory', vec: unitVec(0.95) })),
    fresh,
  ];
  const index = buildBundle('p', '/d', rows, { lexMode: 'chunk', dim: DIM });
  const explainer = chunkNote(
    'protocol',
    '## Dead notes\nsuperseded_by: [[x]]\nputs a wholly dead note behind the note that replaced it.\n',
  ).map((c) => ({ ...c, note: 'protocol', layer: 'Memory', vec: unitVec(0.95) }));
  const kept = buildBundle('p', '/d', [...explainer, fresh], { dim: DIM });
  withFuseW('0', () => {
    assert.deepEqual(
      searchIn(index, 'zzz', unitQuery(), 2).map((x) => x.r.note),
      ['heap-new', 'heap-old'],
    );
    assert.deepEqual(
      searchIn(kept, 'zzz', unitQuery(), 2).map((x) => x.r.note),
      ['protocol', 'heap-new'],
      'a body line is not the frontmatter field',
    );
  });
});

// assertVectorWidth exits the process, so it is checked from a child. A row arriving with NO vector
// used to reach `r.vec.byteLength` behind a double cast through `unknown` and die with a TypeError
// one line before the message that explains what to do about it.
test('assertVectorWidth reports a missing vector instead of throwing', () => {
  const mod = fileURLToPath(new URL('./memory-semantic.mjs', import.meta.url));
  /** @param {string} rows */
  const run = (rows) => {
    try {
      return execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { assertVectorWidth } = await import(${JSON.stringify(mod)});` +
            `assertVectorWidth(${rows}, 4, 'probe');`,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
      );
    } catch (err) {
      const e = /** @type {{ stdout?: string, stderr?: string }} */ (err);
      return (e.stdout ?? '') + (e.stderr ?? '');
    }
  };

  const missing = run('[{ note: "a" }]');
  assert.match(missing, /1\/1 vectors are missing bytes/);
  assert.doesNotMatch(missing, /TypeError/);

  assert.match(run('[{ vec: new Uint8Array(8) }]'), /1\/1 vectors are 8 bytes, expected 16/);
  assert.equal(run('[{ vec: new Uint8Array(16) }]').trim(), '');
});

test('vaultSources is the allow-list, with Personal/ (#113 reversed)', () => {
  assert.deepStrictEqual(vaultSources('/v', 's'), [
    { dir: '/v/Memory/s', layer: 'Memory' },
    { dir: '/v/Insights/s/Patterns', layer: 'Patterns' },
    { dir: '/v/Insights/s/Mistakes', layer: 'Mistakes' },
    { dir: '/v/Insights/s/Decisions', layer: 'Decisions' },
    { dir: '/v/permanent', layer: 'permanent' },
    { dir: '/v/permanent/domain', layer: 'permanent' },
    { dir: '/v/permanent/tools', layer: 'permanent' },
    { dir: '/v/Personal/Research', layer: 'Personal' },
    { dir: '/v/Personal/Wiki', layer: 'Personal' },
  ]);
});

test('a Personal/ note reaches the indexer input (#113 reversed)', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  for (const rel of ['Memory/s/kept.md', 'Personal/Research/found.md', 'Personal/Wiki/page.md']) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), '---\n---\nx\n');
  }
  const input = indexInput(vault, 's');
  const files = input.map((f) => f.full);
  assert.ok(files.includes(path.join(vault, 'Memory/s/kept.md')));
  assert.ok(files.includes(path.join(vault, 'Personal/Wiki/page.md')), files.join('\n'));
  assert.ok(files.includes(path.join(vault, 'Personal/Research/found.md')), files.join('\n'));
  assert.equal(input.find((f) => f.full.endsWith('Wiki/page.md'))?.layer, 'Personal');
});

test('--all-projects outside --query is a usage error, not a crash', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'allproj-')));
  const script = fileURLToPath(new URL('../memory-semantic.mjs', import.meta.url));
  try {
    const r = spawnSync('node', [script, '--vault', tmp, '--index', '--all-projects'], {
      env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_MEMORY_HOME: path.join(tmp, 'state') },
      encoding: 'utf8',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /--all-projects works only with --query/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a query for a slug with no index says so and creates no db file', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noindex-')));
  const home = path.join(tmp, 'home');
  const state = path.join(tmp, 'state');
  const vault = path.join(tmp, 'vault');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(vault, { recursive: true });
  const script = fileURLToPath(new URL('../memory-semantic.mjs', import.meta.url));
  try {
    for (const mode of [['--query', 'anything'], ['--coverage']]) {
      const r = spawnSync('node', [script, '--vault', vault, '--slug', 'ghost-slug', ...mode], {
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_MEMORY_HOME: state },
        encoding: 'utf8',
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /no index for ghost-slug — run --index first/);
    }
    const ce = spawnSync(
      'node',
      [script, '--vault', vault, '--slug', 'ghost-slug', '--check-embedding'],
      {
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_MEMORY_HOME: state },
        encoding: 'utf8',
        timeout: 120000,
      },
    );
    assert.doesNotMatch(ce.stdout + ce.stderr, /no index for/);
    const dbDir = path.join(state, 'db');
    const left = fs.existsSync(dbDir) ? fs.readdirSync(dbDir) : [];
    assert.deepEqual(
      left.filter((f) => f.endsWith('.db')),
      [],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The server half of crossProjectRecall: one ranking over every project, with the project kept.
test('mergeProjectRows: one search finds another project, same-named notes stay apart, shared once', () => {
  const vec = (/** @type {number} */ x) => {
    const f = new Float32Array(DIM);
    f[0] = x;
    return new Uint8Array(f.buffer);
  };
  /** @param {string} note @param {string} layer @param {string} text @param {number} x */
  const row = (note, layer, text, x) => ({ note, layer, heading: '(card)', text, vec: vec(x) });
  const shared = row('wiki-page', 'Personal', 'wiki-page\nshared everywhere', 0.1);
  const merged = mergeProjectRows([
    ['home', [row('readme', 'Memory', 'readme\nhome notes', 0.2), shared]],
    [
      'frontend',
      [row('jira-403', 'Memory', 'jira-403\nopen the browser first on a jira 403', 0.9), shared],
    ],
    ['other', [row('readme', 'Memory', 'readme\nother notes', 0.3)]],
  ]);
  assert.equal(
    merged.filter((r) => r.layer === 'Personal').length,
    1,
    'shared layers are kept once',
  );
  assert.equal(merged.filter((r) => r.name === 'readme').length, 2, 'same name, two projects');

  const index = buildBundle('*', '/d', merged, { lexMode: 'chunk', dim: DIM });
  const qvec = new Float32Array(DIM);
  qvec[0] = 1;
  const [top] = searchIn(index, 'jira 403 browser', qvec, 3);
  assert.deepEqual([top.r.name, top.r.project, top.r.layer], ['jira-403', 'frontend', 'Memory']);
  assert.match(index.cardByNote.get(top.r.note) ?? '', /open the browser/);
});

test('mergeProjectRows keeps a shared note from the index with the newest version, not the first', () => {
  /** @param {string} text @param {number} mtime */
  const page = (text, mtime) => ({
    note: 'wiki-page',
    layer: 'Personal',
    heading: '(card)',
    text,
    mtime,
  });
  const merged = mergeProjectRows([
    [
      'aaa-stale',
      [page('wiki-page\nold text', 100), { ...page('old section', 100), heading: 'A' }],
    ],
    [
      'zzz-fresh',
      [page('wiki-page\nnew text', 200), { ...page('new section', 200), heading: 'A' }],
    ],
  ]);
  assert.deepEqual(
    merged.map((r) => r.text),
    ['wiki-page\nnew text', 'new section'],
  );
});

test('parseArgs: a value flag takes the next arg, even one starting with -', () => {
  const p = parseArgs(
    ['-q', '-k is a flag?', '--vault', '/v', '-k', '3', '--tsv', 'repo'],
    (a) => a === 'repo',
  );
  assert.ok(!('error' in p));
  assert.deepEqual(p.queries, ['-k is a flag?']);
  assert.equal(p.values.get('--vault'), '/v');
  assert.equal(p.values.get('-k'), '3');
  assert.deepEqual([...p.flags], ['--tsv']);
  assert.equal(p.repo, 'repo');
});

test('parseArgs: a trailing value flag with no value is an error, not a boolean', () => {
  for (const f of ['-q', '--slug', '-k'])
    assert.deepEqual(
      parseArgs(['--json', f], () => false),
      { error: `${f} needs a value` },
    );
});

test('every val() name in the entry is a VALUE_FLAG, or its value would be dropped', () => {
  const src = fs.readFileSync(
    fileURLToPath(new URL('../memory-semantic.mjs', import.meta.url)),
    'utf8',
  );
  const names = [...src.matchAll(/\bval\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(names.length >= 5, `found only ${names.length} val() calls — the scan broke`);
  assert.deepEqual(
    names.filter((n) => !VALUE_FLAGS.has(n)),
    [],
  );
});
