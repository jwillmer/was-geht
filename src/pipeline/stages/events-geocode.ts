import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch, isCached } from "../../lib/http.ts";
import { ENINGEN, haversineM } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Give an event the coordinate its own announcement already carried.
 *
 * 267 of the 281 upcoming family events sit at `coord_precision = 'municipality'` — the town
 * centroid — because that is all `harvest-events` can honestly derive from a calendar feed.
 * But 162 of them state a full street address in `venue_text` and always did:
 *
 *   Stadtbücherei | Kutschersaal, Webergasse 4-6, 73728 Esslingen am Neckar
 *
 * Nothing had to be crawled to learn that; it has been sitting in the column since the row
 * was written. This stage turns the string into a point, and the point into a drive time.
 * That is aimed squarely at the rule that outranks the others: a card that sends the family
 * forty minutes to the wrong place is worse than no card, and a town centre is the wrong
 * place by up to several kilometres in a town the size of Ludwigsburg.
 *
 * WHAT IT REFUSES, and it refuses a lot on purpose (ADR 0002):
 *
 *   - a `venue_text` with no house number in it. "Ev. Gemeindehaus Unterhausen" names a
 *     building we cannot find and must not guess at.
 *   - a result whose postcode is not the postcode we asked for. This is the whole guard
 *     against the same street name in the next town, and it is cheap and total.
 *   - a result with no `house_number` of its own. Nominatim will happily hand back the
 *     centre of a 2 km street, which is a different kind of wrong answer, not a better one.
 *   - two results that disagree with each other by more than 150 m.
 *   - a point further than 25 km from the municipality the event says it is in.
 *
 * A refusal leaves the row exactly as it was: the town centroid, still labelled as such. The
 * card then says what it always said, which is the correct behaviour for a thing we do not
 * know.
 *
 * ONE LOOKUP PER VENUE, not per event. 281 events sit at 61 distinct venues, and one of them
 * carries 64 of them. Nominatim's usage policy is one request a second and this stage honours
 * it, so the difference is a minute of work against five.
 */

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const OSRM = "https://router.project-osrm.org";
const MIN_GAP_MS = 1_100;

/** How far a geocoded venue may sit from the town it claims to be in. */
const MAX_FROM_TOWN_M = 25_000;
/** How far two candidate results may disagree and still be treated as the same place. */
const AGREE_M = 150;

let lastCall = 0;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type VenueGeocodeStats = {
  /** Distinct venues looked at. */
  venues: number;
  /** Venues whose text carries a street, a number and a postcode. */
  addressable: number;
  /** Venues resolved to a house number. */
  located: number;
  /** EVENTS moved off the town centroid. */
  events: number;
  /** Drive times re-routed from the new points. */
  rerouted: number;

  /** No street-and-number, or no postcode. Asked nothing. */
  skippedNoAddress: number;
  /** Already sits on a venue coordinate. Only reachable under `force`. */
  skippedHaveVenue: number;
  /** Nominatim returned nothing for the address. */
  noResult: number;
  /** Every result was for a different postcode. */
  rejectedPostcode: number;
  /** Nominatim knows the street but not the number. */
  rejectedNoHouseNumber: number;
  /** Results disagreed with each other. */
  rejectedDisagreed: number;
  /** The point is not near the town the event says it is in. */
  rejectedFarFromTown: number;
  /** A request that did not come back. Not a refusal. */
  failed: number;
};

/** A venue address we are willing to ask about. */
export type VenueAddress = {
  /** What goes to the geocoder: street, number, postcode, town. Never the venue's own name. */
  query: string;
  street: string;
  postcode: string;
};

/**
 * The postal address inside a venue string, or null.
 *
 * The venue's OWN NAME IS DELIBERATELY LEFT OUT of the query. "Stadtbücherei | Kutschersaal"
 * is how the town writes it on a poster, not how OSM spells it, and including it turns a
 * lookup that would have matched an exact house number into a fuzzy name search over the
 * whole country. The street, the number and the postcode identify the building on their own,
 * and the postcode is what verifies the answer afterwards.
 *
 * A number is required. Without one there is nothing to check the result against, and
 * "Marktplatz" on its own is a square, not an address.
 */
