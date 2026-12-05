// Fake credentials for the redaction tests, one per shape redactSecrets() knows. Built at run
// time, never written whole: a literal token in a pushed file trips GitHub's push protection.

/** @param {number} n */
export const tail = (n) => 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY'.repeat(4).slice(0, n);

export const SECRETS = {
  anthropic: 'sk-' + 'ant-api03-' + tail(40),
  openai: 'sk-' + 'proj-' + tail(40),
  ghp: 'gh' + 'p_' + tail(36),
  gho: 'gh' + 'o_' + tail(36),
  githubPat: 'github' + '_pat_' + tail(22) + '_' + tail(40),
  gitlab: 'gl' + 'pat-' + tail(20),
  aws: 'AK' + 'IA' + 'IOSFODNN7EXAMPLE',
  slack: 'xo' + 'xb-' + '1234567890-' + tail(24),
  privateKey:
    '-----BEGIN ' +
    'RSA PRIVATE KEY-----\nMIIEow' +
    tail(30) +
    '\n' +
    tail(30) +
    '\n-----END RSA PRIVATE KEY-----',
  jwt: 'ey' + 'JhbGciOiJIUzI1NiJ9.' + 'ey' + 'JzdWIiOiIxMjM0NTY3ODkwIn0.' + tail(43),
};
