// Tests for hooks/lib/paths.mjs. Run: node --test hooks/lib/paths.test.mjs
//
// The oracle used to be vault-env.sh — every project-key assertion ran the shell and compared.
// That stopped meaning anything on 2026-08-18, when resolution became single-implementation and
// the shell started ASKING Node: the comparison would have passed by construction while testing
// nothing. The oracle is now the EXPECTED KEY, written out, plus a table over the URL shapes the
// old sed pipeline handled.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync as run } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normaliseRemote,
  legacyKey,
  claudeProjectsKey,
  requireProjectKey,
  fileQuery,
} from './paths.mjs';

const MODULE = fileURLToPath(new URL('./paths.mjs', import.meta.url));

test('paths', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-'));
  process.env.CLAUDE_MEMORY_HOME = path.join(tmp, 'state');

  // A fresh process per call — short-lived hooks are the whole reason the disk cache exists,
  // and an in-process Map would hide every bug this is meant to catch.
  const fresh = (/** @type {string} */ d) =>
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const p=await import(${JSON.stringify(MODULE)});` +
          `console.log(p.projectKey(${JSON.stringify(d)}))`,
      ],
      { encoding: 'utf8', env: process.env },
    ).trim();

  // ONE subtest on purpose, not four. The remote changes below must land in the SAME SECOND as the
  // write before them — that is the whole point, since whole-second mtime alone cannot see them.
  // Splitting them would let seconds tick over between steps, mtime would start discriminating, and
  // the size/inode assertions would keep passing while no longer testing what they claim.
  await t.test('project-key cache tracks the shell across same-second remote changes', () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    run('git', ['init', '-q', repo]);
    run('git', [
      '-C',
      repo,
      'remote',
      'add',
      'origin',
      'https://gitlab.example.com/Team/Alpha.git',
    ]);
    const ALPHA = 'gitlab.example.com-team-alpha';
    assert.strictEqual(fresh(repo), ALPHA, 'cold lookup');
    assert.strictEqual(fresh(repo), ALPHA, 'cached lookup must agree with the cold one');

    // A changed remote changes the key, and the cache must not outlive it. Size is what
    // discriminates here; this assertion failed for real when the stamp was seconds-only.
    run('git', [
      '-C',
      repo,
      'remote',
      'set-url',
      'origin',
      'https://gitlab.example.com/Team/Beta.git',
    ]);
    assert.strictEqual(
      fresh(repo),
      'gitlab.example.com-team-beta',
      'same-second remote change must invalidate — this is what the size is for',
    );

    // The nastiest shape: same second AND identical byte length, so neither mtime nor size moves.
    // Only the inode does. This is the case a seconds-only stamp would have missed forever.
    run('git', [
      '-C',
      repo,
      'remote',
      'set-url',
      'origin',
      'https://gitlab.example.com/Team/Beto.git',
    ]);
    assert.strictEqual(
      fresh(repo),
      'gitlab.example.com-team-beto',
      'same-second, same-length remote change must invalidate — this is what the inode is for',
    );

    const sub = path.join(repo, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    assert.strictEqual(
      fresh(sub),
      'gitlab.example.com-team-beto',
      'a subdirectory must key to the same project',
    );
  });

  await t.test('a non-git dir falls back to the path slug', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    assert.strictEqual(fresh(plain), legacyKey(plain), 'non-git dir falls back to the path slug');
  });

  await t.test(
    "claudeProjectsKey() matches Claude Code's ~/.claude/projects/<slug>/ naming",
    () => {
      // Pinned against real folder names on disk (#199): Claude Code turns `_` into `-` as well.
      const cases = /** @type {const} */ ([
        [
          '/Users/bob/.some-tool/worktrees/1mjlho15/mindless-jaguar',
          '-Users-bob--some-tool-worktrees-1mjlho15-mindless-jaguar',
        ],
        [
          '/private/var/folders/4c/1pby5bdx06zf7j_50pp8w1700000gp-T',
          '-private-var-folders-4c-1pby5bdx06zf7j-50pp8w1700000gp-T',
        ],
        ['/Users/bob/My Projects/a_b.c', '-Users-bob-My-Projects-a-b-c'],
      ]);
      for (const [input, expected] of cases) {
        assert.strictEqual(claudeProjectsKey(input), expected, input);
      }
    },
  );

  await t.test('legacyKey() keeps `_`: it names vault folders, which are never renamed', () => {
    const cases = /** @type {const} */ ([
      [
        '/Users/bob/.some-tool/worktrees/1mjlho15/mindless-jaguar',
        '-Users-bob--some-tool-worktrees-1mjlho15-mindless-jaguar',
      ],
      [
        '/Users/bob/.claude/plugins/cache/claude-memory/memory-0.6.0',
        '-Users-bob--claude-plugins-cache-claude-memory-memory-0-6-0',
      ],
      [
        '/private/var/folders/4c/abc123xy_z9900011122gp/T',
        '-private-var-folders-4c-abc123xy_z9900011122gp-T',
      ],
    ]);
    for (const [input, expected] of cases) {
      assert.strictEqual(legacyKey(input), expected, input);
    }
  });

  await t.test('a repo with NO origin remote keys on the directory name, lowercased only', () => {
    // The shell this replaced ran `basename "$_top" | tr 'A-Z' 'a-z'` on this branch. The
    // 2026-08-18 port ran the whole normaliseRemote() pipeline instead, which also strips a
    // trailing `.git` — silently re-keying such a repo to a DIFFERENT vault folder. `.git` in the
    // name is what makes this visible; the lowercase is what the branch is actually for.
    const bare = path.join(tmp, 'Foo.git');
    fs.mkdirSync(bare);
    run('git', ['init', '-q', bare]);
    assert.strictEqual(fresh(bare), 'foo.git', 'must NOT strip .git — this is not a remote URL');
  });

  await t.test('a corrupt cache recomputes instead of throwing', () => {
    // This runs inside hooks, so it must never throw.
    const repo = path.join(tmp, 'repo');
    const cf = path.join(
      /** @type {string} */ (process.env.CLAUDE_MEMORY_HOME),
      'cache',
      'project-keys.json',
    );
    fs.mkdirSync(path.dirname(cf), { recursive: true });
    fs.writeFileSync(cf, '{ not json');
    assert.strictEqual(
      fresh(repo),
      'gitlab.example.com-team-beto',
      'corrupt cache must recompute, not throw — this runs inside hooks',
    );
  });

  fs.rmSync(tmp, { recursive: true, force: true });
});

// The five `sed -e` expressions this replaced, one case each. Ported 2026-08-18; before that the
// only check on them was that Node forked bash to run the same pipeline.
test('normaliseRemote reproduces the sed pipeline', () => {
  const cases = [
    ['https://gitlab.example.com/Team/Alpha.git', 'gitlab.example.com-team-alpha'],
    ['git://example.com/a/b.git', 'example.com-a-b'],
    // scp syntax: the FIRST colon becomes a slash, and only the first (sed had no /g).
    ['git@github.com:spike1292/claude-memory.git', 'github.com-spike1292-claude-memory'],
    ['ssh://git@example.com:22/a/b.git', 'example.com-22-a-b'],
    // Credentials are stripped, never keyed on.
    ['https://user:token@example.com/a/b.git', 'example.com-a-b'],
    ['https://example.com/a/b/', 'example.com-a-b'],
    ['https://example.com/a/b///', 'example.com-a-b'],
    ['https://example.com/a/b', 'example.com-a-b'],
  ];
  for (const [url, want] of cases) assert.strictEqual(normaliseRemote(url), want, url);
});

test('normaliseRemote lowercases ASCII ONLY, like tr A-Z a-z', () => {
  // The porting hazard: toLowerCase() is unicode-aware and would map these, where the shell's
  // `tr 'A-Z' 'a-z'` leaves them alone. A host with a non-ASCII capital would key differently on
  // the two sides and silently split one project's vault folder in two.
  assert.strictEqual(normaliseRemote('https://EXAMPLE.com/A/B'), 'example.com-a-b');
  assert.strictEqual(normaliseRemote('https://exämple.com/Ä/b'), 'exämple.com-Ä-b');
  assert.strictEqual(normaliseRemote('https://example.com/İ/b'), 'example.com-İ-b');
});

// logRetentionDays — the knob that decides what gets DELETED, so every failure direction is tested,
// not just the happy one. It sits beside serveIdleMs/modelIdleMs in kind but not in guard: those
// use `positiveMs`, which rejects 0, and 0 is a legitimate retention (keep today only).
//
// In a SUBPROCESS because `config()` memoises for the life of the process, so the config.json arm
// cannot be reached twice in one. (`import('./paths.mjs?x=1')` busts that cache but `tsc` cannot
// resolve a query string, and CI fails on any diagnostic.) The subprocess is also the honest test:
// a hook is a fresh process, which is the only way this value is ever read.
/** @param {Record<string, string>} env @returns {string} */
const retentionIn = (env) =>
  run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import(${JSON.stringify(MODULE)}).then((m) => console.log(m.logRetentionDays()))`,
    ],
    {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    },
  ).trim();

