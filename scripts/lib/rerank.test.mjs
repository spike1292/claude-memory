import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rerank } from './rerank.mjs';

test('rerank orders by score, keeps fused order on ties, cuts to k', async () => {
  const score = /** @type {Record<string, number>} */ ({ a: 0.1, b: 0.9, c: 0.5, d: 0.5 });
  const out = await rerank(
    ['a', 'b', 'c', 'd'],
    (h) => h,
    async (t) => score[t],
    3,
  );
  assert.deepEqual(out, ['b', 'c', 'd']);
});
