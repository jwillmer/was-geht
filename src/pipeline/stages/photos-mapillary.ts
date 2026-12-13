import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch, urlHash } from "../../lib/http.ts";
import { haversineM } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";
import { MAX_IMAGES_PER_OUTING, MIN_IMAGES_PER_OUTING } from "./photos.ts";

/**
 * Street-level photographs from Mapillary, for the cards the other free tiers left short —
 * kept only when the camera was standing close to the place AND pointing at it.
 *
 * WHAT A MAPILLARY HIT PROVES, AND WHAT IT DOES NOT. Mapillary is a carpet of dashcam and
 * phone pictures along every road, each stamped with where the camera stood and which way it
 * faced. "Taken near the place" proves nothing: thirty metres from a forest playground there
 * is a car park, and the car that drove past it was looking down the road, not into the
 * trees. So proximity is necessary and the HEADING is what turns it into evidence — a camera
 * within `MAX_DISTANCE_M` whose view axis points within `MAX_HEADING_OFF_DEG` of the outing.
 * Both numbers are computed here, by our code, from the API's own geometry; nothing is
 * inferred from a caption, because Mapillary images have none.
 *
 * WHAT IT STILL CANNOT SEE. A camera facing the place can be facing a hedge in front of it.
 * The gate says "the place was in front of the lens", not "the place is visible", and no
 * field in the response tells those apart. That is the residual risk of this tier, and it is
 * why the gate is tight rather than generous: thirty metres and thirty degrees put the place
 * in the middle of a perspective frame at a distance where it fills it.
 *
 * WHAT THE API SAYS, verified 2026-12-11 against https://www.mapillary.com/developer/api-documentation
 * rather than remembered:
 *   - `GET https://graph.mapillary.com/images?bbox=left,bottom,right,top&fields=…&limit=…`,
 *     answered as `{ "data": [ … ] }`. "The bbox area must be smaller than 0.01 square
 *     degrees"; ours is about 1e-7. `limit` defaults to 2000, max 5000.
 *   - Fields: `thumb_1024_url`, `computed_geometry` / `geometry` (GeoJSON Point, [lon, lat]),
 *     `computed_compass_angle` / `compass_angle` (degrees), `camera_type` ("perspective",
 *     "fisheye", "equirectangular" or equivalently "spherical"), `is_pano`, `creator`
 *     `{ username, id }`, `captured_at` (ms), `sequence`, `width`/`height` of the ORIGINAL.
 *   - Auth: `Authorization: OAuth <token>`. The `?access_token=` form exists and the docs call
 *     it "STRONGLY discouraged"; here it would also be wrong for a second reason — the URL is
 *     the `fetch_cache` key and is stored in plain text, and it lands in error messages.
 *   - Rate limit: search APIs "10,000 per minute per app". We send one request a second.
 *   - Errors are NOT documented. Measured the same day with no token at all: HTTP 500,
 *     `{"error":{"message":"Invalid OAuth 2.0 Access Token","type":"MLYApiException",
 *     "code":190,…}}`; with an unparseable token: HTTP 401, `OAuthException` code 190; with a
 *     well-formed but unknown `MLY|…` token: HTTP 500, code 2, `is_transient: true`. So a bad
 *     token can look exactly like an outage, which is why the run stops on a streak of
 *     failures rather than on one specific status.
 *
 * LICENCE AND WHAT THE UI OWES. Mapillary's terms (https://www.mapillary.com/terms, §3b) put
 * other users' content under CC BY-SA (the linked text is 4.0), so `rights = 'free'` and
 * `licence = 'CC BY-SA 4.0'`. §11 (developers) adds that an image shown from our own server
 * must visibly carry the MAPILLARY LOGO and a LINK to the image's page on Mapillary — that is
 * `source_url` — and CC BY-SA itself requires the author's name, which is `attribution`. The
 * card therefore has to show the logo, the "© author · Mapillary" line and link the picture
 * to `source_url`. This stage stores what that needs; it does not build the UI.
 *
 * THE THUMB URLS EXPIRE. `thumb_1024_url` is a signed CDN URL. The API docs say nothing about
 * its lifetime; a user on the Mapillary forum got "URL signature expired" reusing one, and the
 * reply there puts the lifetime at about 30 days
 * (https://forum.mapillary.com/t/expiration-date-for-image-url/9526 — not staff, not official).
 * So the `url` written here is good for weeks, not forever: `photos:store` MUST run after
 * this stage, while the URL still answers, and it is the stored rendition that the card
 * keeps. For the same reason a search is cached for one day, not the usual thirty: a replayed
 * response is a replayed set of signatures.
 */

