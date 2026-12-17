// Tests for hooks/lib/distill-gate.mjs. Run: node --test hooks/lib/distill-gate.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gatePlan,
  gateOutcome,
  GATE_REASONS,
  MIN_MESSAGES,
  STOP_MIN_MESSAGES,
  STOP_DEBOUNCE_SECONDS,
  recordRun,
  copilotTranscript,
} from './distill-gate.mjs';

const transcriptWith = (/** @type {number} */ lines) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-gate-'));
  const f = path.join(d, 'transcript.jsonl');
  fs.writeFileSync(f, '{}\n'.repeat(lines));
  return f;
};

test('gatePlan refuses to distil its own extractor run', () => {
  // The headless extractor is a `claude` session whose Stop fires this hook again. Without the
  // guard the distiller distils its own distillation, recursively, at one LLM call per level.
  const prev = process.env.CLAUDE_DISTILL_CHILD;
  process.env.CLAUDE_DISTILL_CHILD = '1';
  try {
    const p = gatePlan({ hook_event_name: 'SessionEnd', transcript_path: transcriptWith(500) });
    assert.strictEqual(p.run, false);
    assert.strictEqual(p.reason, 'child run');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_DISTILL_CHILD;
    else process.env.CLAUDE_DISTILL_CHILD = prev;
  }
});

test('gatePlan honours Claude Code stop_hook_active', () => {
  const p = /** @type {import('./distill-gate.mjs').SkipGate} */ (
    gatePlan({
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: transcriptWith(500),
    })
  );
  assert.strictEqual(p.run, false);
  assert.strictEqual(p.reason, 'stop_hook_active');
});

test('gatePlan needs a transcript that exists', () => {
  assert.strictEqual(
    /** @type {import('./distill-gate.mjs').SkipGate} */ (
      gatePlan({ hook_event_name: 'SessionEnd', cwd: '/some/project' })
    ).reason,
    'no transcript path',
  );
  assert.strictEqual(
    /** @type {import('./distill-gate.mjs').SkipGate} */ (
      gatePlan({
        hook_event_name: 'SessionEnd',
        cwd: '/some/project',
        transcript_path: '/nope/nope.jsonl',
      })
    ).reason,
    GATE_REASONS.noPrompt,
    'Claude Code writes no transcript before the first prompt, so an empty session has none',
  );
  assert.strictEqual(
    /** @type {import('./distill-gate.mjs').SkipGate} */ (
      gatePlan({ hook_event_name: 'Stop', cwd: '/some/project', transcript_path: '/nope/n.jsonl' })
    ).reason,
    GATE_REASONS.badTranscript,
    'Stop fires after a turn, so its transcript must exist',
  );
});

test('a Copilot CLI SessionEnd finds its transcript from the session id (#217)', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-'));
  const prev = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = path.join(home, 'session-state', 'abc-123', 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n'.repeat(500));
  const end = { hook_event_name: 'SessionEnd', cwd: '/some/project', session_id: 'abc-123' };

  const plan = gatePlan(end);
  assert.strictEqual(plan.run, true);
  assert.strictEqual(/** @type {any} */ (plan).transcript, file);
  assert.strictEqual(copilotTranscript({ ...end, hook_event_name: 'Stop' }), undefined);
  assert.strictEqual(copilotTranscript({ ...end, session_id: '../abc-123' }), undefined);
  assert.strictEqual(
    /** @type {any} */ (gatePlan({ ...end, session_id: 'other' })).reason,
    GATE_REASONS.noTranscript,
  );
});

test('a SessionEnd before the first prompt reaches --hooks as debounced, not a missing dep (#203)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distillgate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '../distill-session.mjs');
  const { CLAUDE_DISTILL_CHILD: _c, CBM_GRAPHGEN_CHILD: _g, ...env } = process.env;
  execFileSync(process.execPath, [entry], {
    input: JSON.stringify({
      hook_event_name: 'SessionEnd',
      session_id: 'sess-empty',
      cwd: root,
      transcript_path: path.join(root, 'never-written.jsonl'),
    }),
    stdio: 'pipe',
    env: { ...env, HOME: root, CLAUDE_MEMORY_HOME: path.join(root, 'state') },
  });
  const { report } = await import('../../scripts/lib/hook-stats.mjs');
  const out = report({
    logDir: path.join(root, 'state', 'logs'),
    manifest: path.join(path.dirname(fileURLToPath(import.meta.url)), '../hooks.json'),
  });
  const rows = out.split('\n').filter((l) => l.includes('distill-session · SessionEnd'));
  assert.ok(
    rows.some((l) => /\sdebounced\s+1\s/.test(l) && l.includes(GATE_REASONS.noPrompt)),
    rows.join('\n'),
  );
});

test('gatePlan needs cwd, not just a transcript — a payload missing it is treated as the same outage as a missing transcript', () => {
  const t = transcriptWith(500);
  assert.strictEqual(
    /** @type {import('./distill-gate.mjs').SkipGate} */ (
      gatePlan({ hook_event_name: 'SessionEnd', transcript_path: t })
    ).reason,
    'no cwd',
  );
  assert.strictEqual(
    gatePlan({ hook_event_name: 'SessionEnd', transcript_path: t, cwd: '/some/project' }).run,
    true,
  );
});

