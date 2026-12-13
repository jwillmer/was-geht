import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { KOMMONE_PORTALS, type KommonePortal } from "../sources/kommone-portal.ts";

/**
 * The structured record behind a komm.ONE Termin, which the .ics is a lossy export of.
 *
 * Four towns publish their calendar as `kommone_ics`, and the feed is thin on purpose: across
 * 1 695 VEVENTs it carries `URL` zero times, `ORGANIZER` zero times, `CATEGORIES` zero times,
 * `ATTACH` zero times and `GEO` zero times. Everything a card wants — who is running it, what
 * it costs, where exactly, and a picture — was stripped on the way out. That is why 1 056 of
 * the 1 606 undecided upcoming events are `kommone_ics`: the harvest was never given enough
 * to decide with.
 *
 * The same portal serves the calendar it exported FROM, as anonymous JSON, in one request per
 * town:
 *
 *   https://<host>/site/<SiteName>/VXC/<calendarNode>/loadData/loadData.json?anz=2000
 *
 * Measured: Ludwigsburg returns 1 060 records where the .ics has 1 008, Esslingen 580 where
 * the .ics has 580. Of the 210 upcoming rows the family can see, 209 join, and on those
 * `org` is populated 209/209 and `img_src` 209/209. Four GETs replace what 210 detail-page
 * crawls would have cost at a 30-second crawl delay.
 *
 * WHAT THIS STAGE DELIBERATELY DOES NOT DO: it does not read `kat`/`kategorie` and it does not
 * touch `audience`, `family_ok` or `family_verdict`. Turning a town's category into a
 * suitability verdict is a judgement about a one-, three- and six-year-old, it needs its own
 * measured precision, and it lives in `kommone-categories.ts`. This stage moves facts the
 * portal states outright; that one decides something.
 */
type PortalRecord = {
  /** The portal's `nodeID`. Joins to the first segment of our `external_id`. */
  id?: string | number;
  titel?: string;
  org?: string;
  img_src?: string;
  img_copyright?: string;
  img_titel?: string;
  location_latitude?: string | number;
  location_longitude?: string | number;
};

export type KommoneDetailStats = {
  /** Towns whose portal answered with usable JSON. */
  portals: number;
  /** Records read across those portals. */
  records: number;
  /** Our events that found their record by id AND agreed on the title. */
  joined: number;
  /** Found by id but the title disagreed, so refused outright. See `TITLE_GATE`. */
  refused_title: number;
  organizers: number;
  urls: number;
  images: number;
  coords: number;
  /** Image candidates the portal offered that were declined, by reason. */
  declined: Record<string, number>;
};

/**
 * The portal node id buried in our external id.
 *
 * `harvest-events` writes `<municipality>#<UID>`, and the komm.ONE UID is itself
 * `<nodeID>-<parentRecord>-<epochMillis>`:
 *
 *   Esslingen am Neckar#523246250251-523234639653-1806703200000
 *                       ^^^^^^^^^^^^ the join key
 *
 * So the municipality prefix comes off first and only then the UID splits. Getting that
 * backwards is silent — `"Esslingen am Neckar#523246250251"` fails the digit test, every row
 * returns null, and the stage reports a clean run that joined nothing at all.
 *
 * Proof that segment one is the portal's `nodeID` came free out of `fetch_cache`: the two
 * single-event `.ics` files the census downloaded are addressed `?nodeID=523255676511` and
 * `?nodeID=523256108552`, and those are exactly the first segment of the UID inside each file.
 */
export function portalIdOf(externalId: string | null): string | null {
  if (!externalId) return null;
  const uid = externalId.slice(externalId.lastIndexOf("#") + 1);
  const first = uid.split("-")[0];
  return /^\d{6,}$/.test(first ?? "") ? (first as string) : null;
}

/**
 * The gate: the portal's title must equal ours exactly, or the row is refused.
 *
 * It held 209 of 209 on the live rows, which is what makes it usable as a gate rather than as
 * a warning — a rule that fires on everything tells you nothing when it fires. The id alone
 * would be enough if the portal never reused a node, and there is no evidence either way; the
 * title is the cheap second opinion that makes a reuse show up as a refusal instead of as an
 * organiser silently landing on the wrong Termin.
 *
 * Whitespace only, and no case folding. Two titles differing in case are two different strings
 * and this gate has no business deciding which one the town meant.
 */
const TITLE_GATE = (ours: string | null, theirs: string | undefined): boolean =>
  Boolean(ours && theirs && ours.trim() === theirs.trim());

/** Everything the portal serves is on its own host; a relative `img_src` resolves against it. */
function absolute(src: string, origin: string): string | null {
  try {
    // The portal HTML-escapes its own query strings: `?x-zoom=true&amp;f=%2Fsite…`. Left as
    // `&amp;` the URL fetches a different (and usually missing) rendering.
    return new URL(src.replace(/&amp;/g, "&"), origin).toString();
  } catch {
    return null;
  }
}