test('logRetentionDays: env wins, then config, then a sane default', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-'));
  const withHome = /** @param {Record<string, string>} e */ (e) => ({
    CLAUDE_MEMORY_HOME: home,
    ...e,
  });
  const clearEnv = { MEMORY_LOG_RETENTION_DAYS: '' };

  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  assert.equal(retentionIn(withHome(clearEnv)), '30', 'default is 30 days');

  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ logRetentionDays: 7 }));
  assert.equal(retentionIn(withHome(clearEnv)), '7', 'config.json is read');
  assert.equal(retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: '3' })), '3', 'env beats config');

  assert.equal(
    retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: '0' })),
    '0',
    '0 is a value, not a typo: keep today only',
  );

  // Anything that is not digits falls back to the default. `Number(' ')` is 0 and `Number('1e9')`
  // is a billion, and both passed an `isInteger && >= 0` guard in the first draft of this function
  // — the first deletes every log but today's, the second is the "widen to everything" direction.
  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  // Digits, but not a number of days anything can make a date from. CLAMPED to a century, never
  // rejected: falling back to 30 would delete a month of logs for someone asking to delete none,
  // and returning it as-is made the cutoff throw and abandon the pass — which stopped it sweeping
  // its own day-claim markers, so logs/ grew a dotfile a day.
  for (const huge of ['999999999999', '99999999999999999999', '40000']) {
    assert.equal(retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: huge })), '36500', huge);
  }
  assert.equal(
    retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: '  7  ' })),
    '7',
    'a value a human typed with spaces is that value',
  );
  // Leading zeros are a VALUE, not a length. A length-first clamp read this as ten characters and
  // gave a century to someone asking for a week — retention silently doing nothing. Every huge
  // value above passes with that branch restored, so this is the assertion that rules it out.
  assert.equal(retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: '0000000007' })), '7');

  for (const bad of [' ', '1e9', '-1', 'thirty', '7.5', '0x10']) {
    assert.equal(
      retentionIn(withHome({ MEMORY_LOG_RETENTION_DAYS: bad })),
      '30',
      `"${bad}" must fall back to the default`,
    );
  }
});