test('MEMORY_MACHINE_RUN labels a run without switching the distiller off', () => {
  const prev = process.env.MEMORY_MACHINE_RUN;
  process.env.MEMORY_MACHINE_RUN = '1';
  try {
    const p = gatePlan({
      hook_event_name: 'SessionEnd',
      transcript_path: transcriptWith(500),
      cwd: '/some/project',
    });
    assert.strictEqual(p.run, true);
  } finally {
    if (prev === undefined) delete process.env.MEMORY_MACHINE_RUN;
    else process.env.MEMORY_MACHINE_RUN = prev;
  }
});

test('SessionEnd distils any non-trivial session; Stop does not', () => {
  const short = transcriptWith(MIN_MESSAGES + 5);
  assert.strictEqual(
    gatePlan({ hook_event_name: 'SessionEnd', cwd: '/some/project', transcript_path: short }).run,
    true,
    'SessionEnd is authoritative',
  );
  // Stop fires constantly during normal work — it is a crash fallback, not a second trigger.
  const p = gatePlan({ hook_event_name: 'Stop', cwd: '/some/project', transcript_path: short });
  assert.strictEqual(p.run, false);
  assert.strictEqual(p.reason, 'stop: session too short');
});

test('a trivial session is skipped on every event', () => {
  const tiny = transcriptWith(MIN_MESSAGES - 1);
  for (const ev of ['SessionEnd', 'Stop']) {
    const p = gatePlan({ hook_event_name: ev, cwd: '/some/project', transcript_path: tiny });
    assert.strictEqual(p.run, false, ev);
    assert.strictEqual(p.reason, 'trivial session', ev);
  }
});

test('Stop distils a LONG session, then debounces it', () => {
  const long = transcriptWith(STOP_MIN_MESSAGES + 1);
  const sid = `gate-test-${process.pid}`;
  const now = 1_700_000_000;
  const cwd = '/some/project';

  const first = gatePlan(
    { hook_event_name: 'Stop', cwd, transcript_path: long, session_id: sid },
    { now },
  );
  assert.strictEqual(first.run, true, 'no marker yet — must run');

  fs.writeFileSync(first.marker, `${now}\n`);
  try {
    const soon = gatePlan(
      { hook_event_name: 'Stop', cwd, transcript_path: long, session_id: sid },
      { now: now + STOP_DEBOUNCE_SECONDS - 1 },
    );
    assert.strictEqual(soon.run, false);
    assert.strictEqual(soon.reason, 'stop: debounced');

    const later = gatePlan(
      { hook_event_name: 'Stop', cwd, transcript_path: long, session_id: sid },
      { now: now + STOP_DEBOUNCE_SECONDS },
    );
    assert.strictEqual(later.run, true, 'the window is open at exactly the boundary');

    // A timestamp-only marker, as written before #139, carries no line count: SessionEnd runs.
    const end = gatePlan(
      { hook_event_name: 'SessionEnd', cwd, transcript_path: long, session_id: sid },
      { now: now + 1 },
    );
    assert.strictEqual(end.run, true);
  } finally {
    fs.rmSync(first.marker, { force: true });
  }
});

test('SessionEnd stands down after a Stop run that already covered the transcript (#139)', () => {
  const sid = `gate-end-test-${process.pid}`;
  const now = 1_700_000_000;
  const cwd = '/some/project';
  const stop = gatePlan(
    {
      hook_event_name: 'Stop',
      cwd,
      transcript_path: transcriptWith(STOP_MIN_MESSAGES + 1),
      session_id: sid,
    },
    { now },
  );
  assert.strictEqual(stop.run, true);
  if (!stop.run) return;
  recordRun(stop);
  try {
    const end = (/** @type {number} */ lines) =>
      gatePlan(
        {
          hook_event_name: 'SessionEnd',
          cwd,
          transcript_path: transcriptWith(lines),
          session_id: sid,
        },
        { now: now + 22 },
      );
    const covered = end(STOP_MIN_MESSAGES + 3);
    assert.strictEqual(covered.run, false);
    assert.strictEqual(gateOutcome(covered), 'debounced');
    assert.strictEqual(
      end(STOP_MIN_MESSAGES + 1 + MIN_MESSAGES).run,
      true,
      'a real tail of new lines still distils',
    );
    assert.strictEqual(end(MIN_MESSAGES + 5).run, true, 'a shorter transcript is not covered');
  } finally {
    fs.rmSync(stop.marker, { force: true });
    fs.rmSync(stop.linesMarker, { force: true });
  }
});

