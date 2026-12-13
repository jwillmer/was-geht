-- 0020_event_host_key — the organiser an event belongs to, stored rather than re-derived.
--
-- `hostIdOf(source_kind, municipality, outing_id, organizer)` has always been able to answer
-- this, but it is TypeScript reading two JSON registries, and the event image ladder needs the
-- answer inside a SQL join. Before this column the ladder joined `image.host_key = e.organizer`,
-- which was wrong twice over:
--
--   * `event.organizer` is populated on 467 of 2 535 rows (18%), and on only 34 of the 281
--     upcoming family_ok rows (12%). Four of five events could never reach the host rung.
--   * Of the 33 distinct upcoming organiser strings, 32 carry exactly ONE event — 1.03 events
--     per key. The host rung exists so one picture can serve many events; keyed on free text it
--     serves 1.03, which is the per-event case with extra steps.
--   * Eleven strings are reused by DIFFERENT bodies in 2–6 municipalities (`Schwäbischer
--     Albverein` in six towns, `Gemeinde` in two). Keyed on the string, one town's picture
--     lands on another town's event — a wrong-entity generator, measured at 12 wrong key groups
--     covering 38 events.
--
-- `hostIdOf` has none of those properties: it is derived from `source_kind` + `municipality` +
-- `outing_id`, all of which come from a config row a human wrote, so it survives a re-harvest,
-- has no spelling to drift, and cannot collide two organisers (36 of 36 distinct across the
-- upcoming set, 63 of 63 across the whole registry). Coverage is 281 of 281.
--
-- NULLABLE ON PURPOSE. `hostIdOf` returns null for a source family whose config row has been
-- removed, and a null host key has to fall through to "no picture" — never to a neighbouring
-- town. The pipeline fills this column; nothing else writes it.

ALTER TABLE event ADD COLUMN host_key TEXT;

CREATE INDEX event_host ON event (host_key);