/** @param {string} home @param {unknown} cfg @param {string} rel @param {Record<string, string>} [env] */
const windowIn = (home, cfg, rel, env = { MEMORY_FRESHNESS_DAYS: '' }) => {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg));
  return run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import(${JSON.stringify(MODULE)}).then((m) => console.log(JSON.stringify(m.freshnessWindow(${JSON.stringify(rel)}))))`,
    ],
    { env: { ...process.env, CLAUDE_MEMORY_HOME: home, ...env }, encoding: 'utf8' },
  ).trim();
};

test('freshnessWindow: longest folder prefix wins, then default, then 90', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'freshness-'));
  const rel = 'Memory/proj/note.md';
  const w = (/** @type {number} */ days, /** @type {string} */ folder) =>
    JSON.stringify({ days, folder });

  assert.equal(windowIn(home, {}, rel), w(90, 'default'));
  assert.equal(windowIn(home, { freshnessDays: 30 }, rel), w(30, 'default'));
  assert.equal(windowIn(home, { freshnessDays: { default: 45 } }, rel), w(45, 'default'));
  const per = { freshnessDays: { default: 45, Memory: 60, 'Memory/proj': 120, Mem: 1 } };
  assert.equal(windowIn(home, per, rel), w(120, 'Memory/proj'));
  assert.equal(windowIn(home, per, 'Memory/other/n.md'), w(60, 'Memory'));
  assert.equal(windowIn(home, per, 'Memoryless/n.md'), w(45, 'default'), 'prefix is a folder');
  assert.equal(windowIn(home, per, 'Insights/proj/n.md'), w(45, 'default'));
  assert.equal(
    windowIn(home, { freshnessDays: 30 }, rel, { MEMORY_FRESHNESS_DAYS: '7' }),
    w(7, 'default'),
  );

  for (const bad of ['thirty', ' ', '-1', null, { Memory: 'x' }])
    assert.equal(
      windowIn(home, { freshnessDays: bad }, rel),
      w(90, 'default'),
      JSON.stringify(bad),
    );
});

// Subprocess for the same reason retentionIn() is: config() memoises per process.
/** @param {Record<string, string>} env @returns {{ok: true, v: string} | {ok: false, msg: string}} */
const requireVaultIn = (env) =>
  JSON.parse(
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import(${JSON.stringify(MODULE)}).then((m) => {` +
          `try { console.log(JSON.stringify({ ok: true, v: m.requireVault() })); }` +
          `catch (e) { console.log(JSON.stringify({ ok: false, msg: e.message })); }` +
          `})`,
      ],
      { env: { ...process.env, ...env }, encoding: 'utf8' },
    ).trim(),
  );

