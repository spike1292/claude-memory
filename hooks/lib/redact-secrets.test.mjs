// Tests for hooks/lib/redact-secrets.mjs. Run: node --test hooks/lib/redact-secrets.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import { redactSecrets, redactDeep, REDACTED } from './redact-secrets.mjs';
import { SECRETS, tail } from './redact-secrets.fixtures.mjs';

test('every well-known credential shape is replaced by the marker, and counted', () => {
  for (const [name, s] of Object.entries(SECRETS)) {
    const r = redactSecrets(`before ${s} after`);
    assert.strictEqual(r.text, `before ${REDACTED} after`, name);
    assert.strictEqual(r.count, 1, name);
  }
  const all = Object.values(SECRETS).join('\n');
  const r = redactSecrets(all);
  assert.strictEqual(r.count, Object.keys(SECRETS).length);
  for (const s of Object.values(SECRETS)) assert.ok(!r.text.includes(s));
});

test('a private key block cut off before its END line is still removed to the end of the text', () => {
  const cut = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXkt' + tail(30);
  assert.deepStrictEqual(redactSecrets(`x ${cut}`), { text: `x ${REDACTED}`, count: 1 });
});

test('hashes, commit SHAs and ordinary hyphenated prose survive untouched', () => {
  const keep = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b landed',
    'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'the task-runner uses a risk-based desk-top approach',
    'ask-me-anything and whisk-based mixing, sk-short',
    'an AKIA mention, a ghp_ prefix and glpat- alone',
    'eyJ alone is not a JWT, nor is eyJabc.def',
  ].join('\n');
  assert.deepStrictEqual(redactSecrets(keep), { text: keep, count: 0 });
});

test('redactDeep rewrites every string in a parsed answer and sums the count', () => {
  const r = redactDeep({
    patterns: [{ title: `uses ${SECRETS.ghp}`, aliases: [SECRETS.aws, 'plain'], n: 3 }],
    mistakes: [],
  });
  assert.strictEqual(r.count, 2);
  assert.deepStrictEqual(r.value, {
    patterns: [{ title: `uses ${REDACTED}`, aliases: [REDACTED, 'plain'], n: 3 }],
    mistakes: [],
  });
});
