// One reader per harness transcript format, each mapping a line to the Claude message shape.
// The format comes from MEMORY_HARNESS when a hook set it, else from the file's first JSON line:
// docs/architecture.md "Flow 4".
import fs from 'node:fs';

/**
 * A Copilot CLI `events.jsonl` line in the Claude message shape `transcriptToText()` reads.
 *
 * @param {any} obj
 * @returns {{ role?: string, content?: unknown }}
 */
export function copilotMessage(obj) {
  const d = obj?.data ?? {};
  if (obj?.type === 'user.message') return { role: 'user', content: d.content };
  if (obj?.type === 'assistant.message')
    return {
      role: 'assistant',
      content: [
        ...(d.content ? [{ type: 'text', text: d.content }] : []),
        ...(d.toolRequests ?? []).map((/** @type {any} */ t) => ({
          type: 'tool_use',
          name: t?.name,
        })),
      ],
    };
  if (obj?.type === 'tool.execution_complete')
    return { content: [{ type: 'tool_result', content: d.result?.content ?? '' }] };
  return {};
}

// Codex injects these as whole user messages; 0.171 writes no event that marks a real prompt, so
// match the full envelope, never a prefix a person could type.
const CODEX_INJECTED =
  /^\s*(?:# AGENTS\.md instructions[^\n]*\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>|<environment_context>[\s\S]*<\/environment_context>)\s*$/;

/**
 * A Codex CLI rollout line (`~/.codex/sessions/…/rollout-*.jsonl`) in the Claude message shape.
 *
 * @param {any} obj
 * @returns {{ role?: string, content?: unknown }}
 */
export function codexMessage(obj) {
  if (obj?.type !== 'response_item') return {};
  const d = obj.payload ?? {};
  if (d.type === 'message' && (d.role === 'user' || d.role === 'assistant'))
    return {
      role: d.role,
      content: (d.content ?? [])
        .map((/** @type {any} */ c) => String(c?.text ?? ''))
        .filter((/** @type {string} */ t) => t && !(d.role === 'user' && CODEX_INJECTED.test(t)))
        .map((/** @type {string} */ text) => ({ type: 'text', text })),
    };
  if (d.type === 'function_call' || d.type === 'custom_tool_call')
    return { role: 'assistant', content: [{ type: 'tool_use', name: d.name }] };
  if (d.type === 'function_call_output' || d.type === 'custom_tool_call_output')
    return { content: [{ type: 'tool_result', content: d.output ?? '' }] };
  return {};
}

/**
 * An omp session `message` entry's `message`, in the Claude message shape. Assistant tool calls
 * are `toolCall` blocks; a tool's output is its own `toolResult`-role message.
 *
 * @param {any} m
 * @returns {{ role?: string, content?: unknown }}
 */
export function ompMessage(m) {
  if (m?.role === 'toolResult')
    return { role: 'user', content: [{ type: 'tool_result', content: m.content }] };
  if (!Array.isArray(m?.content)) return m ?? {};
  return {
    role: m.role,
    content: m.content.map((/** @type {any} */ c) =>
      c?.type === 'toolCall' ? { type: 'tool_use', name: c.name } : c,
    ),
  };
}

/** @typedef {'claude' | 'copilot' | 'codex' | 'omp'} Format */

/** @type {Record<Format, (obj: any) => { role?: string, content?: unknown }>} */
const READERS = {
  claude: (obj) => obj?.message ?? {},
  copilot: copilotMessage,
  codex: codexMessage,
  omp: (obj) => (obj?.type === 'message' ? ompMessage(obj.message) : {}),
};

/** opencode's plugin writes the Claude shape (hooks/lib/opencode.mjs writeTranscript). */
const BY_HARNESS = /** @type {Record<string, Format>} */ ({
  claude: 'claude',
  opencode: 'claude',
  copilot: 'copilot',
  codex: 'codex',
  omp: 'omp',
});

/**
 * The format a transcript's first JSON line declares.
 * @param {any} obj
 * @returns {Format}
 */
export function detectFormat(obj) {
  const type = String(obj?.type ?? '');
  if (type === 'session') return 'omp';
  if (type.includes('.')) return 'copilot';
  if ('payload' in (obj ?? {})) return 'codex';
  return 'claude';
}

/**
 * Every line of a JSONL transcript as a Claude-shaped message. `role` falls back to the line's type.
 * The raw env value is read, not harness(): that falls back to claude, and a manual --dry-run on
 * another harness's file would then read zero messages and say nothing.
 * @param {string} file
 * @returns {{ role: string, content: unknown }[]}
 */
export function transcriptMessages(file) {
  /** @type {Format | undefined} */
  let format = BY_HARNESS[process.env.MEMORY_HARNESS ?? ''];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    format ??= detectFormat(obj);
    const msg = READERS[format](obj);
    out.push({ role: msg.role || obj?.type || '', content: msg.content });
  }
  return out;
}
