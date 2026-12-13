-- A hand veto over one cached compression.
--
-- `denkmal:vanished` prints every compression in full in its dry run precisely so a person
-- can read what would be written. Before this column that review had no way to say no: the
-- only outcomes were accept every compression or change the code. Deleting the row is not a
-- veto either, because the next dry run recomputes it and may well produce the same text.
--
-- So a rejection is stored, not erased. The output stays in the row as the evidence for why
-- it was rejected, the stage treats a rejected row as "no usable compression" -- the outing
-- keeps its Wikipedia stub -- and, because a rejected row is still a cache hit, no later run
-- asks the model again.
--
-- What this is FOR is the class of fault no code check can see. The grounding rule catches an
-- invented noun and an invented number; it cannot catch a compression that keeps every word
-- of the record and still changes what the record meant. The row that prompted the column did
-- exactly that: the register read "Auf einem Bergsporn über dem Laucherttal", the compression
-- read "Über einem Bergsporn" -- every word grounded, the castle moved off the spur.
ALTER TABLE model_cache ADD COLUMN rejected_at TEXT;
ALTER TABLE model_cache ADD COLUMN rejected_why TEXT;
