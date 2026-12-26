/**
 * Who recorded a shared row, as the viewer is shown it (migration 0028).
 *
 * `user_id` on a shared row means "recorded by". The viewer's own rows carry no mark (null);
 * another member's carry that member's first name. Never the address: a household member is
 * known by name, and a row is no place to leak an e-mail.
 */

import type { Db } from "../db/index.ts";
import { HOUSEHOLD_OF } from "./household.ts";

/** SQL for the display name of the account in `<alias>.user_id`, for a SELECT list. */
export const recordedByNameSql = (alias: string): string =>
  `(SELECT unseal(display_name) FROM app_user WHERE app_user.id = ${alias}.user_id)`;

/** Shown when another member's account has no name at all, which only a hand-made row has. */
const UNNAMED = "Mitglied";

export function recordedBy(viewerId: number, writerId: number, displayName: string | null): string | null {
  if (writerId === viewerId) return null;
  const first = (displayName ?? "").trim().split(/\s+/)[0] ?? "";
  return first === "" ? UNNAMED : first;
}

/**
 * Names `via = 'device:<id>'` for the viewer (`viaName`), so a mark reads "vom Gerät Wohnzimmer"
 * rather than an id.
 *
 * Only devices of the viewer's household's members are named: a device of somebody outside
 * it, or of a member who has left, is nobody this viewer should learn the name of, and an
 * unknown id has none. Those answer null, and the screen says "von einem Gerät". A revoked
 * device keeps its row (`devices.ts` `revoke`), so what it wrote stays named.
 *
 * One query per payload, and only when a row actually came from a device: the builders call
 * the returned function per row.
 */
export function deviceNamer(db: Db, viewerId: number): (via: string | null | undefined) => string | null {
  let names: Map<number, string> | null = null;
  return (via) => {
    if (typeof via !== "string" || !via.startsWith("device:")) return null;
    names ??= new Map(
      (
        db
          .prepare(
            `SELECT d.id, unseal(d.name) AS name FROM device d
               JOIN household_member m ON m.user_id = d.user_id
              WHERE m.household_id = ${HOUSEHOLD_OF}`,
          )
          .all(viewerId) as Array<{ id: number; name: string }>
      ).map((r) => [r.id, r.name]),
    );
    return names.get(Number(via.slice("device:".length))) ?? null;
  };
}
