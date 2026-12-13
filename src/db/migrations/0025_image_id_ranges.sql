-- Two id ranges for `image`, because two machines now mint picture ids.
--
-- Since sync protocol 3 the deployment harvests its own Termine and `events:detail` stores their
-- pictures there, while the laptop still mints the ids of every place and host picture and the
-- push carries them over keyed on `id`. Both databases number a new row max(id) + 1 from the same
-- start, so the deployment's first event picture took exactly the id the laptop's next place
-- picture would arrive under — and that place picture never arrived.
--
-- So an event's picture is numbered from 1 000 000 000 upward, on either machine, and every other
-- picture is kept below it. `id` is a rowid (`INTEGER PRIMARY KEY`, no AUTOINCREMENT), so without
-- the second trigger one high row would drag every later place picture up after it.
--
-- Triggers rather than an id at each of the thirteen INSERTs: they cover the stage nobody has
-- written yet. Nothing references `image.id` and no stage reads `lastInsertRowid` after an image
-- insert, so renumbering the row just written is invisible to the writer. A push writes place
-- pictures with the laptop's explicit low ids, which neither trigger touches; an upsert that hits
-- a conflict is an UPDATE and fires neither.
--
-- A later migration that rebuilds `image` (CREATE image_new / DROP / RENAME) drops both triggers
-- and MUST recreate them; `src/db/migration-0025.test.ts` fails until it does.
--
-- Event pictures already stored under low ids stay where they are. The push moves one out of the
-- way when a laptop picture arrives under its id (`src/sync/tables.ts`).

CREATE TRIGGER image_event_id_high AFTER INSERT ON image
WHEN NEW.event_id IS NOT NULL AND NEW.id < 1000000000
BEGIN
  UPDATE image
     SET id = (SELECT COALESCE(MAX(id), 999999999) + 1 FROM image WHERE id >= 1000000000)
   WHERE id = NEW.id;
END;

CREATE TRIGGER image_other_id_low AFTER INSERT ON image
WHEN NEW.event_id IS NULL AND NEW.id >= 1000000000
BEGIN
  UPDATE image
     SET id = (SELECT COALESCE(MAX(id), 0) + 1 FROM image WHERE id < 1000000000)
   WHERE id = NEW.id;
END;
