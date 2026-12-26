-- 0035_deleted_visit — a visit can be taken back, and stays taken back.
--
-- A phone sends a visit again until it hears an answer, by the mark it gave it (`client_ref`,
-- 0003). With the row simply gone, such a replay would record the visit a second time, after
-- somebody has said that it was a mistake. So the mark stays, and nothing else about the visit
-- does. `visit_id` keeps the number from being given to the next visit: SQLite hands out the
-- highest free one, and a repeated "delete visit 12" would then take back a different one.
CREATE TABLE deleted_visit (
  visit_id     INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  client_ref   TEXT,
  deleted_at   TEXT    NOT NULL
);
CREATE INDEX deleted_visit_ref ON deleted_visit (household_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX deleted_visit_user ON deleted_visit (user_id);
