// opencode v2 server plugin: runs the commands hooks/hooks.json names, with a Claude-shaped payload
// that carries `harness: 'opencode'`, and maps their stdout onto opencode's hooks. Loaded through
// opencode/index.js. API: `@opencode/plugin` 2.4.4, docs/usage.md#harnesses.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDir } from './paths.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** @typedef {{ command: string, timeout?: number }} HookCommand */
/** @typedef {(event: string, payload: Record<string, unknown>, tool?: string) => Promise<string>} Fire */

/**
 * The commands hooks.json runs for `event`, matcher applied to `tool` as Claude Code applies it.
 *
 * @param {string} event
 * @param {string} [tool]
 * @returns {HookCommand[]}
 */
export function commands(event, tool) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8'));
  return (manifest.hooks[event] ?? [])
    .filter(
      (/** @type {{ matcher?: string }} */ g) =>
        !g.matcher || new RegExp(`^(?:${g.matcher})$`).test(tool ?? ''),
    )
    .flatMap((/** @type {{ hooks: HookCommand[] }} */ g) => g.hooks);
}

/**
 * The context a hook's stdout carries: either output JSON shape, or plain text.
 *
 * @param {string} stdout
 */
export function contextText(stdout) {
  const t = stdout.trim();
  try {
    const o = JSON.parse(t);
    if (o && typeof o === 'object')
      return String(o.hookSpecificOutput?.additionalContext ?? o.additionalContext ?? '');
  } catch {}
  return t;
}

/**
 * One hook command, payload on stdin. Resolves its stdout, or '' on any failure: a hook must never
 * break the session.
 *
 * @param {HookCommand} hook
 * @param {Record<string, unknown>} payload
 * @returns {Promise<string>}
 */
export function runHook(hook, payload) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('sh', ['-c', hook.command], {
      cwd: String(payload.cwd ?? ROOT),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT },
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: true,
    });
    // A grandchild keeps stdout open after `sh` dies, so `close` may never come: kill the whole
    // group and answer now.
    const timer = setTimeout(
      () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {}
        resolve('');
      },
      (hook.timeout ?? 10) * 1000,
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out : '');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Never rejects: a missing or broken manifest must not fail the model request. @type {Fire} */
export async function fire(event, payload, tool) {
  try {
    const outs = await Promise.all(commands(event, tool).map((h) => runHook(h, payload)));
    return outs.map(contextText).filter(Boolean).join('\n\n');
  } catch {
    return '';
  }
}

/** `write` and `opencode.tool.edit` alike become Claude's `Write` / `Edit`. @param {string} tool */
export function toolName(tool) {
  const n = String(tool).split('.').pop() ?? '';
  return n.charAt(0).toUpperCase() + n.slice(1);
}

/** @param {unknown} content @returns {unknown[]} */
const asParts = (content) =>
  Array.isArray(content) ? content : content ? [{ type: 'text', text: String(content) }] : [];

/**
 * An opencode v2 `SessionMessageInfo` in the Claude message shape the distiller reads. User text is
 * `text`; an assistant's parts are text, reasoning or tool.
 *
 * @param {any} obj
 * @returns {{ role?: string, content?: unknown }}
 */
function opencodeMessage(obj) {
  if (obj?.type === 'user') return { role: 'user', content: String(obj.text ?? '') };
  if (obj?.type !== 'assistant') return {};
  return {
    role: 'assistant',
    content: (obj.content ?? []).flatMap((/** @type {any} */ c) =>
      c?.type === 'text'
        ? [{ type: 'text', text: c.text }]
        : c?.type === 'tool'
          ? [
              { type: 'tool_use', name: c.name },
              ...(c.state?.content ? [{ type: 'tool_result', content: c.state.content }] : []),
            ]
          : [],
    ),
  };
}

/**
 * The session's user and assistant messages as JSONL in the Claude transcript shape, so the distiller
 * reads them with its Claude reader. Other message types are left out.
 * Rewritten on every call, so the newest copy is what a worker reads.
 * ponytail: one file per session, never pruned; a detached worker may still read it after
 * SessionEnd. Add it to retention if `run/opencode/` ever grows enough to notice.
 *
 * @param {string} sessionID
 * @param {readonly unknown[]} messages
 */
