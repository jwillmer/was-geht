# 0005 — Search is answered by local embeddings, not by FTS5

**Status:** accepted
**Date:** 2026-08-30

## Context

The schema has had an `outing_fts` table since the first migration, and SQLite's FTS5 is
compiled into `node:sqlite`. Using it would have been free and obvious. We are not using it.

The reason is what the corpus actually contains. Measured across the published set:

- every outing has a name and at least one payoff tag,
- roughly a quarter have a summary of any kind,
- three quarters have no prose at all.

So a typical row is, in full: `Bazlenhöhle. in Sonnenbühl. Für Kinder: Klettern, Höhle.`

And a typical query, typed by a parent on a phone while three children wait, is
`Höhle wo die Kinder klettern können` or `Wasser zum Planschen im Sommer` or
`irgendwas im Wald mit Schatten`.

The overlap between those two strings is close to nothing. Full-text search matches tokens;
the family is describing an *activity*, and the database records a *name and a category*.
FTS5 would answer the cave query with the handful of rows containing the literal string
"Höhle" and miss every `Bazlenhöhle`, `Goldloch`, `Olgahöhle` and `Hohler Fels` that does not
happen to spell it out. German compounding makes this worse, not better.

This is not a ranking problem that a better `bm25()` weighting fixes. It is a vocabulary
problem, and it is the *normal* case here rather than an edge case, because the field that
would carry the matching words — the summary — is the field ADR 0002 forbids us to invent.

## Decision

Free-text search is answered by cosine similarity over locally computed embeddings.

- `pnpm pipeline index` embeds every candidate and published outing with Ollama
  (`bge-m3`), storing a normalised float32 vector in `outing_embedding` alongside a hash of
  the text that produced it. A re-run costs nothing for rows whose text did not change.
- A query is one local embedding call plus a dot product per eligible row. There is no vector
  index and no extension: several hundred rows of 1024 floats is a few milliseconds, and an
  index would be more machinery than the problem is worth.
- `GET /api/outings?q=…` reports which mode answered, as `search: "semantic" | "name"`.
  (Since 2026-11: `"text"` too, when the fallback matched on tags or summaries; see
  `docs/deployment.md`.)

Two details were not obvious and are load-bearing.

**The cutoff is relative to the best hit, not absolute.** Cosine scores from this embedder
are not comparable between queries: against the same corpus, the cave query tops out near
0.78 and the paddling query near 0.64. Any fixed threshold is therefore simultaneously too
strict for one and too loose for another — at 0.35 both return the entire database, and at
0.7 the second returns nothing at all. What is stable is the shape of the falloff below the
best match, so the floor is `best − 0.05`.

**Ranking is scoped to what can actually be shown.** The index covers all ~3700 candidates,
because re-embedding on every publish would be wasteful, but the search joins to `outing` and
considers only published rows within the drive limit. Ranking the whole index and filtering
afterwards silently destroys the result: the relative cutoff gets measured against a best
match the family will never see, and genuinely good publishable hits fall below it.

## Alternatives considered

**FTS5 over name + summary.** Free, already present, no dependency on a running model. Fails
on the actual corpus for the reason above. Kept in the schema, and still the right tool if the
summary coverage ever gets high enough to matter.

**Expand the query with synonyms before an FTS5 match** (Höhle → Loch, Fels, Grotte…). A hand-
maintained German synonym table is real, ongoing work, gets the compounds wrong, and would
approximate badly what the embedder does correctly for free.

**A hosted embedding API.** Better quality, and it would put the family's search queries and
the whole corpus on someone else's server, at a per-query cost, for a tool whose entire point
is that it runs in the house. Rejected on the cost policy in `CONTEXT.md`.

**A vector index (sqlite-vec, faiss).** A native extension to compile, on Windows and in the
container, to speed up an operation that already takes single-digit milliseconds.

## Consequences

- Search quality now depends on payoff tags being right, because for three quarters of the
  corpus they are most of the embedded text. `taxonomy.ts` matters more than it looks.
- The embedded text must use the German tag **labels**, not the ASCII-folded slugs. Embedding
  `hoehle` and querying `Höhle` measurably degrades the match. This is easy to reintroduce by
  changing one `group_concat`.
- Ollama becomes a soft dependency of the *app*, not just the pipeline. With it stopped,
  search falls back to a substring match on name and municipality and the API says so; every
  other surface is unaffected.
- Re-running `index` after `summarise` is now part of the pipeline order, since a new summary
  changes the source hash.
- Changing the embedding model invalidates the whole index. `model` and `dims` are stored per
  row and the search filters on both, so a half-migrated index degrades to fewer results
  rather than to wrong ones.
