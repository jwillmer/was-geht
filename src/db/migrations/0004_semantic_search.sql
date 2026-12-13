-- Vectors for semantic search.
--
-- The family does not search the way the data is shaped. They ask for "eine Höhle wo die
-- Kinder klettern können" or "irgendwas im Wald mit Schatten"; the database holds a name, a
-- payoff tag and sometimes a Wikipedia sentence. Matching those with LIKE finds nothing,
-- because the words genuinely do not overlap.
--
-- Embeddings are computed once, locally, by Ollama, and stored here as raw float32. There
-- is no vector index: 642 rows times 1024 dimensions is a five-megabyte dot product that a
-- phone-facing request finishes in single-digit milliseconds, and an index would be more
-- machinery than the whole problem is worth.
--
-- `model` and `source_hash` are what make this safe to re-run: a changed summary or a
-- swapped model re-embeds only the rows it actually affects.
CREATE TABLE outing_embedding (
  outing_id   INTEGER PRIMARY KEY REFERENCES outing(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dims        INTEGER NOT NULL,
  source_hash TEXT NOT NULL,          -- hash of the text that produced this vector
  vector      BLOB NOT NULL,          -- float32 little-endian, `dims` long
  created_at  TEXT NOT NULL
);