export function venueAddress(venueText: string | null | undefined): VenueAddress | null {
  const text = String(venueText ?? "").trim();
  if (!text) return null;

  const postcode = /\b(\d{5})\b/.exec(text)?.[1];
  if (!postcode) return null;

  // Parentheticals come out first. The source uses them for the room, the building or the
  // school the street belongs to, and they land BETWEEN the street and its number often
  // enough to matter: `Brahmsweg (Schlösslesfeldschule) 30` carries four events on its own.
  const flat = text.replace(/\([^)]*\)/g, " ");

  // Street plus house number. The number may carry a range or a letter ("4-6", "9/1", "21a"),
  // which is exactly how the source writes it and what Nominatim expects to see.
  //
  // TWO SHAPES, and the second is not optional. A German street name either compounds its
  // type word (`Hindenburgstraße`) or stands it off behind a qualifier (`Schorndorfer
  // Straße`, `Stuttgarter Str.`, `Alte Gasse`). Matching only the compound form threw away
  // 30 of the 258 upcoming events — 19 of them on `Ev. Auferstehungskirche, Schorndorfer
  // Straße 78` alone. The stand-off branch requires the type word to be CAPITALISED, which
  // is what stops it reading `Museum am Markt 5` as a street: `am` is a preposition, not a
  // qualifier, and a hall with a number is not an address.
  const street =
    /([A-ZÄÖÜ][\wäöüßÄÖÜ.-]*(?:stra(?:ß|ss)e|str\.|weg|gasse|allee|platz|ring|damm|hof|markt)|[A-ZÄÖÜ][\wäöüßÄÖÜ.-]*\s+(?:Stra(?:ß|ss)e|Str\.|Weg|Gasse|Allee|Platz|Ring|Damm|Hof|Markt))\s+(\d+\s*[a-zA-Z]?(?:\s*[-/]\s*\d+\s*[a-zA-Z]?)?)/
      .exec(flat);
  if (!street) return null;

  // The town as the source spells it: whatever follows the postcode, minus any trailing
  // parenthetical. Falls back to nothing rather than to a guess.
  const town = /\b\d{5}\s+([^,;(]+)/.exec(flat)?.[1]?.trim() ?? "";
  const streetLine = `${street[1]!} ${street[2]!.replace(/\s+/g, "")}`;

  return {
    query: [streetLine, `${postcode}${town ? ` ${town}` : ""}`, "Deutschland"].join(", "),
    street: streetLine,
    postcode,
  };
}

type NominatimHit = {
  lat: string;
  lon: string;
  address?: { postcode?: string; house_number?: string };
};

type VenueRow = {
  venue_text: string;
  municipality: string;
  /** The town centroid the events currently sit on, used as the sanity anchor. */
  lat: number;
  lon: number;
  events: number;
};

