import type { Db } from "../db/index.ts";
import { tx } from "../db/index.ts";
import { HOUSEHOLD_OF } from "./household.ts";
import { MAX_INTERACTIONS } from "./limits.ts";
import { recordedBy, recordedByNameSql } from "./recorded-by.ts";

/**
 * The interaction log: which places and events a person opened, or was shown on the selection
 * page, and from which paired device. It feeds "Zuletzt angesehen" on the Listen tab, and is
 * kept for later training (what was offered against what was taken up).
 *
 * This is one family's browsing log, so it stays where the family is: never in an export or a
 * seed (`db/export.ts`), never in a log line, and never reachable by the read or assist bearer
 * tokens — the server only answers it to a session. Visits and favourites are not copied in
 * here; they live in their own tables, marked with `via`.
 */

export type InteractionKind = "shown" | "opened";

export type ItemRef = { kind: "outing" | "event"; id: number; ref: string };

/** At most this many items per request; the selection page shows no more than this. */
export const MAX_INTERACTION_ITEMS = 20;

/** A repeat of the same item, kind, user and device inside this window is not a new entry. */
export const INTERACTION_DEDUPE_MS = 10 * 60_000;

/** Rows older than this are deleted whenever something new is recorded. */
export const INTERACTION_KEEP_DAYS = 180;

/** How many entries "Zuletzt angesehen" shows. */
export const RECENT_LIMIT = 20;

/**
 * `{kind, items: ['o12', 'e5']}` into a kind and refs, or a message for a 400. Every item must
 * be well formed; whether it still exists is decided when recording, where an unknown one is
 * skipped without complaint (a card may have gone between render and request).
 */
export function parseInteractions(body: unknown): { kind: InteractionKind; items: ItemRef[] } | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body must be a JSON object";
  const { kind, items } = body as Record<string, unknown>;
  if (kind !== "shown" && kind !== "opened") return "kind must be 'shown' or 'opened'";
  if (!Array.isArray(items)) return "items must be a list";
  if (items.length > MAX_INTERACTION_ITEMS) return `at most ${MAX_INTERACTION_ITEMS} items`;
  const refs: ItemRef[] = [];
  for (const item of items) {
    const m = typeof item === "string" ? /^([oe])(\d{1,15})$/.exec(item) : null;
    if (!m) return "items must look like o12 or e5";
    const id = Number(m[2]);
    refs.push({ kind: m[1] === "o" ? "outing" : "event", id, ref: `${m[1]}${id}` });
  }
  return { kind, items: refs };
}

/**
 * Records what was shown or opened. Unknown items are skipped; a repeat inside
 * `INTERACTION_DEDUPE_MS` is dropped; rows past `INTERACTION_KEEP_DAYS` are pruned first.
 *
 * One transaction: each write outside one waits for the disk by itself, and nobody else is answered
 * meanwhile. The selection page reports up to twenty items at once.
 */
export function recordInteractions(
  db: Db,
  input: { userId: number; deviceId: number | null; kind: InteractionKind; items: ItemRef[] },
  now: Date,
): void {
  const at = now.toISOString();
  const cutoff = new Date(now.getTime() - INTERACTION_KEEP_DAYS * 86_400_000).toISOString();
  const since = new Date(now.getTime() - INTERACTION_DEDUPE_MS).toISOString();
  tx(db, () => {
    db.prepare("DELETE FROM interaction WHERE at < ?").run(cutoff);

    const exists = {
      outing: db.prepare("SELECT 1 FROM outing WHERE id = ?"),
      event: db.prepare("SELECT 1 FROM event WHERE id = ?"),
    };
    const repeat = db.prepare(
      `SELECT 1 FROM interaction
        WHERE user_id = ? AND device_id IS ? AND kind = ? AND outing_id IS ? AND event_id IS ? AND at > ?`,
    );
    const insert = db.prepare(
      `INSERT INTO interaction (user_id, household_id, device_id, kind, outing_id, event_id, at)
       VALUES (?, ${HOUSEHOLD_OF}, ?, ?, ?, ?, ?)`,
    );
    for (const item of input.items) {
      if (exists[item.kind].get(item.id) === undefined) continue;
      const outingId = item.kind === "outing" ? item.id : null;
      const eventId = item.kind === "event" ? item.id : null;
      if (repeat.get(input.userId, input.deviceId, input.kind, outingId, eventId, since) !== undefined) continue;
      insert.run(input.userId, input.userId, input.deviceId, input.kind, outingId, eventId, at);
    }
    db.prepare(
      `DELETE FROM interaction
        WHERE user_id = ? AND at < (SELECT at FROM interaction WHERE user_id = ? ORDER BY at DESC LIMIT 1 OFFSET ?)`,
    ).run(input.userId, input.userId, MAX_INTERACTIONS - 1);
  });
}

/**
 * The household's opened items (migration 0028), newest opening first, each once, with the
 * name of the device that opened it last (`null` for a phone or a device since removed) and
 * the member who did (`recordedBy`: `null` for the viewer, else that member's first name). More than `RECENT_LIMIT` come
 * back so the caller can leave out the ones that have gone and still fill the list.
 */
export function recentOpened(
  db: Db,
  userId: number,
  limit = RECENT_LIMIT * 3,
): Array<ItemRef & { at: string; deviceName: string | null; recordedBy: string | null }> {
  // SQLite takes the bare columns of a MAX() aggregate from the row that holds the maximum, so
  // `device_id` and `user_id` are the ones of the latest opening. The limit is inside, so
  // only names that are shown are unsealed.
  const rows = db
    .prepare(
      `SELECT last.outing_id, last.event_id, last.at, unseal(device.name) AS device_name,
              last.user_id, ${recordedByNameSql("last")} AS recorded_by_name
         FROM (SELECT outing_id, event_id, device_id, user_id, MAX(at) AS at
                 FROM interaction
                WHERE household_id = ${HOUSEHOLD_OF} AND kind = 'opened'
                GROUP BY outing_id, event_id
                ORDER BY at DESC LIMIT ?) AS last
         LEFT JOIN device ON device.id = last.device_id
        ORDER BY last.at DESC`,
    )
    .all(userId, limit) as Array<{
    outing_id: number | null;
    event_id: number | null;
    at: string;
    device_name: string | null;
    user_id: number;
    recorded_by_name: string | null;
  }>;
  return rows.map((r) => {
    const by = recordedBy(userId, r.user_id, r.recorded_by_name);
    return r.outing_id !== null
      ? { kind: "outing", id: r.outing_id, ref: `o${r.outing_id}`, at: r.at, deviceName: r.device_name, recordedBy: by }
      : { kind: "event", id: r.event_id!, ref: `e${r.event_id}`, at: r.at, deviceName: r.device_name, recordedBy: by };
  });
}
