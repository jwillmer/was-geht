-- 0017_event_audience — who the source says the event is for.
--
-- A separate column rather than more prose in `summary`, and the reason is a measurement.
-- The family rule reads the title and the organiser; widening it to read the whole
-- DESCRIPTION for child words was tried over the 2 521 upcoming rows and accepted 193 more,
-- of which the great majority are wrong: `BücherEcke` (a library shelf that stocks
-- Kinderbücher), `Martin Auer Quintett` (Miles Davis, "Kind of Blue"), `Stoffmarkt Holland`
-- (Kinderstoffe), `Babymassage`, `Eltern Breakfast`. German compounds put child words in
-- prose that is not about children at all.
--
-- `audience` is the narrow thing that survives that: the source's OWN statement of who the
-- event is for, and nothing else — the Freilichtmuseum's `Zielgruppe: Erwachsene` line, or its
-- `FAMILIEN-FERIEN-PROGRAMM` category. A parser only fills it where the source published such
-- a statement, so unlike a description it cannot contain a stray compound, and the family rule
-- may therefore read it as evidence in BOTH directions — the same standing a stated age has.
--
-- NULL means the source said nothing about its audience, which is the common case and stays
-- "undecided" rather than "everyone".

ALTER TABLE event ADD COLUMN audience TEXT;