const API = "https://graph.mapillary.com/images";

/** Every field the gate reads, and nothing it does not. */
const FIELDS = [
  "id",
  "thumb_1024_url",
  "computed_geometry",
  "geometry",
  "computed_compass_angle",
  "compass_angle",
  "camera_type",
  "is_pano",
  "creator",
  "captured_at",
  "sequence",
  "width",
  "height",
].join(",");

/**
 * How far the camera may have stood from the outing's coordinate.
 *
 * Thirty metres is where a building or a playground still fills a frame. Beyond it, along a
 * road, the picture is of the road.
 */
export const MAX_DISTANCE_M = 30;

/**
 * Closer than this, the bearing from camera to place is noise.
 *
 * A camera standing ON the coordinate faces somewhere, but "towards the place" has no
 * direction any more: two metres of GPS error swing the bearing through any angle. The gate
 * cannot tell a picture of the place from a picture taken from it, so it declines both.
 */
export const MIN_DISTANCE_M = 3;

/** How far the view axis may point away from the place. ±30° keeps it in the middle of the frame. */
export const MAX_HEADING_OFF_DEG = 30;

/** What one outing may take from this tier. Street-level pictures support a card; they do not make one. */
export const MAX_PER_OUTING = 2;

/** Half the side of the search box. Larger than `MAX_DISTANCE_M` so the gate, not the box, decides. */
const BOX_HALF_M = 50;

/** Plenty for a 100 m square; a truncated list costs candidates, never correctness. */
const SEARCH_LIMIT = 500;

/** Thumbnail width we store. The original's width/height are scaled to it when known. */
const THUMB_WIDTH = 1024;

/** One day: the response carries signed URLs that expire, see the header. */
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Far below the documented 10 000/min, and paid only after a request that went out. */
const POLITE_GAP_MS = 1_000;

/** Five requests in a row failing is a bad token or an outage, and either way we stop asking. */
const ERROR_STREAK_LIMIT = 5;

/** Projections we can reason about. A 360° image has no single view axis to check. */
const FLAT_CAMERAS: ReadonlySet<string> = new Set(["perspective", "fisheye"]);

export type MapillaryPhotoStats = {
  considered: number;
  stored: number;
  /** Outings that gained at least one picture. */
  improved: number;
  /** No `MAPILLARY_ACCESS_TOKEN` in the environment: these outings were never asked about. */
  skippedNoToken: number;
  /** Already at the cap for this tier, or already full. */
  skippedFull: number;
  /** Mapillary answered, with no picture inside the box. A clean no. */
  noCandidate: number;
  /** Pictures inside the box, and none passed the gate. */
  noneAccepted: number;
  /** Per picture: 360°, or a projection we cannot check a heading on. */
  rejectedPano: number;
  /** Per picture: no usable position, heading or thumbnail. */
  rejectedIncomplete: number;
  /** Per picture: further than `MAX_DISTANCE_M`, or closer than `MIN_DISTANCE_M`. */
  rejectedDistance: number;
  /** Per picture: pointing away from the place. */
  rejectedHeading: number;
  /** Per picture: no named author to credit. */
  rejectedAuthor: number;
  /** Passed the gate, and a previous run already stored it for this outing. */
  alreadyHeld: number;
  failed: number;
};

/** One image entity as the search returns it. Every field is optional because the API omits, not nulls. */
export type MapillaryImage = {
  id: string;
  thumb_1024_url?: string;
  computed_geometry?: { type: string; coordinates: [number, number] };
  geometry?: { type: string; coordinates: [number, number] };
  computed_compass_angle?: number;
  compass_angle?: number;
  camera_type?: string;
  is_pano?: boolean;
  creator?: { id?: string; username?: string };
  captured_at?: number;
  sequence?: string;
  width?: number;
  height?: number;
};

