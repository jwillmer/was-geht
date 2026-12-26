-- 0033_event_status — what a source says about a Termin after publishing it.
--
-- `source_cancelled` is a STATED fact: the calendar's own status field says the Termin does not
-- take place (iCalendar `STATUS:CANCELLED`, schema.org `EventCancelled`). A cancellation written
-- into the title or the signup text is not copied here; the read path recognises it, so a better
-- rule needs no re-harvest.
--
-- `missing_since` and `withdrawn_at` are about a Termin its calendar no longer lists.
-- `missing_since` is the first complete read of the calendar that did not have it, and is only a
-- suspicion. `withdrawn_at` is set by a second one at least a night later, and takes the Termin
-- off the lists. Both go back to NULL the moment the calendar lists it again, and the row is
-- never deleted, so a wrong guess costs a night and not a bookmark. Not `family_ok = 0`:
-- `events:family` re-judges that column every night and would undo it.

ALTER TABLE event ADD COLUMN source_cancelled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event ADD COLUMN missing_since TEXT;
ALTER TABLE event ADD COLUMN withdrawn_at TEXT;