test('SessionEnd without a session id is never stood down by another id-less session', () => {
  const cwd = '/some/project';
  const first = gatePlan(
    { hook_event_name: 'SessionEnd', cwd, transcript_path: transcriptWith(MIN_MESSAGES + 5) },
    { now: 1_700_000_000 },
  );
  assert.strictEqual(first.run, true);
  if (!first.run) return;
  recordRun(first);
  try {
    const next = gatePlan(
      { hook_event_name: 'SessionEnd', cwd, transcript_path: transcriptWith(MIN_MESSAGES + 6) },
      { now: 1_700_000_100 },
    );
    assert.strictEqual(next.run, true);
  } finally {
    fs.rmSync(first.marker, { force: true });
    fs.rmSync(first.linesMarker, { force: true });
  }
});

test('gateOutcome tells a guard from a decision from a debounce', () => {
  // These are the three states that look identical from outside the hook: it exited 0 and printed
  // nothing. Which one it was is the difference between "working as designed" and "off for weeks".
  // Through the CONSTANTS, not through literals: gatePlan() and gateOutcome() have to agree, and a
  // test written against a copy of the string cannot see them stop agreeing.
  assert.strictEqual(gateOutcome({ run: false, reason: GATE_REASONS.child }), 'child-guard');
  assert.strictEqual(gateOutcome({ run: false, reason: GATE_REASONS.stopActive }), 'child-guard');
  assert.strictEqual(gateOutcome({ run: false, reason: GATE_REASONS.debounced }), 'debounced');
  // And end to end for the one branch that needs no fixture, so the wiring itself is exercised.
  process.env.CLAUDE_DISTILL_CHILD = '1';
  try {
    assert.strictEqual(gateOutcome(gatePlan({})), 'child-guard');
  } finally {
    delete process.env.CLAUDE_DISTILL_CHILD;
  }

  // A transcript that never arrives is this hook's missing dependency, not a quiet decision: if
  // Claude Code stopped sending the path, distillation would stop forever while every line said
  // `ran`.
  assert.strictEqual(
    gateOutcome({ run: false, reason: GATE_REASONS.noTranscript }),
    'noop-missing-dep',
  );
  assert.strictEqual(
    gateOutcome({ run: false, reason: GATE_REASONS.badTranscript }),
    'noop-missing-dep',
  );
  const ran = /** @type {const} */ ({
    run: true,
    transcript: '/t',
    marker: '/m',
    linesMarker: '/l',
    now: 1,
    lines: 60,
  });
  assert.strictEqual(
    gateOutcome({ ...ran, spawned: true }),
    'spawned',
    'the gate never claims to have done the work — the worker line says that',
  );
  // And it never claims to have spawned what it failed to spawn. detach() reports a failed fork
  // with a null pid; treating that as `spawned` is a healthy column over a dead distiller.
  assert.strictEqual(gateOutcome({ ...ran, spawned: false }), 'error');
});

test('every reason gatePlan can return is one gateOutcome actually recognises', () => {
  // The round trip, not the two halves separately. Round 5 added `stopShort` to the mapper and left
  // the plan emitting the literal, so the branch it shipped to fix never fired — with both existing
  // tests green, because one asserts the literal and the other only ever feeds in constants.
  const seen = new Set(Object.values(GATE_REASONS));
  const src = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'distill-gate.mjs'),
    'utf8',
  );
  const from = src.indexOf('export function gatePlan');
  const to = src.indexOf('export function gate(');
  const planBody = from === -1 || to === -1 ? '' : src.slice(from, to);
  // A scan that silently covers NOTHING is the failure this test was written to prevent, one level
  // up: rename gatePlan and `slice(-1, n)` returns '', matchAll finds nothing, and the test goes
  // green over a body it never read.
  assert.ok(
    planBody.includes('GATE_REASONS.'),
    'the scan found gatePlan and it uses the constants',
  );

  // Every quoting form, not just the single quotes prettier happens to produce today: a template
  // literal (`stop: ${n} lines`) would evade a quote-only scan and reach gateOutcome unrecognised.
  for (const m of planBody.matchAll(/reason:\s*(['"`])((?:(?!\1).)*)\1/g))
    assert.fail(`gatePlan returns the literal ${JSON.stringify(m[2])} — use GATE_REASONS`);

  // And the stand-downs really do map away from `ran`, which is documented as "did its work".
  for (const r of [
    GATE_REASONS.stopShort,
    GATE_REASONS.trivial,
    GATE_REASONS.debounced,
    GATE_REASONS.endCovered,
    GATE_REASONS.noPrompt,
  ])
    assert.strictEqual(gateOutcome({ run: false, reason: r }), 'debounced', r);
  // A transcript that is absent, unreadable, or not a file at all is the same outage — and so is a
  // payload missing cwd: the gate itself still never blocks, it just declines to spawn.
  for (const r of [
    GATE_REASONS.noTranscript,
    GATE_REASONS.badTranscript,
    GATE_REASONS.notAFile,
    GATE_REASONS.noCwd,
  ])
    assert.strictEqual(gateOutcome({ run: false, reason: r }), 'noop-missing-dep', r);
  assert.ok(seen.size >= 6, 'the constant table still covers every branch');
});
