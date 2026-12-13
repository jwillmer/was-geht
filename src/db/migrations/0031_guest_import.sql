-- 0031_guest_import — what a guest's browser handed over at their first sign-in.
--
-- A guest keeps favourites, lists, visits and the rest in the browser (`wg.guest.v1`). When
-- they sign in, the browser posts that store once and `core/guest-import.ts` merges it into
-- the account's household. The browser may post it again (a reload mid-request, a second
-- tab), so each import is recorded under the id the browser generated: a replay finds the row
-- and gets the same answer back without writing anything twice.
--
-- Keyed by (import_id, user_id), not import_id alone: the id comes from the client, and one
-- account must not be able to block or read another's import by guessing it.
-- `household_id` is where it landed, for the record; a household deleted later leaves the row.
CREATE TABLE guest_import (
  import_id    TEXT    NOT NULL,
  user_id      INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  household_id INTEGER REFERENCES household(id) ON DELETE SET NULL,
  at           TEXT    NOT NULL,
  result_json  TEXT    NOT NULL,
  PRIMARY KEY (import_id, user_id)
);
