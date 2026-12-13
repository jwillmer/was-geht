-- 0024_starter_roster — the accounts that were created before there was a roster to give them.
--
-- Migration 0023 made `person` per account and backfilled every existing row to the sentinel.
-- What it did not do — because adoption was still the plan then — was give an account created
-- by a real Google sign-in anybody at all. When adoption was dropped, that became visible:
-- the first phone to sign in got an account with an empty roster.
--
-- Empty is worse than it sounds, because the front end hides it in one place and not the
-- other. `learnPeople([])` in public/js/format.js falls back to the built-in family, so the
-- deck and "Wer ist dabei?" went on showing Emma, Ben and Paul — while Einstellungen →
-- "Wer gehört dazu" showed nobody and would not let the family add anyone, since the "Person
-- anlegen" button is disabled until the server has answered with a roster it can edit.
--
-- `src/api/auth.ts` now seeds `STARTER_ROSTER` when it creates an account, which fixes every
-- account made from here on. This is the other half: the ones already made.
--
-- ONLY ACCOUNTS WITH NOBODY IN THEM. An account that has edited its roster — including one
-- that deliberately emptied it — is left exactly as it is. Emptying it is a thing somebody
-- had to do four times on purpose, and this runs once; the cost of getting that case wrong is
-- four rows to delete again, and the cost of skipping the check would be duplicating the
-- household on every roster in the database.
--
-- The years are the ones migration 0006 wrote, and stay right: a birth year does not go stale
-- the way a stored age does.
INSERT INTO person (user_id, name, role, born_year, guest, likes, note, sort_order,
                    created_at, updated_at)
SELECT u.id, r.name, r.role, r.born_year, 0, '[]', NULL, r.sort_order,
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  FROM app_user u
  CROSS JOIN (
        SELECT 'Erwachsene' AS name, 'adult' AS role, NULL AS born_year, 0 AS sort_order
  UNION SELECT 'Emma',              'kid',   2024,              1
  UNION SELECT 'Ben',              'kid',   2022,              2
  UNION SELECT 'Paul',              'kid',   2019,              3
  ) AS r
 WHERE NOT EXISTS (SELECT 1 FROM person p WHERE p.user_id = u.id);
