-- Completions from a model, cached by the exact text that produced them.
--
-- NOT the same thing as fetch_cache, and deliberately a separate table. fetch_cache holds
-- what an upstream said and expires after thirty days because the upstream can change its
-- mind. This holds what a MODEL said, and it must never expire: the whole reason it exists
-- is that `denkmal:vanished` shows a compression in its dry run and then writes exactly that
-- text on --apply. A cache that quietly re-asked the model would turn the dry run from a
-- promise back into an estimate, which is the reason compression was refused before this.
--
-- The key covers the purpose, the FULL prompt text (system and user), and the source, so
-- editing a prompt invalidates the rows it produced rather than silently reusing an answer to
-- a different question. The MODEL is deliberately not in the key: a dry run may be answered by
-- the cloud while --apply runs with no key at all, and a key that varied by host could not be
-- looked up. Which model and host answered is recorded in the row, as evidence rather than as
-- part of the address.
--
-- Only groundedness-checked successes are stored. A refusal is not cached: a model that was
-- unreachable, or that came back with a word the source did not contain, may do better on
-- the next run, and recording that as a permanent verdict would be wrong.
CREATE TABLE model_cache (
  key        TEXT PRIMARY KEY,   -- sha256 over purpose, prompt and source
  purpose    TEXT NOT NULL,      -- which caller, so one caller's rows can be read or dropped
  label      TEXT NOT NULL,      -- human-readable prompt version, for reading the table
  model      TEXT NOT NULL,      -- the model that actually answered, local or cloud
  source     TEXT NOT NULL,      -- the exact text that was compressed, kept for audit
  output     TEXT NOT NULL,      -- what the model returned, after the grounding check
  created_at TEXT NOT NULL
);
CREATE INDEX model_cache_purpose ON model_cache (purpose, created_at);
