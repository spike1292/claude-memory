# memory-mcp: a local stdio server beside vault-mcp

**Date:** 2026-12-03 · **Status:** accepted

## Problem

Agents searched the vault with `node "$(cat ~/.claude-memory/plugin-root)/scripts/memory-semantic.mjs" --query ...`.
That breadcrumb points into a version-pinned cache dir and broke on 2026-12-01. Copilot CLI, Codex
and OMP need the same search without knowing the plugin path.

## Decision

A new **stdio** server, `scripts/memory-mcp.mjs`, with **one tool**, `memory_search(query, k?, slug?)`.
The plugin registers it inline in `.claude-plugin/plugin.json`; other agents add it with one
`<agent> mcp add memory -- node <checkout>/scripts/memory-mcp.mjs`.

Why not extend `vault-mcp`:

- It speaks HTTP with a bearer token and MCP `2026-07-28` only. Local agents start stdio servers
  and negotiate `2024-11-05`–`2025-11-25`. Adding stdio there means a second transport, a second
  protocol and a way to run it without a token: more change than a new 100-line file.
- A token file and a port are per-machine setup. Stdio needs neither.

Why one tool: every tool definition is paid in every session. `list_projects` became an error
message (an unknown slug lists the indexed ones); `get_note` is left out because a local agent can
read the file.

Why inline in `plugin.json` and not a root `.mcp.json`: a root `.mcp.json` is also read as the
project config of anyone working in this repo, where `${CLAUDE_PLUGIN_ROOT}` is unset.

## How it searches

Ask the shared `--serve` socket (same request the recall hook sends, so the ranking is the hybrid
`--query` one). On a miss, spawn `--serve` and poll the socket for up to 15 s; the model loads in
that process, never in the MCP server. If it is still not up, answer from BM25 over the slug's CARD
rows and say `keyword only` in the result. The helpers are `vault-mcp.mjs`'s, exported, not copied.

## Measured

Real vault, `--serve` already warm, 2026-12-03: initialize + one `memory_search` in 0.25 s wall.
