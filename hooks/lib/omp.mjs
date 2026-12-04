// Oh My Pi (omp) extension: runs the commands hooks/hooks.json names through opencode.mjs's fire(),
// with a Claude-shaped payload that carries `harness: 'omp'`. Loaded through package.json
// `omp.extensions`. API: omp 19.0.1 docs/extensions.md, docs/usage.md#harnesses.

import path from 'node:path';
import { fire, toolName } from './opencode.mjs';

/**
 * @param {{ fire?: import('./opencode.mjs').Fire }} [deps]
 */
export function createExtension({ fire: run = fire } = {}) {
  /** @param {any} pi */
  return (pi) => {
    /** @type {Map<string, Promise<string>>} */
    const started = new Map();
    /** @param {any} ctx */
    const sid = (ctx) => String(ctx.sessionManager.getSessionId());
    /** @param {any} ctx @param {string} event */
    const base = (ctx, event) => ({
      harness: 'omp',
      session_id: sid(ctx),
      cwd: String(ctx.cwd),
      hook_event_name: event,
    });
    // Factories are rebound to every subagent; the memory belongs to the main session only.
    /** @param {any} ctx */
    const sub = (ctx) => ctx.agent?.kind === 'sub';

    /** @type {{ session_id: string, cwd: string } | undefined} */
    let current;
    // `/new`, resume and fork name only the outgoing file, and shutdown ends only the incoming
    // session, so the outgoing one gets its SessionEnd here.
    /** @param {any} e @param {any} ctx */
    const start = async (e, ctx) => {
      if (sub(ctx)) return;
      const prev = e?.previousSessionFile;
      if (prev && current && current.session_id !== sid(ctx)) {
        started.delete(current.session_id);
        await run('SessionEnd', {
          ...base(ctx, 'SessionEnd'),
          ...current,
          transcript_path: String(prev),
        });
      }
      current = { session_id: sid(ctx), cwd: String(ctx.cwd) };
      started.set(
        sid(ctx),
        run('SessionStart', { ...base(ctx, 'SessionStart'), source: 'startup' }),
      );
    };
    pi.on('session_start', start);
    pi.on('session_switch', start);

    // The returned message persists in the session, so session-start context rides along once.
    pi.on('before_agent_start', async (/** @type {any} */ e, /** @type {any} */ ctx) => {
      if (e.reason !== 'prompt' || sub(ctx)) return;
      const first = started.get(sid(ctx));
      started.delete(sid(ctx));
      const brief = run('UserPromptSubmit', {
        ...base(ctx, 'UserPromptSubmit'),
        prompt: String(e.prompt ?? ''),
      });
      const text = (await Promise.all([first ?? '', brief])).filter(Boolean).join('\n\n');
      if (text) return { message: { customType: 'claude-memory', content: text, display: false } };
    });

    pi.on('tool_result', async (/** @type {any} */ e, /** @type {any} */ ctx) => {
      const file = e.input?.path;
      if (e.isError || sub(ctx) || typeof file !== 'string') return;
      const tool = toolName(e.toolName);
      const text = await run(
        'PostToolUse',
        {
          ...base(ctx, 'PostToolUse'),
          tool_name: tool,
          tool_input: { file_path: path.resolve(String(ctx.cwd), file) },
        },
        tool,
      );
      if (text) return { additionalContext: text };
    });

    // Never fires for subagents. Returns nothing, so it never asks omp for another turn.
    pi.on('session_stop', async (/** @type {any} */ e, /** @type {any} */ ctx) => {
      const file = e.session_file ?? ctx.sessionManager.getSessionFile();
      if (file)
        await run('Stop', {
          ...base(ctx, 'Stop'),
          transcript_path: file,
          stop_hook_active: e.stop_hook_active === true,
        });
    });

    // A 2 s budget; the distill gate detaches its worker in well under that.
    pi.on('session_shutdown', async (/** @type {unknown} */ _e, /** @type {any} */ ctx) => {
      const file = ctx.sessionManager.getSessionFile();
      if (!sub(ctx) && file)
        await run('SessionEnd', { ...base(ctx, 'SessionEnd'), transcript_path: file });
    });
  };
}

export default createExtension();
