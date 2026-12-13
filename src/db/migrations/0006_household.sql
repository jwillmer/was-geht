-- 0006_household — the roster stops being source code.
--
-- Three names lived in src/family.ts, which was right for as long as they were only ever
-- read. The moment the family can edit them it has to move here: there are no accounts and
-- both phones talk to one server (ADR 0003), so a grandmother added on the way out of the
-- door has to be there on the other phone too. localStorage would have given each phone a
-- private household that quietly drifted apart.
--
-- Age is stored as a birth year, not as a number of years. An age is a fact with an expiry
-- date — write "3" and it is wrong within twelve months, and nobody notices, because a
-- stale age still looks like an answer. A birth year is the same information and never needs
-- editing again. It is also exactly as precise as what we were told, which is a year: this
-- is not a birthday, and the app never claims one.

CREATE TABLE person (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  role       TEXT    NOT NULL CHECK (role IN ('kid','adult')),
  born_year  INTEGER,                        -- null for adults, and for a guest nobody asked
  guest      INTEGER NOT NULL DEFAULT 0,     -- 0 = lives here, 1 = along for the day
  likes      TEXT    NOT NULL DEFAULT '[]',  -- JSON array of payoff tag keys
  note       TEXT,                           -- 'kurzer Weg, Bank unterwegs'
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);

-- The household as src/family.ts stated it, so nothing regresses on the way across: the
-- ages there were true on 2026-08-30, which makes Emma 2024, Ben 2022 and Paul 2019.
-- "Erwachsene" is one row rather than two on purpose — the app asks who is coming, and the
-- grown-ups have always answered that question together.
INSERT INTO person (name, role, born_year, guest, likes, note, sort_order,
                    created_at, updated_at) VALUES
  ('Erwachsene', 'adult', NULL, 0, '[]', NULL, 0, '2026-08-30T00:00:00Z', '2026-08-30T00:00:00Z'),
  ('Emma',       'kid',   2024, 0, '[]', NULL, 1, '2026-08-30T00:00:00Z', '2026-08-30T00:00:00Z'),
  ('Ben',       'kid',   2022, 0, '[]', NULL, 2, '2026-08-30T00:00:00Z', '2026-08-30T00:00:00Z'),
  ('Paul',       'kid',   2019, 0, '[]', NULL, 3, '2026-08-30T00:00:00Z', '2026-08-30T00:00:00Z');
