import type { Db } from "../../db/index.ts";
import { tx } from "../../db/index.ts";

/**
 * Remove Termine whose calendar left the config — but never one somebody bookmarked.
 *
 * The prunes in `harvest-events.ts` and `harvest-venue-events.ts` used to DELETE, and
 * `event_bookmark` cascades. Since the deployment harvests its own events that delete runs where
 * the family's bookmarks are, so a bookmarked row is RETIRED instead: `family_ok = 0` takes it
 * off every list (the read path shows only `family_ok = 1`), the verdict says why, and
 * `events:family` leaves a retired row alone so the next run cannot put it back.
 */
export const RETIRED_VERDICT = "retired: its calendar left the config";

export function deleteOrRetire(db: Db, ids: readonly number[]): { deleted: number; retired: number } {
  let deleted = 0;
  let retired = 0;
  tx(db, () => {
    const bookmarked = db.prepare("SELECT 1 FROM event_bookmark WHERE event_id = ? LIMIT 1");
    const retire = db.prepare("UPDATE event SET family_ok = 0, family_verdict = ? WHERE id = ?");
    const del = db.prepare("DELETE FROM event WHERE id = ?");
    for (const id of ids) {
      if (bookmarked.get(id)) {
        retire.run(RETIRED_VERDICT, id);
        retired++;
      } else {
        del.run(id);
        deleted++;
      }
    }
  });
  return { deleted, retired };
}
