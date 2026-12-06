# One index store owns the index file, and may import `node:sqlite`

**Date:** 2026-12-05 · **Status:** accepted, not built · **Narrows** the CI step "node:sqlite is
imported only by entry points"

## Decision

`scripts/lib/index-store.mjs` owns everything about the index file: its path, the schema, the
`hash`-column detection, the `meta.model` record, row writes and deletes, and decoding vectors.
The indexer (chunking, embedding, staleness) stays a caller. Every other reader — recall, both
MCP entries, link-lint's dupe report, doctor-perf, `doctor.sh` through Node, the daemon — reads
rows from it as values.

`vectors()` throws on a model or width mismatch; `cards()`, counts and note lists always answer.
Vectors from another model are noise that looks like a score; text is the same words whichever
model built the file. A caller that wants silence instead catches the throw.

## The CI rule is narrowed, not kept by passing the opener in

The CI step becomes "`node:sqlite` only in entry points and `scripts/lib/index-store.mjs`".

Passing the opener in from every entry was the brief, and it is how the rule has been kept since
2026-08-18: lib modules take an opened handle or rows, and no exemption exists. That choice was
never written up as a decision record here; the reason it gave for an exemption one day was this
case — the index schema having to live beside the queries. This change puts the schema there.
On its own terms, too, the passed opener is a one-adapter seam: production and tests would both
pass `DatabaseSync`, tests merely at a temp file, and eight entries would import `node:sqlite`
only to hand it on.

The rule's premise — a lib module that opens a database "is not testable without one" — does not
hold for SQLite, which a test creates in a temp dir in milliseconds. The rule's second reason
still holds and is why the step stays: the side-effect check suppresses `ExperimentalWarning`, so
only this grep stops `node:sqlite` spreading into other lib modules.

## Kept from [2026-08-19-hash-column-migration](2026-08-19-hash-column-migration.md)

Detect only. The store exposes `schemaStale`; the `ALTER` is a separate call that only `--index`
makes, beside the backfill. A missing `hash` column never forces a rebuild.
