-- 0036_data_key — whether this database is sealed, and with which key.
--
-- Personal values are sealed under WASGEHT_DATA_KEY, which is never in here (`db/seal.ts`). One
-- row means that they are. `key_check` is a fixed text sealed with that key, so a wrong key stops
-- the start and not the first sign-in. `cleaned_at` stays NULL until the pages that held the
-- values before are gone from the file, so a start that was cut short is caught up by the next.
CREATE TABLE data_key (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  key_check  TEXT NOT NULL,
  sealed_at  TEXT NOT NULL,
  cleaned_at TEXT
);
