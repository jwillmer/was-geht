-- A payoff for big machines you can stand next to.
--
-- The household, verbatim: "museums with cars/tractor etc is something a kid would be
-- interested in as well. same for steam machines etc." That is a statement of their taste,
-- and it contradicts an assumption written into src/pipeline/taxonomy.ts — that a museum is
-- a room of vitrines and therefore look-at-only. It is a fair description of a museum of
-- local pottery. It is wrong about a hall of locomotives, and every Eisenbahnmuseum,
-- Fahrzeugmuseum, Feuerwehrmuseum and Traktor-something in range was filed under "Nur zum
-- Schauen" because of it.
--
-- None of the existing ten fit. Reusing `spielen` would have been a lie — you do not play
-- with a Mercedes — and stretching `klettern` or `rutschen` until it covered a steam engine
-- is how a vocabulary stops meaning anything. So, as with `spielen` in 0005, this adds the
-- tag that was missing rather than bending one that was already there.
--
-- This backfills nothing on its own, exactly like 0005: the tag has to exist before
-- `cluster` can attach it, and the next clustering run is what reads the museum subtypes and
-- the museum names and writes the rows. Re-running `pipeline cluster` is the backfill.
INSERT INTO tag (key, label, kind) VALUES ('technik', 'Technik & Fahrzeuge', 'payoff')
  ON CONFLICT (key) DO NOTHING;
