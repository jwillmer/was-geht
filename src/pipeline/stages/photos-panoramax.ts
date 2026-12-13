import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { haversineM } from "../../lib/geo.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { MAX_IMAGES_PER_OUTING, MIN_IMAGES_PER_OUTING } from "./photos.ts";

/**
 * Freely licensed street-level pictures from Panoramax, for the cards the Commons stages
 * could not fill — but only the ones whose camera is standing at the place and LOOKING AT IT.
 *
 * Panoramax is the federated, openly licensed street-level archive (OSM France's instance
 * and a dozen others, searched together through the api.panoramax.xyz meta-catalogue). It
 * answers the one question this stage needs asked: "which pictures were taken near this
 * point, facing it?" — `place_position` plus a distance range plus a field-of-view tolerance.
 * No key, no account, and every picture carries a licence and the account that took it.
 *
 * THE API'S FILTER IS A HYPOTHESIS, NOT THE GATE. The search already promises "near, facing
 * the place", and every one of those promises is checked again here, by our code, against
 * the picture's own coordinate and heading. The reason is measured, not general distrust: the
 * API documents that it IGNORES the heading tolerance for 360° pictures ("a nearby place
 * would theoretically always be visible"), and an earlier probe found that 15 of the 17
 * outings that got any hit at all got only 360° road panoramas. A 360° frame taken on the
 * road beside a playground contains the playground somewhere, and mostly contains the road;
 * on a card it is a picture of tarmac. So the gate, in full, every condition required:
 *
 *   1. NOT A PANORAMA. The field of view must be stated and under `MAX_FOV_DEG`, and no
 *      panorama projection may be declared. A missing field of view is refused, not assumed
 *      flat: under ADR 0002 a picture we cannot tell from a panorama is declined with them.
 *   2. CLOSE. Camera within `MAX_DISTANCE_M` of the outing's point, by our haversine.
 *   3. FACING. The camera's heading within `MAX_HEADING_OFF_DEG` of the bearing from the
 *      camera to the point. A picture taken thirty metres away with its back to the place is
 *      the street, not the place.
 *   4. A LICENCE THAT ALLOWS REUSE, from a short closed list (`LICENCES`). Anything else —
 *      NC, ND, an unknown string, nothing — is refused. Same rule as Commons.
 *   5. A NAMED AUTHOR. The same hard gate `commonsGate` applies: a freely licensed picture
 *      we cannot credit is a licence breach wearing a nice picture.
 *
 * WHY THE `mapillary` TIER AND NOT A NEW `panoramax` ONE. `image.tier` is CHECK-constrained,
 * and SQLite cannot alter a CHECK: adding a value means the full table-rebuild migration
 * 0019 had to do. `mapillary` is already the street-level tier — the front end labels it
 * "Straßenbild" — and that is exactly what this is. The provenance is in `source_url` and
 * `attribution`, which both name Panoramax, so nothing is lost by sharing the tier; the day
 * a second street-level source needs telling apart, that is the moment to pay for the
 * migration.
 *
 * Every row is `rights = 'free'` with licence, author and attribution filled, so it counts
 * towards the free floor the Commons stages read and survives the `unverified` purge.
 */

/** The federated search. One request per outing, cached for thirty days like everything. */
const SEARCH_ENDPOINT = "https://api.panoramax.xyz/api/search";

/**
 * The viewer page for one picture, on the same federated front end. It is the `source_url`
 * — the page a reader would open to see where the picture came from — and the dedupe key.
 */
const VIEWER_URL = "https://api.panoramax.xyz/#focus=pic&pic=";

/** What every `VIEWER_URL` starts with: how this stage's rows are told apart in the shared tier. */
const VIEWER_URL_PREFIX = "https://api.panoramax.xyz/";

/** Camera-to-point, in metres. The search asks for exactly this range, and we check it again. */
export const MAX_DISTANCE_M = 30;

/** How far the camera may look past the place and still be looking at it. */
export const MAX_HEADING_OFF_DEG = 30;

/**
 * Below this, the bearing from camera to point is noise. Phone GPS is good to a few metres,
 * so a camera "1 m from the point" may stand on either side of it, and its heading says
 * nothing about whether the place is in frame. ADR 0002: a rule that cannot tell facing from
 * facing away declines both. Panoramax's own default search range starts at 3 m for the same
 * reason.
 */
