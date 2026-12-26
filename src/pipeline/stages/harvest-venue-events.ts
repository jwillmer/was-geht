import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { deleteOrRetire, RETIRED_VERDICT } from "./events-retire.ts";
import { titleNorm } from "../sources/municipal-events.ts";
import {
  applyBeurenDetail,
  parseVenueFamily,
  type VenueEvent,
  type VenueFamily,
} from "../sources/venue-events.ts";
import { effectiveEnd, localNow } from "../../core/time.ts";
import { recentTownHistory, USUAL_NIGHTS } from "../town-history.ts";
import { mayFetch, type TownResult } from "./harvest-events.ts";
import { markWithdrawn } from "./events-withdraw.ts";

/**
 * Venue calendars into the `event` table: the programme of a place this database publishes.
 *
 * WHY THIS STAGE EXISTS SEPARATELY FROM `harvest-events`. Beuren the municipality is already
 * harvested and carries ten events, none of them the museum's — the Freilichtmuseum publishes
 * its own programme on its own site and the town calendar does not mirror it. A venue calendar
 * is therefore not a sixty-fourth town, and pretending it were would file a museum's events
 * under a municipality centroid and leave `outing_id` empty for no reason.
 *
 * WHAT THIS STAGE DOES THAT `harvest-events` REFUSES TO DO, and why the refusal does not apply:
 *
 *   It WRITES `outing_id`. Municipal events may not have one because attaching them by
 *   coordinate measured 59% wrong on the destination.one pool. Here the attachment is by
 *   IDENTITY — `venue-calendars.json` names outing 3984 — so there is no matching step to be
 *   wrong about, and an error would be a visible typo in a one-line config.
 *
 *   It writes the VENUE's coordinate, with `coord_precision = 'venue'`. Not derived from any
 *   string: it is the coordinate the outing already carries, harvested from OSM.
 *
 * Rows still land with `family_ok` NULL. Nothing reaches a card from here; `events:family`
 * judges, and NULL means "not shown".
 */

const here = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(here, "../sources/venue-calendars.json");

/** Politeness per host. One museum's web server, not an API. */
const HOST_GAP_MS = 1_100;

export type VenueConfig = {
  outingId: number;
  venue: string;
  family: VenueFamily;
  url: string;
  censusCount: number;
};

