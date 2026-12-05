# The search daemon gets one protocol module and a protocol version

**Date:** 2026-12-05 · **Status:** accepted, not built · Closes architecture.md H5 when built

## Decision

One module, `scripts/lib/search-daemon.mjs`, owns everything both ends of the `--serve` socket
must agree on: the socket path, the two request kinds, ask-with-timeout, spawn-on-miss (always
from `os.tmpdir()`), the keyword fallback, the reply mapper shared with `--query --json`, and the
server lifecycle (live probe, unlink only on `ECONNREFUSED`, bind race, `QUIT` eviction, idle
exit). Four hand-written clients and four hand-written test fakes go.

Every request and reply carries an integer **protocol version** `v`, bumped only when the wire
format changes. A client that gets a reply with a lower `v`, or none, sends `QUIT`, spawns its own
daemon and answers from the keyword fallback. A daemon answers any request whose `v` is at most
its own. A test pins the reply's keys beside `v`, so a shape change without a bump fails.

## Why a version, when the 2026-08-23 dupe work did without one

The daemon is keyed by model, not by release, and every connection resets its 30-minute idle
timer. Claude Code keeps every installed plugin version, a session keeps the version it started
with, and memory-mcp also runs from checkouts and the npm package. So on a machine in use, a
daemon started by an older release can serve newer clients indefinitely. The `mode: 'dupe'`
marker caught that for one request kind; query replies had nothing, and recall's `r.text ?? ''`
is the silent degrade already in the code.

## Rejected

- **The plugin version as `v`.** Every release would replace a warm 1.3 GB daemon even when the
  wire did not change, and the npm package and the plugin at different releases would look
  incompatible when they are not.
- **A version that only refuses.** A client that refuses an old daemon still has no answer from
  the semantic arm and nothing replaces the daemon. The takeover is the point.
- **"Newer reply means evict" in either direction.** Only an older daemon is replaced, so `v` on
  the machine only goes up and two sessions on different releases cannot evict each other in turn.