const MIN_BEARING_DISTANCE_M = 3;

/**
 * The widest view we treat as "facing" something.
 *
 * Not 360. A 200° stitched pano is not a 360° one, and it is no more a picture OF the place:
 * the heading gate only proves the place is in frame when the frame is narrow enough for a
 * heading to mean something. A phone in landscape is about 70°, the widest flat camera in
 * the probe's data 102°; 180° keeps all of those and refuses everything that sees half the
 * horizon or more.
 */
const MAX_FOV_DEG = 180;

/**
 * Pictures per outing. Two, not a card's worth: street-level frames of one place look alike,
 * and a third from the same kerb tells the family nothing the first did not.
 */
export const PER_OUTING = 2;

/**
 * Pictures a human looked at and could not place, refused by id before any gate runs.
 *
 * The gate proves where a camera stood and which way it faced; it cannot prove what is in front
 * of it. When a stored picture shows something nobody can tie to the place, the rule is the
 * project's own: in doubt, no picture. Listing the id here keeps the next run from storing it
 * again. Delete the row by hand as well — this list only stops new ones.
 *
 * - `7f218d8a-…` for `Burg Seeburg (Bad Urach)`: a war memorial 7 m from our point. Nobody
 *   could confirm it stands at the castle site (2026-12-11).
 */
export const REFUSED_PICTURES: ReadonlySet<string> = new Set([
  "7f218d8a-8bae-4675-98cc-a6993beb6da7",
]);

/**
 * The SPDX ids the instances publish, mapped to the human form Commons rows carry, so a
 * card's credit line reads the same whichever stage wrote it. Closed list: an id not here is
 * refused, not guessed at. `CC0-1.0` is the SPDX spelling of `CC0` and the same licence.
 */
const LICENCES: Record<string, string> = {
  "cc-by-sa-4.0": "CC BY-SA 4.0",
  "cc-by-4.0": "CC BY 4.0",
  cc0: "CC0",
  "cc0-1.0": "CC0",
  "etalab-2.0": "Licence Ouverte 2.0",
};

/**
 * Upload tools that file pictures under their own account name, and are not authors.
 *
 * MapComplete uploads under `mapcomplete` and names the actual user as the LAST producer
 * (`["mapcomplete", "5R-MFT"]`, measured). That pattern is handled by reading the last
 * producer; this set is for the case where the tool is the ONLY name given, which would
 * otherwise credit a photograph to an app.
 */
const TOOL_ACCOUNTS = new Set(["mapcomplete"]);

/** The meta-catalogue is volunteer-run. At least 600 ms between real requests, hits at speed. */
const POLITE_GAP_MS = 600;

/** Consecutive failed searches before the run stops instead of hammering a struggling host. */
const ERROR_STREAK_LIMIT = 5;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type PanoramaxPhotoStats = {
  considered: number;
  stored: number;
  /** Outings that gained at least one picture. */
  improved: number;
  /** Panoramax answered, and holds nothing near this point. A clean no. */
  noPicture: number;
  /** Panoramax had pictures near the point and not one passed the gate. */
  noneAccepted: number;
  /** Per PICTURE, not per outing: why each refused candidate was refused, first reason only. */
  rejectedPanorama: number;
  rejectedDistance: number;
  rejectedHeading: number;
  rejectedLicence: number;
  rejectedAuthor: number;
  /** No id, coordinate or JPEG asset — nothing we could store or check. */
  rejectedIncomplete: number;
  /** In `REFUSED_PICTURES`: a human looked and could not place it. */
  rejectedByHand: number;
  /** Passed every gate, and a previous run had already stored this picture for this outing. */
  alreadyHeld: number;
  /** Network errors, non-200 answers and bodies we could not read. Never booked as "nothing". */
  failed: number;
};

type Target = {
  id: number;
  name: string;
  lat: number;
  lon: number;
  images: number;
  /** Panoramax rows already held: `PER_OUTING` is per outing, across runs. */
  held: number;
};

/**
 * The slice of a search result's GeoJSON feature this stage reads. Everything is optional and
 * may be explicitly undefined: it is somebody else's JSON, and the gate checks every field.
 */