export type VenueHarvestStats = {
  venues: number;
  venuesFetched: number;
  venuesBlocked: number;
  venuesFailed: number;
  parsed: number;
  /** Detail pages fetched, one per upcoming event that links to one. */
  detailsFetched: number;
  inserted: number;
  updated: number;
  skippedPast: number;
  skippedNoOuting: number;
  withPrice: number;
  withSignup: number;
  pruned: number;
  /** Rows taken off the lists because the programme stopped listing them. */
  withdrawn: number;
  byFamily: Record<string, number>;
  /** What each venue gave, in the shape the towns use, so the same rule can watch them. */
  byVenue: TownResult[];
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Anchor = {
  id: number;
  name: string;
  municipality: string | null;
  lat: number;
  lon: number;
  drive_minutes: number | null;
};

export async function harvestVenueEvents(
  db: Db,
  opts: {
    force?: boolean;
    limit?: number;
    only?: string;
    details?: boolean;
    /** How old a cached page may be. The nightly refresh asks for less than a day. */
    maxAgeMs?: number;
  } = {},
): Promise<VenueHarvestStats> {
  const stats: VenueHarvestStats = {
    venues: 0,
    venuesFetched: 0,
    venuesBlocked: 0,
    venuesFailed: 0,
    parsed: 0,
    detailsFetched: 0,
    inserted: 0,
    updated: 0,
    skippedPast: 0,
    skippedNoOuting: 0,
    withPrice: 0,
    withSignup: 0,
    pruned: 0,
    withdrawn: 0,
    byFamily: {},
    byVenue: [],
  };

  const runId = startRun(db, "harvest-venue-events");
  try {
    const all = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as VenueConfig[];
    let venues = all;
    if (opts.only) {
      const wanted = new Set(opts.only.split(",").map((s) => s.trim()));
      venues = venues.filter((v) => wanted.has(v.family) || wanted.has(v.venue));
    }
    if (opts.limit) venues = venues.slice(0, opts.limit);
    stats.venues = venues.length;

    const now = new Date();
    const cutoff = localNow(now);
    const history = recentTownHistory(db, USUAL_NIGHTS, "venues");
    const lastHit = new Map<string, number>();

    const polite = async (host: string): Promise<void> => {
      const since = Date.now() - (lastHit.get(host) ?? 0);
      if (since < HOST_GAP_MS) await sleep(HOST_GAP_MS - since);
      lastHit.set(host, Date.now());
    };

    for (const venue of venues) {
      const host = new URL(venue.url).hostname;

      // The outing IS the attachment. Without it there is nothing to attach to and no
      // coordinate to use, and inventing either is the whole thing this class avoids.
      const anchor = db
        .prepare(
          `SELECT id, name, municipality, lat, lon, drive_minutes
             FROM outing WHERE id = ? AND status IN ('candidate','published')`,
        )
        .get(venue.outingId) as Anchor | undefined;
      if (!anchor) {
        stats.skippedNoOuting++;
        process.stdout.write(`  ${venue.venue}: outing ${venue.outingId} not published\n`);
        continue;
      }

      if (!(await mayFetch(db, venue.url, opts.force ?? false))) {
        stats.venuesBlocked++;
        stats.byVenue.push({ town: venue.venue, events: 0, outcome: "refused" });
        process.stdout.write(`  ${venue.venue}: robots.txt refuses ${host}\n`);
        continue;
      }

      await polite(host);
      let body: string;
      let cached: boolean;
      try {
        const res = await cachedFetch(db, venue.url, {
          timeoutMs: 30_000,
          retries: 1,
          // A programme changes weekly; a month-old copy would quietly serve stale dates.
          maxAgeMs: opts.maxAgeMs ?? 24 * 60 * 60 * 1000,
          ...(opts.force ? { force: true } : {}),
        });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        body = res.body;
        cached = res.cached;
      } catch (err) {
        stats.venuesFailed++;
        stats.byVenue.push({ town: venue.venue, events: 0, outcome: "failed" });
        process.stdout.write(`  ${venue.venue}: ${(err as Error).message}\n`);
        continue;
      }
      stats.venuesFetched++;

      const events = parseVenueFamily(venue.family, body, venue.url, now);
      stats.parsed += events.length;
      stats.byFamily[venue.family] = (stats.byFamily[venue.family] ?? 0) + events.length;

      const live = events.filter((ev) => effectiveEnd(ev.startsAt, ev.endsAt) >= cutoff);
      stats.skippedPast += events.length - live.length;
      const result: TownResult = {
        town: venue.venue,
        events: events.length,
        upcoming: live.length,
        outcome: cached ? "cached" : "ok",
      };
      stats.byVenue.push(result);

      // Detail pages are fetched only for events still to come. The page a family will never
      // see is not worth a request, and on this calendar that is 112 of 150 rows.
      const enriched: VenueEvent[] = [];
      for (const ev of live) {
        if (opts.details === false || !ev.url || new URL(ev.url).hostname !== host) {
          enriched.push(ev);
          continue;
        }
        await polite(host);
        try {
          const res = await cachedFetch(db, ev.url, {
            timeoutMs: 30_000,
            retries: 1,
            maxAgeMs: opts.maxAgeMs ?? 24 * 60 * 60 * 1000,
            ...(opts.force ? { force: true } : {}),
          });
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          stats.detailsFetched++;
          enriched.push(applyBeurenDetail(ev, res.body));
        } catch {
          // A detail page that will not load costs the prose, not the event.
          enriched.push(ev);
        }
      }

      tx(db, () => {
        for (const ev of enriched) {
          const { isNew } = upsertVenueEvent(db, venue, ev, anchor);
          if (isNew) stats.inserted++;
          else stats.updated++;
          if (ev.price) stats.withPrice++;
          if (ev.signup) stats.withSignup++;
        }
        stats.withdrawn += markWithdrawn(db, {
          sourceKind: venue.family,
          prefix: `${venue.outingId}#`,
          events,
          coverage: "all",
          result,
          history,
        }, now);
      });
    }

    stats.pruned = pruneDepartedVenues(db, all, opts);

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Delete the events of a venue that is no longer in the config, and only those.
 *
 * Same argument as the municipal prune: a dropped venue's rows would otherwise sit in the
 * table, still dated and still inside the drive rings, with nothing in the run that dropped
 * them to say so. Scoped by `source_kind` so it can never reach a municipal or human row, and
 * skipped entirely on a narrowed run, where the absent venues were merely not visited.
 */
export function pruneDepartedVenues(
  db: Db,
  all: VenueConfig[],
  opts: { limit?: number; only?: string },
): number {
  if (opts.limit !== undefined || opts.only !== undefined) return 0;
  const families = [...new Set(all.map((v) => v.family))];
  const keep = all.map((v) => `${v.outingId}#`);
  if (families.length === 0) return 0;

  const rows = db
    .prepare(
      `SELECT id, external_id, family_verdict FROM event
        WHERE source_kind IN (${families.map(() => "?").join(", ")})`,
    )
    .all(...families) as Array<{ id: number; external_id: string; family_verdict: string | null }>;

  // A bookmarked Termin is retired rather than deleted: the bookmark would cascade with it.
  const departed = rows
    .filter((row) => row.family_verdict !== RETIRED_VERDICT)
    .filter((row) => !keep.some((prefix) => row.external_id.startsWith(prefix)))
    .map((row) => row.id);
  return deleteOrRetire(db, departed).deleted;
}

function upsertVenueEvent(
  db: Db,
  venue: VenueConfig,
  ev: VenueEvent,
  anchor: Anchor,
): { isNew: boolean } {
  const now = nowIso();
  // Scoped to the outing, not the venue name: the id is what the config actually keys on, and
  // a renamed museum must not orphan its own rows.
  const externalId = `${venue.outingId}#${ev.externalId}`;

  const existing = db
    .prepare("SELECT id FROM event WHERE source_kind = ? AND external_id = ?")
    .get(venue.family, externalId) as { id: number } | undefined;

  if (existing) {
    // `family_ok` is deliberately NOT reset: a judgement already made stands across
    // re-harvests, exactly as in the municipal stage.
    db.prepare(
      `UPDATE event SET title = ?, title_norm = ?, summary = ?, venue_text = ?, organizer = ?,
                        starts_at = ?, ends_at = ?, all_day = ?, price = ?, signup = ?,
                        audience = ?,
                        lat = ?, lon = ?, coord_precision = 'venue', drive_minutes = ?,
                        url = ?, outing_id = ?, last_seen_at = ?,
                        missing_since = NULL, withdrawn_at = NULL
                  WHERE id = ?`,
    ).run(
      ev.title, titleNorm(ev.title), ev.summary, ev.venueText ?? venue.venue, ev.organizer,
      ev.startsAt, ev.endsAt, ev.allDay ? 1 : 0, ev.price, ev.signup, ev.audience,
      anchor.lat, anchor.lon, anchor.drive_minutes, ev.url, anchor.id, now, existing.id,
    );
    return { isNew: false };
  }

  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                        venue_text, organizer, starts_at, ends_at, all_day, price, signup,
                        audience, lat, lon, coord_precision, drive_minutes, url, licence,
                        attribution, outing_id, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'venue', ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    venue.family, externalId, anchor.municipality ?? venue.venue, ev.title, titleNorm(ev.title),
    ev.summary, ev.venueText ?? venue.venue, ev.organizer, ev.startsAt, ev.endsAt,
    ev.allDay ? 1 : 0, ev.price, ev.signup, ev.audience,
    anchor.lat, anchor.lon, anchor.drive_minutes, ev.url, venue.venue, anchor.id, now, now,
  );
  return { isNew: true };
}
