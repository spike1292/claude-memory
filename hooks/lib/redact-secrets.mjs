// Credential redaction for the distiller: well-known token prefixes only. No entropy heuristic —
// it would redact the commit SHAs and hashes that notes cite on purpose.

export const REDACTED = '[REDACTED]';

// The lookbehinds keep a prefix inside a word (`task-runner`, `risk-based`) from matching. A key
// block with no END line was cut short upstream, so it runs to the end of the text.
const PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/,
  /(?<![\w-])eyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]*/,
  /(?<![\w-])sk-[\w-]{20,}/,
  /(?<!\w)gh[po]_[A-Za-z0-9]{20,}/,
  /(?<!\w)github_pat_\w{20,}/,
  /(?<![\w-])glpat-[\w-]{20,}/,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
  /(?<![\w-])xox[abpr]-[A-Za-z0-9-]{10,}/,
];
const SECRET = new RegExp(PATTERNS.map((p) => p.source).join('|'), 'g');

/**
 * @param {string} text
 * @returns {{ text: string, count: number }}
 */
export function redactSecrets(text) {
  let count = 0;
  const out = text.replace(SECRET, () => {
    count++;
    return REDACTED;
  });
  return { text: out, count };
}

/**
 * Every string inside a parsed model answer, redacted.
 *
 * @template T
 * @param {T} value
 * @returns {{ value: T, count: number }}
 */
export function redactDeep(value) {
  let count = 0;
  /** @param {unknown} v @returns {unknown} */
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = redactSecrets(v);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: /** @type {T} */ (walk(value)), count };
}