export type PanoramaxFeature = {
  id?: string | undefined;
  collection?: string | undefined;
  geometry?: { type?: string; coordinates?: number[] | undefined } | undefined;
  providers?: { name?: string | undefined; roles?: string[] | undefined }[] | undefined;
  assets?: Record<string, { href?: string; type?: string } | undefined> | undefined;
  properties?: {
    license?: string | undefined;
    "view:azimuth"?: number | undefined;
    "pers:interior_orientation"?: { field_of_view?: number | undefined } | undefined;
    exif?: Record<string, string> | undefined;
  } | undefined;
};

/** A picture that passed the gate, with everything the row needs. */
export type AcceptedPicture = {
  id: string;
  collection: string | null;
  url: string;
  sourceUrl: string;
  licence: string;
  author: string;
  distanceM: number;
};

export type Verdict =
  | { ok: true; picture: AcceptedPicture }
  | {
      ok: false;
      reason: "refused" | "panorama" | "distance" | "heading" | "licence" | "author" | "incomplete";
    };

const REJECTION_COUNTER = {
  refused: "rejectedByHand",
  panorama: "rejectedPanorama",
  distance: "rejectedDistance",
  heading: "rejectedHeading",
  licence: "rejectedLicence",
  author: "rejectedAuthor",
  incomplete: "rejectedIncomplete",
} as const satisfies Record<Exclude<Verdict, { ok: true }>["reason"], keyof PanoramaxPhotoStats>;