test('requireVault: env or config.json only, throws rather than defaulting', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'require-vault-'));
  const withHome = /** @param {Record<string, string>} e */ (e) => ({
    CLAUDE_MEMORY_HOME: home,
    CLAUDE_VAULT: '',
    ...e,
  });

  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  const noSource = requireVaultIn(withHome({}));
  assert.equal(
    noSource.ok,
    false,
    'no env var, no config key -> throws, never the built-in default',
  );
  assert.match(/** @type {{msg: string}} */ (noSource).msg, /CLAUDE_VAULT/);
  assert.match(
    /** @type {{msg: string}} */ (noSource).msg,
    new RegExp(path.join(home, 'config.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'names the config file it looked in',
  );

  const fromEnv = requireVaultIn(withHome({ CLAUDE_VAULT: '/tmp/env-vault' }));
  assert.deepEqual(fromEnv, { ok: true, v: '/tmp/env-vault' });

  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ vault: '/tmp/config-vault' }));
  const fromConfig = requireVaultIn(withHome({}));
  assert.deepEqual(fromConfig, { ok: true, v: '/tmp/config-vault' });
});

test('requireProjectKey: a path-shaped key needs a folder in any layer', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'require-key-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  assert.strictEqual(requireProjectKey('github.com-x-y', vault), 'github.com-x-y');
  assert.throws(
    () => requireProjectKey('-Users-me-client', vault),
    (/** @type {Error} */ e) =>
      /no vault folder/.test(e.message) && !e.message.includes('-Users-me'),
    'the message reaches --hooks, so it must not carry the path slug',
  );
  for (const layer of ['Memory', 'Insights', 'Logs', 'Graph']) {
    const key = `-gone-${layer}`;
    assert.throws(() => requireProjectKey(key, vault), /no vault folder/, layer);
    fs.mkdirSync(path.join(vault, layer, key), { recursive: true });
    assert.strictEqual(requireProjectKey(key, vault), key, layer);
  }
});

test('fileQuery names the path, its directories and the nearest package (#226)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filequery-')));
  try {
    fs.mkdirSync(path.join(root, 'web', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'web', 'package.json'), '{"name":"@acme/web"}');
    const want = 'web src cart.ts @acme/web';
    assert.strictEqual(fileQuery('web/src/cart.ts', root), want);
    assert.strictEqual(fileQuery(path.join(root, 'web', 'src', 'cart.ts'), root), want);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reranking is off by default and the environment can override config', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rerank-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  /** @param {{ MEMORY_RERANK?: string }} override */
  const enabled = (override = {}) => {
    const env = { ...process.env };
    delete env.MEMORY_RERANK;
    return run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import(${JSON.stringify(MODULE)}).then((m) => console.log(m.rerankEnabled()))`,
      ],
      { env: { ...env, CLAUDE_MEMORY_HOME: home, ...override }, encoding: 'utf8' },
    ).trim();
  };
  assert.equal(enabled(), 'false');
  assert.equal(enabled({ MEMORY_RERANK: '1' }), 'true');
  fs.writeFileSync(path.join(home, 'config.json'), '{"rerank":true}');
  assert.equal(enabled(), 'true');
  assert.equal(enabled({ MEMORY_RERANK: '0' }), 'false');
});

test('distillMaxNew: env wins, then config, then 3; 0 is a value (#268)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'maxnew-'));
  /** @param {Record<string, string>} env */
  const maxNew = (env) =>
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import(${JSON.stringify(MODULE)}).then((m) => console.log(m.distillMaxNew()))`,
      ],
      { env: { ...process.env, CLAUDE_MEMORY_HOME: home, ...env }, encoding: 'utf8' },
    ).trim();
  const clear = { MEMORY_DISTILL_MAX_NEW: '' };
  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  assert.equal(maxNew(clear), '3');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ distillMaxNew: 5 }));
  assert.equal(maxNew(clear), '5');
  assert.equal(maxNew({ MEMORY_DISTILL_MAX_NEW: '0' }), '0');
  assert.equal(maxNew({ MEMORY_DISTILL_MAX_NEW: ' ' }), '5', 'blank env is unset');
  assert.equal(maxNew({ MEMORY_DISTILL_MAX_NEW: '-1' }), '3');
  fs.rmSync(home, { recursive: true, force: true });
});
