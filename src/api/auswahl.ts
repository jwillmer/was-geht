/**
 * The selection page: `/api/auswahl?ids=o12,e5,o7`.
 *
 * The assistant answers "where could we go" with a short list and hands out a link to exactly
 * those places (`o<id>`) and events (`e<id>`), in its order. This looks each one up on its own
 * rather than through `listOutings`, which would quietly drop a place the household snoozed or
 * one beyond today's ring: the link named it, so the page shows it. Something that has gone
 * since (an event whose day passed, a place merged away) comes back as `missing` in its slot,
 * so the page can say so instead of closing the gap and shifting the order the family heard.
 */

import type { Db } from "../db/index.ts";
import { getEvent, type EventCard } from "../core/events.ts";
import { getOuting, type OutingDetail } from "../core/outings.ts";

/** At most this many refs in one link; a longer one is not a selection any more. */
export const MAX_SELECTION = 20;

export type SelectionItem =
  | { ref: string; kind: "outing"; card: OutingDetail }
  | { ref: string; kind: "event"; card: EventCard }
  | { ref: string; missing: true };

type Ref = { kind: "outing" | "event"; id: number; ref: string };

/**
 * `o12,e5,o7` into refs, in order and without repeats; a plain German message for anything
 * else. Every token must be well formed: a link with one garbled entry is a broken link, and
 * answering the rest would hide that.
 */
export function parseSelection(raw: string | null): Ref[] | string {
  const tokens = raw === null || raw === "" ? [] : raw.split(",");
  if (tokens.length === 0) return "Keine Auswahl angegeben.";
  if (tokens.length > MAX_SELECTION) return `Eine Auswahl hat höchstens ${MAX_SELECTION} Einträge.`;
  const refs: Ref[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const m = /^([oe])(\d{1,15})$/.exec(token);
    if (!m) return "Diese Auswahl ist nicht lesbar.";
    const id = Number(m[2]);
    const ref = `${m[1]}${id}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push({ kind: m[1] === "o" ? "outing" : "event", id, ref });
  }
  return refs;
}

/**
 * Each ref looked up for `userId`, in the order given. `freeImagesOnly` for a viewer who may not
 * see unverified pictures (everybody; see `freeImagesOnly` in `server.ts`).
 */
export function selection(
  db: Db,
  userId: number,
  refs: Ref[],
  now: Date = new Date(),
  opts: { freeImagesOnly?: boolean } = {},
): SelectionItem[] {
  return refs.map(({ kind, id, ref }): SelectionItem => {
    if (kind === "outing") {
      const card = getOuting(db, userId, id, opts);
      return card ? { ref, kind, card } : { ref, missing: true };
    }
    const card = getEvent(db, id, now, opts);
    return card ? { ref, kind, card } : { ref, missing: true };
  });
}