export async function harvestPanoramaxPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<PanoramaxPhotoStats> {
  const stats: PanoramaxPhotoStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    noPicture: 0,
    noneAccepted: 0,
    rejectedPanorama: 0,
    rejectedDistance: 0,
    rejectedHeading: 0,
    rejectedLicence: 0,
    rejectedAuthor: 0,
    rejectedIncomplete: 0,
    rejectedByHand: 0,
    alreadyHeld: 0,
    failed: 0,
  };
  const runId = startRun(db, "photos-panoramax");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;

  try {
    // Two counts, for two different questions. FREE images decide whether the card still
    // needs work — the same asymmetry the Commons and tag stages document: an unverified
    // stand-in must never be the reason a freely licensed picture is not fetched. ALL images
    // decide how much room is left, because a card shows at most MAX whatever their rights.
    // The room is in the WHERE as well, so `--limit 20` means twenty outings that can
    // actually take a picture rather than twenty full cards skipped one by one. Panoramax
    // rows are counted by `source_url`, not `tier`: `photos:mapillary` writes the same tier,
    // and its rows must not use up this stage's two.
    const held = `(SELECT count(*) FROM image i
                    WHERE i.outing_id = o.id AND i.source_url LIKE '${VIEWER_URL_PREFIX}%')`;
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.lat, o.lon,
                (SELECT count(*) FROM image i WHERE i.outing_id = o.id) AS images,
                ${held} AS held
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            AND (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') < ${MIN_IMAGES_PER_OUTING}
            AND (SELECT count(*) FROM image i WHERE i.outing_id = o.id)
                  < ${MAX_IMAGES_PER_OUTING}
            AND ${held} < ${PER_OUTING}
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    stats.considered = rows.length;
    let errorStreak = 0;

    for (const o of rows) {
      const url = searchUrl(o.lat, o.lon);
      let features: PanoramaxFeature[] | null = null;
      let fresh = true;
      try {
        const res = await cachedFetch(db, url, { force });
        fresh = !res.cached;
        if (fresh) await sleep(POLITE_GAP_MS);
        // A 404 or a 400 is cached by `cachedFetch` like any answer. It is still not
        // "Panoramax has nothing here" — that is a 200 with an empty list — so it is a
        // failure, every run, until a `--force` asks again.
        features = res.status === 200 ? parseSearch(res.body) : null;
      } catch {
        // `cachedFetch` already retried with backoff; the gap is paid on the way out as well,
        // because a failure is the moment we are least entitled to ask again at once.
        await sleep(POLITE_GAP_MS);
      }
      if (!features) {
        stats.failed++;
        // Only a failure we just asked for feeds the streak. A cached 404 is replayed on every
        // run until `--force`; letting five of those in a row stop the run would stop every
        // later run too, in milliseconds, without one request reaching Panoramax.
        if (fresh && ++errorStreak >= ERROR_STREAK_LIMIT) {
          throw new Error(
            `${ERROR_STREAK_LIMIT} Panoramax searches in a row failed — stopping rather than ` +
              `hammering, and rather than report the rest of the corpus as having no pictures`,
          );
        }
        continue;
      }
      if (fresh) errorStreak = 0;

      if (features.length === 0) {
        stats.noPicture++;
        continue;
      }

      const accepted: AcceptedPicture[] = [];
      for (const f of features) {
        const verdict = judgePicture(f, o);
        if (verdict.ok) accepted.push(verdict.picture);
        else stats[REJECTION_COUNTER[verdict.reason]]++;
      }
      if (accepted.length === 0) {
        stats.noneAccepted++;
        continue;
      }

      const wanted = Math.min(PER_OUTING - o.held, Math.max(0, MAX_IMAGES_PER_OUTING - o.images));
      let added = 0;
      for (const p of orderForVariety(accepted)) {
        if (added >= wanted) break;
        // `stored` counts rows WRITTEN, read back from the statement, for the reason the Maps
        // stage gives: on a re-run every search is a cache hit and every insert a no-op, and a
        // count that reported them as work would be the number that decides whether this
        // stage is worth running. Keyed on `source_url` — the picture's own page — because
        // that is what identifies the picture; the JPEG URL is the instance's to move.
        const written = db
          .prepare(
            `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                                author, source_url, distance_m, is_primary, rights, created_at)
             SELECT ?, 'mapillary', ?, NULL, NULL, ?, ?, ?, ?, ?, 0, 'free', ?
              WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND source_url = ?)`,
          )
          .run(
            o.id,
            p.url,
            p.licence,
            panoramaxAttribution(p.author),
            p.author,
            p.sourceUrl,
            Math.round(p.distanceM),
            nowIso(),
            o.id,
            p.sourceUrl,
          );
        if (Number(written.changes) === 0) {
          stats.alreadyHeld++;
          continue;
        }
        stats.stored++;
        added++;
      }
      if (added > 0) {
        stats.improved++;
        process.stdout.write(
          `  ${String(o.id).padStart(5)}  ${o.name.slice(0, 32).padEnd(32)} ` +
            `${String(added)}/${accepted.length} bild  ${accepted[0]!.author.slice(0, 24)}\n`,
        );
      }
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * The search for one point.
 *
 * `filter=field_of_view < 360` drops the 360° pictures on the server. That is not the gate —
 * `judgePicture` refuses them again — it is about what fits in `limit=100`: on a busy road a
 * hundred 360° frames within thirty metres would crowd out the one flat picture that faces
 * the place, and the search sorts by distance, not by usefulness. Measured on the meta-
 * catalogue: Villa Moser 3 results unfiltered (all 360°), 0 filtered; the Unterer
 * Schlossgarten at 100 m, 7 flat pictures returned filtered.
 */
export const searchUrl = (lat: number, lon: number): string =>
  `${SEARCH_ENDPOINT}?place_position=${lon},${lat}&place_distance=0-${MAX_DISTANCE_M}` +
  `&place_fov_tolerance=${MAX_HEADING_OFF_DEG}&limit=100` +
  `&filter=${encodeURIComponent("field_of_view < 360")}`;

/** The features of a search answer, or null when the body is not the shape we know. */
export function parseSearch(body: string): PanoramaxFeature[] | null {
  try {
    const json = JSON.parse(body) as { features?: unknown };
    if (!Array.isArray(json.features)) return null;
    // A null in the list would throw inside the gate; it is no picture, so it is dropped.
    return json.features.filter(
      (f): f is PanoramaxFeature => typeof f === "object" && f !== null,
    );
  } catch {
    return null;
  }
}

/** The gate. One picture, one outing point, one verdict; the first failing condition names it. */
export function judgePicture(f: PanoramaxFeature, place: { lat: number; lon: number }): Verdict {
  const coords = f.geometry?.coordinates;
  const url = pictureUrl(f);
  if (f.id && REFUSED_PICTURES.has(f.id)) return { ok: false, reason: "refused" };
  if (!f.id || !coords || coords.length < 2 || !url) return { ok: false, reason: "incomplete" };
  const [lon, lat] = coords as [number, number];
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: false, reason: "incomplete" };

  if (isPanorama(f)) return { ok: false, reason: "panorama" };

  const camera = { lat, lon };
  const distanceM = haversineM(camera, place);
  if (distanceM > MAX_DISTANCE_M) return { ok: false, reason: "distance" };

  const heading = f.properties?.["view:azimuth"];
  if (
    typeof heading !== "number" ||
    !Number.isFinite(heading) ||
    distanceM < MIN_BEARING_DISTANCE_M
  ) {
    return { ok: false, reason: "heading" };
  }
  if (angleBetween(heading, bearingDeg(camera, place)) > MAX_HEADING_OFF_DEG) {
    return { ok: false, reason: "heading" };
  }

  const licence = normaliseLicence(f.properties?.license);
  if (!licence) return { ok: false, reason: "licence" };

  const author = producerName(f);
  if (!author) return { ok: false, reason: "author" };

  return {
    ok: true,
    picture: {
      id: f.id,
      collection: f.collection ?? null,
      url,
      sourceUrl: VIEWER_URL + f.id,
      licence,
      author,
      distanceM,
    },
  };
}

/**
 * Is this a picture that sees too much of the horizon for a heading to mean anything?
 *
 * Read from two places, and either one refuses: the stated field of view, and the XMP
 * projection a panorama camera writes (`equirectangular`, `cylindrical`). Only panorama
 * cameras write a GPano projection at all, so its presence is enough. No stated field of
 * view is a refusal too — 8 of 1 552 probe pictures had none, and nothing else in the
 * response says which kind they are.
 */
function isPanorama(f: PanoramaxFeature): boolean {
  const fov = f.properties?.["pers:interior_orientation"]?.field_of_view;
  if (typeof fov !== "number" || !Number.isFinite(fov) || fov <= 0) return true;
  if (fov >= MAX_FOV_DEG) return true;
  return Boolean(f.properties?.exif?.["Xmp.GPano.ProjectionType"]);
}

/**
 * The JPEG to show. `sd` is the instance's 2048-px derivative: the right size for a card,
 * where `hd` is the original (10 MB from a 360° camera) and `thumb` is 500 px. `hd` only when
 * no `sd` is offered. Width and height are left NULL: the response states the sensor's, not
 * the derivative's, and a size we would have to work out is not one the API gave us.
 */
function pictureUrl(f: PanoramaxFeature): string | null {
  for (const key of ["sd", "hd"]) {
    const a = f.assets?.[key];
    if (a?.href?.startsWith("https://") && (a.type ?? "image/jpeg") === "image/jpeg") {
      return a.href;
    }
  }
  return null;
}

/** Initial great-circle bearing from `a` to `b`, degrees clockwise from north, 0–360. */
export function bearingDeg(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** The smaller angle between two headings, 0–180: 350° and 10° are 20° apart, not 340°. */
export function angleBetween(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/** The human form of an accepted licence id, or null for anything off the list. */
export function normaliseLicence(id: string | null | undefined): string | null {
  if (!id) return null;
  return LICENCES[id.trim().toLowerCase()] ?? null;
}

/**
 * Who took the picture: the LAST producer listed.
 *
 * The first producer is the account the upload went through, the last the picture's own.
 * Measured over 1 552 probe pictures: `["mapcomplete", "5R-MFT"]` (an app and its user),
 * `["motocultrice", "MartinRust"]`, `["ZX Streetview", "ZXStreetview"]` — in every multi-name
 * case the last is the photographer and `geovisio:producer` is the first, which is why that
 * property is not read.
 */
export function producerName(f: PanoramaxFeature): string | null {
  const producers = (f.providers ?? []).filter((p) => p.roles?.includes("producer"));
  const name = producers.at(-1)?.name?.trim();
  if (!name || TOOL_ACCOUNTS.has(name.toLowerCase())) return null;
  return name.slice(0, 200);
}

export const panoramaxAttribution = (author: string): string => `© ${author} · Panoramax`;

/**
 * Nearest first, but one picture per sequence before a second from any.
 *
 * A sequence is one walk or drive, and two frames a metre apart from the same walk are one
 * picture twice. So the first pass takes the nearest frame of each sequence, the second pass
 * the rest — taking two pictures stops at two different sequences whenever two exist.
 */
export function orderForVariety(pictures: AcceptedPicture[]): AcceptedPicture[] {
  const byDistance = [...pictures].sort((a, b) => a.distanceM - b.distanceM);
  const seen = new Set<string>();
  const first: AcceptedPicture[] = [];
  const rest: AcceptedPicture[] = [];
  for (const p of byDistance) {
    const key = p.collection ?? p.id;
    if (seen.has(key)) rest.push(p);
    else {
      seen.add(key);
      first.push(p);
    }
  }
  return [...first, ...rest];
}