/** A picture that passed the gate, with what the row needs. */
export type MapillaryCandidate = {
  id: string;
  thumbUrl: string;
  author: string;
  sequence: string | null;
  distanceM: number;
  width: number | null;
  height: number | null;
};

export type GateRefusal = "pano" | "incomplete" | "distance" | "heading" | "author";

type Target = { id: number; name: string; lat: number; lon: number; images: number };

export async function harvestMapillaryPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<MapillaryPhotoStats> {
  const stats: MapillaryPhotoStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    skippedNoToken: 0,
    skippedFull: 0,
    noCandidate: 0,
    noneAccepted: 0,
    rejectedPano: 0,
    rejectedIncomplete: 0,
    rejectedDistance: 0,
    rejectedHeading: 0,
    rejectedAuthor: 0,
    alreadyHeld: 0,
    failed: 0,
  };
  const runId = startRun(db, "photos-mapillary");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;

  try {
    // FREE images decide whether the card still needs work, as `photos` counts them, because
    // this tier is free too: an unverified web stand-in must never be the reason a credited
    // picture was not fetched. ALL images decide how much room is left, because a card shows
    // at most MAX whatever their rights — the same two counts as `photos:panoramax`.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.lat, o.lon,
                (SELECT count(*) FROM image i WHERE i.outing_id = o.id) AS images
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            AND (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') < ${MIN_IMAGES_PER_OUTING}
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    stats.considered = rows.length;

    // Read here, never logged, never put in a URL. No token is a decision to write nothing,
    // the same shape as `photos:web` without its cloud judge: said once, counted, and the run
    // still ends `ok` because nothing went wrong — there was simply nobody to ask.
    const token = process.env.MAPILLARY_ACCESS_TOKEN?.trim();
    if (!token) {
      stats.skippedNoToken = rows.length;
      if (rows.length > 0) {
        process.stdout.write(
          `  MAPILLARY_ACCESS_TOKEN is not set: ${rows.length} outings not asked, nothing written\n`,
        );
      }
      finishRun(db, runId, "ok", stats);
      return stats;
    }

    let errorStreak = 0;
    for (const o of rows) {
      const held = heldMapillaryCount(db, o.id);
      const wanted = Math.min(
        MAX_PER_OUTING - held,
        MAX_IMAGES_PER_OUTING - o.images,
      );
      if (wanted <= 0) {
        stats.skippedFull++;
        continue;
      }

      const url = searchUrl(o.lat, o.lon);
      let images: MapillaryImage[];
      try {
        const res = await cachedFetch(db, url, {
          force,
          maxAgeMs: CACHE_MAX_AGE_MS,
          headers: { authorization: `OAuth ${token}`, accept: "application/json" },
        });
        if (!res.cached) await sleep(POLITE_GAP_MS);
        if (res.status !== 200) throw new Error(`HTTP ${res.status} from Mapillary`);
        images = parseSearch(res.body);
        errorStreak = 0;
      } catch (err) {
        // `cachedFetch` stores every non-429, non-5xx answer — a 401, or a 200 whose body is
        // not the documented shape — and would replay it for a day as if it were Mapillary's
        // word on this place. It is not: it is a failure, and the next run must ask again.
        forget(db, url);
        stats.failed++;
        // The message carries the URL at most, never the token: it travels in a header.
        process.stderr.write(`  ${String(o.id).padStart(5)}  ${(err as Error).message}\n`);
        if (++errorStreak >= ERROR_STREAK_LIMIT) {
          const msg =
            `${ERROR_STREAK_LIMIT} Mapillary requests in a row failed — a refused token ` +
            `or an outage, and either way the run stops rather than keep asking`;
          process.stderr.write(`  ${msg}\n`);
          finishRun(db, runId, "failed", stats, msg);
          return stats;
        }
        continue;
      }

      if (images.length === 0) {
        stats.noCandidate++;
        continue;
      }

      const accepted: MapillaryCandidate[] = [];
      for (const img of images) {
        const verdict = gateImage(img, o);
        if (verdict.ok) accepted.push(verdict.candidate);
        else stats[REFUSAL_STAT[verdict.reason]]++;
      }
      if (accepted.length === 0) {
        stats.noneAccepted++;
        continue;
      }

      let added = 0;
      for (const c of pickCandidates(accepted, accepted.length)) {
        if (added >= wanted) break;
        const sourceUrl = mapillaryPageUrl(c.id);
        // Deduped on the image page, not the thumbnail: the thumb URL is re-signed on every
        // answer, so two runs hand back two different strings for one photograph.
        const written = db
          .prepare(
            `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                                author, source_url, distance_m, is_primary, rights, created_at)
             SELECT ?, 'mapillary', ?, ?, ?, 'CC BY-SA 4.0', ?, ?, ?, ?, 0, 'free', ?
              WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND source_url = ?)`,
          )
          .run(
            o.id,
            c.thumbUrl,
            c.width,
            c.height,
            mapillaryAttribution(c.author),
            c.author,
            sourceUrl,
            Math.round(c.distanceM),
            nowIso(),
            o.id,
            sourceUrl,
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
            `${String(added)}/${accepted.length} of ${images.length} in the box\n`,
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

const REFUSAL_STAT = {
  pano: "rejectedPano",
  incomplete: "rejectedIncomplete",
  distance: "rejectedDistance",
  heading: "rejectedHeading",
  author: "rejectedAuthor",
} as const satisfies Record<GateRefusal, keyof MapillaryPhotoStats>;

/**
 * The search box around a point, as the API wants it: left, bottom, right, top.
 *
 * Rounded to six decimals so the cache key is stable across float noise in our own
 * coordinate. No token in it — see the header.
 */
export function searchUrl(lat: number, lon: number): string {
  const dLat = BOX_HALF_M / 111_320;
  const dLon = BOX_HALF_M / (111_320 * Math.cos((lat * Math.PI) / 180));
  const f = (n: number): string => n.toFixed(6);
  const bbox = [f(lon - dLon), f(lat - dLat), f(lon + dLon), f(lat + dLat)].join(",");
  return `${API}?bbox=${bbox}&fields=${FIELDS}&limit=${SEARCH_LIMIT}`;
}

export const mapillaryPageUrl = (id: string): string =>
  `https://www.mapillary.com/app/?pKey=${encodeURIComponent(id)}`;

export const mapillaryAttribution = (author: string): string => `© ${author} · Mapillary`;

/**
 * The `data` array, or a thrown error. A body that is not the documented shape is a failure,
 * never "no pictures here": counting a changed API as an empty box is the confident zero.
 */
export function parseSearch(body: string): MapillaryImage[] {
  const parsed = JSON.parse(body) as { data?: unknown };
  if (!parsed || !Array.isArray(parsed.data)) {
    throw new Error("Mapillary answered without a data array");
  }
  return parsed.data as MapillaryImage[];
}

/** Initial great-circle bearing from `a` to `b`, degrees clockwise from north, 0–360. */
export function bearingDeg(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const rad = Math.PI / 180;
  const φ1 = a.lat * rad;
  const φ2 = b.lat * rad;
  const Δλ = (b.lon - a.lon) * rad;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) / rad) % 360 + 360) % 360;
}

/** Smallest angle between two compass headings, 0–180, so 350° and 10° are 20° apart. */
export function headingDiff(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

const point = (g: MapillaryImage["geometry"]): { lat: number; lon: number } | null => {
  const c = g?.coordinates;
  if (!Array.isArray(c) || c.length < 2) return null;
  const [lon, lat] = c;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return { lat: lat!, lon: lon! };
};

/**
 * The accuracy gate, on one picture. Every check is ours, computed from the API's numbers.
 *
 * POSITION falls back from `computed_geometry` to the raw `geometry`: both are a GPS fix, the
 * computed one refined by Mapillary's reconstruction, and a raw fix is within the slack the
 * 30 m gate already allows.
 *
 * HEADING DOES NOT FALL BACK. `computed_compass_angle` comes out of the same reconstruction
 * that aligns a picture with its neighbours; the raw `compass_angle` is a phone's magnetometer,
 * routinely tens of degrees off near cars and buildings — the same size as the whole ±30°
 * window. A rule that cannot tell a picture of the place from one of the house next door
 * declines both, so an unprocessed heading is a refusal, not a guess.
 */
export function gateImage(
  img: MapillaryImage,
  outing: { lat: number; lon: number },
): { ok: true; candidate: MapillaryCandidate } | { ok: false; reason: GateRefusal } {
  // A 360° image is one file of every direction at once: "facing the place" is true of all
  // of them and therefore evidence of nothing. An unknown projection is refused as well.
  if (img.is_pano === true || !img.camera_type || !FLAT_CAMERAS.has(img.camera_type)) {
    return { ok: false, reason: "pano" };
  }

  const camera = point(img.computed_geometry) ?? point(img.geometry);
  const heading = img.computed_compass_angle;
  const thumbUrl = img.thumb_1024_url;
  if (
    !img.id ||
    !camera ||
    typeof heading !== "number" ||
    !Number.isFinite(heading) ||
    typeof thumbUrl !== "string" ||
    !/^https:\/\//i.test(thumbUrl)
  ) {
    return { ok: false, reason: "incomplete" };
  }

  const distanceM = haversineM(camera, outing);
  if (distanceM > MAX_DISTANCE_M || distanceM < MIN_DISTANCE_M) {
    return { ok: false, reason: "distance" };
  }
  if (headingDiff(heading, bearingDeg(camera, outing)) > MAX_HEADING_OFF_DEG) {
    return { ok: false, reason: "heading" };
  }

  // CC BY-SA needs a name to credit. No username, no picture.
  const author = img.creator?.username?.trim();
  if (!author) return { ok: false, reason: "author" };

  // The stored size is the THUMBNAIL's, scaled from the original's aspect. Only when the
  // original is at least that wide: whether Mapillary upscales a narrower one is not
  // documented, and a guessed size is worse than none.
  const w = img.width;
  const h = img.height;
  const sized = typeof w === "number" && typeof h === "number" && w >= THUMB_WIDTH && h > 0;

  return {
    ok: true,
    candidate: {
      id: String(img.id),
      thumbUrl,
      author,
      sequence: typeof img.sequence === "string" && img.sequence ? img.sequence : null,
      distanceM,
      width: sized ? THUMB_WIDTH : null,
      height: sized ? Math.round((THUMB_WIDTH * h!) / w!) : null,
    },
  };
}

/**
 * Accepted pictures in the order to store them: nearest first, one per sequence before a
 * second from any sequence.
 *
 * A sequence is one drive past the place; its consecutive frames are the same view a metre
 * apart. Two pictures from two passes say more than two frames of one, so different sequences
 * come first — and a second frame of the same pass is still better than nothing, so it is
 * taken when no other pass exists. `limit` is the caller's cap.
 */
export function pickCandidates(
  accepted: readonly MapillaryCandidate[],
  limit: number,
): MapillaryCandidate[] {
  const byDistance = [...accepted].sort((a, b) => a.distanceM - b.distanceM);
  const first: MapillaryCandidate[] = [];
  const rest: MapillaryCandidate[] = [];
  const seen = new Set<string>();
  for (const c of byDistance) {
    // A picture with no sequence id cannot be shown to be from a different pass, so it is
    // ranked with the repeats rather than with the distinct passes.
    if (c.sequence && !seen.has(c.sequence)) {
      seen.add(c.sequence);
      first.push(c);
    } else {
      rest.push(c);
    }
  }
  return [...first, ...rest].slice(0, limit);
}

/** How many Mapillary pictures this outing already holds: the per-outing cap is for the tier, across runs. */
function heldMapillaryCount(db: Db, outingId: number): number {
  // By `source_url`, not `tier`: `photos:panoramax` writes tier 'mapillary' too, and its rows
  // must not use up this stage's cap.
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM image WHERE outing_id = ? AND source_url LIKE 'https://www.mapillary.com/app/%'",
    )
    .get(outingId) as { n: number };
  return Number(row.n);
}

/** Drop a cached answer that was a failure, so it is not replayed as Mapillary's answer. */
function forget(db: Db, url: string): void {
  db.prepare("DELETE FROM fetch_cache WHERE url_hash = ?").run(urlHash(url));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