export function writeTranscript(sessionID, messages) {
  const dir = path.join(stateDir('run'), 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionID.replace(/[^\w-]/g, '_')}.jsonl`);
  // A worker from the previous idle may still be reading the old copy.
  const lines = messages.map(opencodeMessage).filter((m) => m.role);
  fs.writeFileSync(
    `${file}.tmp`,
    lines.map((message) => JSON.stringify({ message })).join('\n') + '\n',
  );
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

/**
 * @param {{ fire?: Fire }} [deps]
 */
export function createPlugin({ fire: run = fire } = {}) {
  return {
    id: 'claude-memory',
    /** @param {any} ctx */
    async setup(ctx) {
      const cwd = String(ctx.location?.directory ?? process.cwd());
      /** @type {Map<string, Promise<string>>} */
      const started = new Map();
      /** @type {Map<string, string>} */
      const briefs = new Map();
      /** @type {Set<string>} */
      const seen = new Set();
      /** @param {string} sid @param {string} event */
      const base = (sid, event) => ({
        harness: 'opencode',
        session_id: sid,
        cwd,
        hook_event_name: event,
      });

      // `prompt` edits persist as the user's message, so recall only runs here; `context` injects.
      await ctx.session.hook('prompt', async (/** @type {any} */ e) => {
        const prompt = String(e.prompt?.text ?? '');
        briefs.set(
          e.sessionID,
          await run('UserPromptSubmit', { ...base(e.sessionID, 'UserPromptSubmit'), prompt }),
        );
      });

      // Runs on every model request and touches only the outgoing call, so the text is pushed
      // each time; the SessionStart hooks themselves run once per session.
      await ctx.session.hook('context', async (/** @type {any} */ e) => {
        if (!started.has(e.sessionID))
          started.set(
            e.sessionID,
            run('SessionStart', { ...base(e.sessionID, 'SessionStart'), source: 'startup' }),
          );
        for (const text of [await started.get(e.sessionID), briefs.get(e.sessionID)])
          if (text) e.system.push({ type: 'text', text });
      });

      await ctx.tool.hook('execute.after', async (/** @type {any} */ e) => {
        const file = e.input?.path ?? e.input?.filePath;
        if (e.status !== 'completed' || typeof file !== 'string') return;
        const tool = toolName(e.tool);
        const text = await run(
          'PostToolUse',
          {
            ...base(e.sessionID, 'PostToolUse'),
            tool_name: tool,
            tool_input: { file_path: path.resolve(cwd, file) },
          },
          tool,
        );
        if (text)
          e.result = {
            ...e.result,
            content: [...asParts(e.result?.content), { type: 'text', text }],
          };
      });

      /** @param {string} sid @param {string} event */
      const distill = async (sid, event) => {
        try {
          const transcript = writeTranscript(sid, await ctx.session.context({ sessionID: sid }));
          await run(event, { ...base(sid, event), transcript_path: transcript });
        } catch {}
      };

      // No session-end event exists: an idle turn is Claude's Stop (gated hard by the distiller),
      // and plugin unload stands in for SessionEnd.
      const ac = new AbortController();
      let hasStatus = false;
      (async () => {
        try {
          for await (const ev of ctx.event.subscribe({
            types: ['session.status', 'session.idle'],
            signal: ac.signal,
          })) {
            const sid = ev.data?.sessionID;
            // A build that sends `session.status` also sends the older `session.idle` for one turn.
            if (ev.type === 'session.status') hasStatus = true;
            else if (hasStatus) continue;
            if (!sid || (ev.type === 'session.status' && ev.data.status?.type !== 'idle')) continue;
            seen.add(sid);
            await distill(sid, 'Stop');
          }
        } catch {}
      })();

      return async () => {
        ac.abort();
        await Promise.all([...seen].map((sid) => distill(sid, 'SessionEnd')));
      };
    },
  };
}

export default createPlugin();