export async function geocodeEventVenues(
  db: Db,
  opts: { limit?: number; force?: boolean } = {},
): Promise<VenueGeocodeStats> {
  const stats: VenueGeocodeStats = {
    venues: 0, addressable: 0, located: 0, events: 0, rerouted: 0,
    skippedNoAddress: 0, skippedHaveVenue: 0, noResult: 0,
    rejectedPostcode: 0, rejectedNoHouseNumber: 0, rejectedDisagreed: 0,
    rejectedFarFromTown: 0, failed: 0,
  };
  const runId = startRun(db, "events-geocode");

  try {
    // One row per venue, not per event. `lat`/`lon` are the town centroid every event at this
    // venue currently shares, which is what the distance sanity check measures against.
    const venues = db
      .prepare(
        `SELECT venue_text, municipality, min(lat) AS lat, min(lon) AS lon, count(*) AS events
           FROM event
          WHERE venue_text IS NOT NULL
            AND lat IS NOT NULL AND lon IS NOT NULL
            AND starts_at >= date('now')
            ${opts.force ? "" : "AND coord_precision = 'municipality'"}
          GROUP BY venue_text, municipality
          ORDER BY count(*) DESC
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as VenueRow[];

    const located: Array<{ venue: VenueRow; lat: number; lon: number }> = [];

    for (const venue of venues) {
      stats.venues += 1;
      const addr = venueAddress(venue.venue_text);
      if (!addr) { stats.skippedNoAddress += 1; continue; }
      stats.addressable += 1;

      let hits: NominatimHit[];
      try {
        hits = await search(db, addr.query, Boolean(opts.force));
      } catch {
        stats.failed += 1;
        continue;
      }
      if (!hits.length) { stats.noResult += 1; continue; }

      const right = hits.filter((h) => h.address?.postcode === addr.postcode);
      if (!right.length) { stats.rejectedPostcode += 1; continue; }

      const numbered = right.filter((h) => Boolean(h.address?.house_number));
      if (!numbered.length) { stats.rejectedNoHouseNumber += 1; continue; }

      const points = numbered.map((h) => ({ lat: Number(h.lat), lon: Number(h.lon) }));
      const first = points[0]!;
      const spread = points.every(
        (p) => haversineM(first, p) <= AGREE_M,
      );
      if (!spread) { stats.rejectedDisagreed += 1; continue; }

      if (haversineM({ lat: venue.lat, lon: venue.lon }, first) > MAX_FROM_TOWN_M) {
        stats.rejectedFarFromTown += 1;
        continue;
      }

      stats.located += 1;
      located.push({ venue, lat: first.lat, lon: first.lon });
    }

    // Drive times for the points we accepted, from the same OSRM table endpoint the outings
    // use, so an event's minutes and an outing's minutes mean the same thing.
    const minutes = await driveMinutesFor(
      db,
      located.map((l) => ({ lat: l.lat, lon: l.lon })),
      Boolean(opts.force),
    );

    const now = nowIso();
    tx(db, () => {
      const write = db.prepare(
        `UPDATE event
            SET lat = ?, lon = ?, coord_precision = 'venue',
                drive_minutes = coalesce(?, drive_minutes), last_seen_at = ?
          WHERE venue_text = ? AND municipality = ?
            AND starts_at >= date('now')`,
      );
      located.forEach((l, i) => {
        const m = minutes[i] ?? null;
        if (m !== null) stats.rerouted += 1;
        const res = write.run(
          l.lat, l.lon, m, now, l.venue.venue_text, l.venue.municipality,
        );
        stats.events += Number(res.changes);
      });
    });

    stats.rerouted += await routeUnrouted(db, Boolean(opts.force));

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * Ask Nominatim for an address.
 *
 * The polite gap is only paid when a request is actually going to happen — see `isCached`.
 * A re-run over 61 cached venues used to be a minute of sleeping for nothing.
 */
async function search(db: Db, query: string, force: boolean): Promise<NominatimHit[]> {
  const url =
    `${NOMINATIM}?format=jsonv2&addressdetails=1&countrycodes=de&limit=5` +
    `&q=${encodeURIComponent(query)}`;
  const fetchOpts = {
    timeoutMs: 30_000,
    retries: 1,
    // A building's coordinate does not move. The address text might, and a changed address
    // is a different cache key anyway.
    maxAgeMs: 365 * 24 * 60 * 60 * 1000,
    ...(force ? { force } : {}),
  };

  if (!isCached(db, url, fetchOpts)) {
    const since = Date.now() - lastCall;
    if (since < MIN_GAP_MS) await sleep(MIN_GAP_MS - since);
    lastCall = Date.now();
  }

  const res = await cachedFetch(db, url, fetchOpts);
  if (res.status !== 200) return [];
  const body = JSON.parse(res.body) as NominatimHit[] | { error?: unknown };
  return Array.isArray(body) ? body : [];
}

/**
 * Drive times for events that already sit on a point but were never routed from it.
 *
 * The geocoder is not the only thing that can put an event on a venue coordinate any more:
 * `harvest-events` reads the point the town's own CMS publishes beside the address, and it
 * deliberately does NOT carry the centroid's drive time over to it, because that number was
 * routed to somewhere else. That leaves a NULL — and a NULL drive time passes the ring filter
 * unconditionally, which is how an event ninety minutes away turns up under "≤ 20 Min". This
 * closes that gap for whatever set the coordinate.
 *
 * Grouped by DISTINCT point, because one hall hosts many Termine and OSRM should be asked once.
 */
async function routeUnrouted(db: Db, force: boolean): Promise<number> {
  const points = db
    .prepare(
      `SELECT DISTINCT lat, lon FROM event
        WHERE coord_precision = 'venue' AND drive_minutes IS NULL
          AND lat IS NOT NULL AND lon IS NOT NULL
          AND starts_at >= date('now')`,
    )
    .all() as Array<{ lat: number; lon: number }>;
  if (points.length === 0) return 0;

  const minutes = await driveMinutesFor(db, points, force);
  const now = nowIso();
  let routed = 0;
  tx(db, () => {
    const write = db.prepare(
      `UPDATE event SET drive_minutes = ?, last_seen_at = ?
        WHERE lat = ? AND lon = ? AND coord_precision = 'venue' AND drive_minutes IS NULL`,
    );
    points.forEach((p, i) => {
      const m = minutes[i] ?? null;
      // OSRM declining to route a point is not a reason to invent a number for it.
      if (m === null) return;
      write.run(m, now, p.lat, p.lon);
      routed += 1;
    });
  });
  return routed;
}

/** Driving minutes from home for each point, or null where OSRM would not answer. */
async function driveMinutesFor(
  db: Db,
  points: Array<{ lat: number; lon: number }>,
  force: boolean,
): Promise<Array<number | null>> {
  const out: Array<number | null> = points.map(() => null);
  // OSRM's table endpoint takes the whole list in one URL; 40 keeps it well inside any
  // sensible URL limit and matches the chunking the outing stage settled on.
  for (let i = 0; i < points.length; i += 40) {
    const chunk = points.slice(i, i + 40);
    const coords = [
      `${ENINGEN.lon},${ENINGEN.lat}`,
      ...chunk.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`),
    ].join(";");
    const url = `${OSRM}/table/v1/driving/${coords}?sources=0&annotations=duration`;
    try {
      const res = await cachedFetch(db, url, {
        timeoutMs: 120_000,
        retries: 2,
        ...(force ? { force } : {}),
      });
      if (res.status !== 200) continue;
      const parsed = JSON.parse(res.body) as {
        code?: string;
        durations?: Array<Array<number | null>>;
      };
      if (parsed.code !== "Ok" || !parsed.durations?.[0]) continue;
      const row = parsed.durations[0].slice(1);
      row.forEach((secs, j) => {
        if (typeof secs === "number") out[i + j] = Math.round(secs / 60);
      });
    } catch {
      // A routing failure is not a reason to throw away a good coordinate. The row keeps the
      // town's drive time, which is what it had a moment ago.
    }
  }
  return out;
}