/**
 * Reasons a portal picture is not a picture of the Termin, in the order they are checked.
 *
 * The komm.ONE portals are better behaved than the TYPO3 towns — `img_src` is populated on
 * 1 023 of 1 060 Ludwigsburg records across 595 DISTINCT files, and on 580 of 580 Esslingen
 * records across 261, so this is a real per-event field and not one category placeholder
 * repeated. But the same three failure modes from `events-detail.ts` still appear, so the
 * same gates run here rather than being re-derived: template furniture, a placeholder by
 * name, and a coat of arms.
 *
 * `wappen` is checked ANYWHERE in the name here, not only after a path separator. Municipal
 * arms arrive through this field as `Wappen-Gemeinde-Gomadingen_Standard-Beitragsbild.png`
 * but also as `csm_Daniel_Traub_-_Wappen_Stadt_und_Stadtteile_1_.jpg`, and the second form
 * slips a boundary-anchored rule. German municipal arms carry a use restriction that is not
 * copyright and that this project has no answer to, so they are refused rather than stored
 * as "the town's picture".
 */
const TEMPLATE_ASSET = /\/(?:templates|typo3conf|typo3temp|bundles|css_gfx)\/|\/assets\/(?:img|images)\//i;
const PLACEHOLDER = /(?:^|[\/_-])(?:changeme|dummy|platzhalter|noimage|no-image|placeholder|default|logo|banner|linkvorlage|facebook-linkvorlage)[\w-]*(?:[._-]|$)/i;
const CREST = /(?:^|[\/_-])(?:stadt|gemeinde)?wappen(?:[._-]|$)/i;
const PHOTO_EXT = /\.(jpe?g|png|webp|avif)(?:$|[?#])/i;

export function portalImageRefusal(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return "not a url";
  }
  // The rendering endpoint puts the real filename in the query, not the path
  // (`/resize/foo.jpg?x-zoom=true&f=%2Fsite%2F…`), so both are searched.
  const whole = decodeURIComponent(url);
  if (!PHOTO_EXT.test(path) && !PHOTO_EXT.test(whole)) return "not a photograph";
  if (TEMPLATE_ASSET.test(path)) return "template path";
  if (CREST.test(whole)) return "coat of arms";
  if (PLACEHOLDER.test(whole)) return "placeholder name";
  return null;
}

/**
 * The Termin's own page on the portal, or null where the portal does not render one.
 *
 * Verified 10/10 across Ludwigsburg, Winnenden and Schwieberdingen. Esslingen is the
 * exception and it is a measured one: three URL forms and a session-cookie run all return the
 * calendar index instead of the event, because its calendar is client-rendered and there is
 * no server-side detail page to link to. So Esslingen's rows get an organiser and a picture
 * and NO url — an honest gap, rather than a link that lands the family on a list.
 *
 * `calendarNode` is NOT the `zmservice` number in the feed URL. It matches for Esslingen and
 * Schwieberdingen and differs for Ludwigsburg (16990284 vs 16990087) and Winnenden (23640646
 * vs 23913897), and the wrong number returns a DIFFERENT PAGE WITH A 200 — the first probe
 * against Winnenden came back as the "Veranstaltungen Selbsteintrag" form. That is why it is
 * a discovered constant in the config and not derived here.
 */
function detailUrl(portal: KommonePortal, id: string): string | null {
  if (!portal.detailPages) return null;
  return `${portal.origin}/site/${portal.siteName}/node/${portal.calendarNode}`
    + `/zmdetail_${id}/index.html?nodeID=${id}`;
}

type EventRow = {
  id: number;
  external_id: string | null;
  title: string | null;
  url: string | null;
  organizer: string | null;
  coord_precision: string | null;
};

/**
 * Read one town's whole calendar, then fill what the .ics dropped.
 *
 * Never overwrites a value that is already there. `organizer` and `url` are written only
 * where ours is NULL, which is both the `human` layer rule and the cheaper thing: on a
 * re-run the second pass writes nothing and costs one cached GET.
 */
export async function fetchKommoneDetails(
  db: Db,
  opts: { force?: boolean; limit?: number } = {},
): Promise<KommoneDetailStats> {
  const stats: KommoneDetailStats = {
    portals: 0,
    records: 0,
    joined: 0,
    refused_title: 0,
    organizers: 0,
    urls: 0,
    images: 0,
    coords: 0,
    declined: {},
  };
  const decline = (why: string) => {
    stats.declined[why] = (stats.declined[why] ?? 0) + 1;
  };

  const runId = startRun(db, "kommone-detail");
  try {
    const rows = db
      .prepare(
        `SELECT id, external_id, title, url, organizer, coord_precision
           FROM event
          WHERE source_kind = 'kommone_ics'
          ORDER BY id
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as EventRow[];

    /** Our rows, grouped by the portal id in their external id, for an O(1) join. */
    const byPortalId = new Map<string, EventRow[]>();
    for (const row of rows) {
      const pid = portalIdOf(row.external_id);
      if (!pid) continue;
      const bucket = byPortalId.get(pid);
      if (bucket) bucket.push(row);
      else byPortalId.set(pid, [row]);
    }

    for (const portal of KOMMONE_PORTALS) {
      const url = `${portal.origin}/site/${portal.siteName}/VXC/${portal.calendarNode}`
        + `/loadData/loadData.json?anz=2000`;
      const res = await cachedFetch(db, url, {
        force: Boolean(opts.force),
        headers: { accept: "application/json" },
        // A day, not the 30-day default: this is the field that decides whether a Termin is
        // visible at all, and a calendar changes far faster than a POI does.
        maxAgeMs: 24 * 60 * 60 * 1000,
      });

      // A 404 or an HTML error page is a FETCH FAILURE, never "this town has no organisers".
      // Winnenden and Schwieberdingen 404 here and render their lists server-side instead;
      // silently treating that as an empty calendar would blank two towns.
      let records: PortalRecord[];
      try {
        const parsed = JSON.parse(res.body) as unknown;
        if (!Array.isArray(parsed)) throw new Error("not an array");
        records = parsed as PortalRecord[];
      } catch {
        continue;
      }
      stats.portals += 1;
      stats.records += records.length;

      for (const rec of records) {
        const pid = rec.id === undefined || rec.id === null ? null : String(rec.id);
        if (!pid) continue;
        const ours = byPortalId.get(pid);
        if (!ours) continue;

        for (const row of ours) {
          if (!TITLE_GATE(row.title, rec.titel)) {
            stats.refused_title += 1;
            continue;
          }
          stats.joined += 1;

          const org = rec.org?.trim() || null;
          const link = detailUrl(portal, pid);
          const lat = Number(rec.location_latitude);
          const lon = Number(rec.location_longitude);
          const hasPoint = Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0);

          tx(db, () => {
            if (org && !row.organizer) {
              db.prepare("UPDATE event SET organizer = ? WHERE id = ? AND organizer IS NULL")
                .run(org, row.id);
              stats.organizers += 1;
            }
            if (link && !row.url) {
              db.prepare("UPDATE event SET url = ? WHERE id = ? AND url IS NULL")
                .run(link, row.id);
              stats.urls += 1;
            }
            // Only ever an upgrade away from the town centroid. A `venue` point was derived
            // from a stated street address by `events-geocode`, and the two agree to a median
            // 11 m where both exist, so there is nothing to gain by overwriting one.
            if (hasPoint && row.coord_precision !== "venue") {
              db.prepare(
                `UPDATE event SET lat = ?, lon = ?, coord_precision = 'venue', drive_minutes = NULL
                  WHERE id = ? AND coord_precision IS NOT 'venue'`,
              ).run(lat, lon, row.id);
              stats.coords += 1;
            }
          });

          if (rec.img_src) {
            const abs = absolute(rec.img_src, portal.origin);
            const why = abs === null ? "not a url" : portalImageRefusal(abs);
            if (abs === null || why !== null) {
              decline(why ?? "not a url");
            } else {
              // `img_copyright` is the town's OWN credit line, published beside the picture.
              // Storing it is evidence, not laundering — the distinction that matters is that
              // `rights` stays 'unverified' and `licence` stays NULL. A credit says who took
              // the photograph; it does not say we may show it. Several of these are stock
              // (`adobestock`, `fotolia`, `pixabay`) licensed to the town, and that licence
              // does not travel, which is exactly why the DELETE before any public deployment
              // keys on `rights` and not on whether a name is present.
              const credit = rec.img_copyright?.trim() || null;
              // The conflict target has to repeat the partial index's WHERE clause verbatim.
              // `image_event_source` is `UNIQUE (event_id, source_url) WHERE event_id IS NOT
              // NULL AND source_url IS NOT NULL`, and without the predicate SQLite reports
              // "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"
              // rather than anything about partiality.
              const changes = db
                .prepare(
                  `INSERT INTO image (event_id, tier, url, attribution, source_url, rights, created_at)
                     VALUES (?, 'web', ?, ?, ?, 'unverified', ?)
                   ON CONFLICT (event_id, source_url)
                     WHERE event_id IS NOT NULL AND source_url IS NOT NULL
                     DO NOTHING`,
                )
                .run(row.id, abs, credit, link ?? url, nowIso()).changes;
              if (changes > 0) stats.images += 1;
            }
          }
        }
      }
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
