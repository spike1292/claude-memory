import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rerank } from './rerank.mjs';

test('rerank orders by score, keeps fused order on ties, cuts to k', async () => {
  const score = /** @type {Record<string, number>} */ ({ a: -1, b: 2, c: 0, d: 0 });
  const top = ['a', 'b', 'c', 'd'].map((note, i) => ({
    r: { note, text: note, heading: 'match', layer: 'Patterns' },
    s: 1 - i / 10,
  }));
  const cardByNote = new Map(top.map(({ r }) => [r.note, 'card']));
  const out = await rerank(
    { cardByNote },
    top,
    'query',
    {
      async score(q, passage) {
        assert.equal(q, 'query');
        assert.match(passage, /^card\n[abcd]$/);
        return score[passage.at(-1) ?? ''];
      },
    },
    3,
  );
  assert.deepEqual(
    out.map(({ r, s }) => [r.note, s]),
    [
      ['b', 2],
      ['c', 0],
      ['d', 0],
    ],
  );
});
