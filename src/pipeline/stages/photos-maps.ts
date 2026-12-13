import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { urlHash } from "../../lib/http.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";
import { withChrome, type Page } from "../sources/chrome.ts";
import { hasDistinctiveWord, identifyingWords, MAX_IMAGES_PER_OUTING, MIN_IMAGES_PER_OUTING, searchName } from "./photos.ts";

/**
 * The last rung of the ladder: the photographs on a Google Maps place panel, for the cards
 * every free source has left blank.
 *
 * HOW MANY THERE ACTUALLY ARE, measured rather than assumed, because both earlier answers
 * were wrong. A headless browser is served a reduced panel holding exactly ONE image, which
 * is where "Google has one photograph per place" came from; a real window is served the whole
 * tile set. But the depth that buys is not evenly spread: on well-known places the rule below
 * accepts six, and on the least-endorsed blank cards this stage actually exists for it
 * averages 1.4 (n=17, never more than three). The rework is still worth having — nothing else
 * fills a second slot for those places — but it does not turn this into a three-per-card
 * source, and anyone budgeting hours against it should use 1.4, not 6.
 *
 * WHY THIS RUNS LAST, AND WHY THAT ORDER IS THE POINT. The household's instruction was "we
 * prefer open source fotos but fall back to any before not having fotos". That sentence is
 * the whole design of this stage: it is a fallback, it is only allowed to touch what the free
 * tiers could not fill, and it must never be the reason a freely licensed photograph was not
 * fetched. So `photos:tags`, `photos`, `wikipedia:geo` and `photos:web` all run first and
 * this one takes what is left. The ordering is not a performance choice that could be
 * rearranged later — it IS the preference, expressed as a run order.
 *
 * Everything stored here is `rights = 'unverified'` with NULL licence, attribution and
 * author, exactly like the web stage, so `DELETE FROM image WHERE rights = 'unverified'`
 * stays a complete purge. The provenance is recorded in `source_url` — the Maps place URL —
 * rather than in a new tier value, because `tier` is a CHECK-constrained column and adding a
 * value to it means a migration; `web` already means "found on the open web, unverified" and
 * that is what this is.
 *
 * THE ACCURACY GATE IS THE WHOLE STAGE. Google Maps always returns something. Ask it about a
 * forest playground it has never heard of and it will show you a playground; ask it about a
 * ruin and it will show you the village. There are two conditions and the first is the one
 * that matters:
 *
 *   1. THE COORDINATE. A settled place URL carries the pin as `!3d<lat>!4d<lon>`, and that
 *      has to land within `MAX_OFFSET_M` of where our own sources put the outing. This is
 *      the strong gate: two independent datasets agreeing on a position is real evidence,
 *      and it is the only thing here that a plausible-looking wrong answer cannot fake.
 *
 *   2. THE NAME, weakly. Requiring an exact match would be wrong, and we know it would be
 *      wrong: outing "Waldspielplatz Grafenberg" resolves to a Maps entry whose heading is
 *      `Waldspielplatz "Kohlberger Strasse"` — the same playground under its official name.
 *      Refusing that would refuse a correct answer. So the name is asked only to corroborate:
 *      ONE distinctive word of our name has to appear in the heading. That is enough to
 *      reject "we landed on the pizzeria across the road", which is what this condition is
 *      for, and not enough to reject a place that Google files under a different name.
 *
 * A search that never settles on a place at all is a clean refusal, not an error.
 * `Wackersteinhöhle Pfullingen` returns no heading and no photograph: Google has no entry,
 * the page stays a list of search results, and there is nothing here to be had. Requiring
 * `!3d/!4d` — the pin, not `@`, which is only the map's viewport centre and would be near
 * the outing for a search that found nothing — turns that into a refusal automatically.
 *
 * WHAT THIS DOES NOT DO. It does not defeat anything. It runs a browser, asks for a public
 * page, answers the consent dialog by clicking the page's own reject button, and reads what a
 * person looking at that screen would see. If a captcha or a block ever appears the run
 * STOPS: that is a no, and the correct response to a no is to stop asking.
 */

/**
 * How far Google's pin may sit from our own coordinate.
 *
 * 400 m, the same figure `wikipedia:geo` uses to decide that an article is about the place
 * rather than about the valley, and for the same reason: within this landscape 400 m is
 * still one hilltop and 500 m is the next thing along the ridge. It has to be this loose
 * because the two coordinates measure different things — ours is the OSM node of the ruin
 * itself, Google's is where it thinks a visitor should be told to stand — and a castle
 * courtyard is comfortably 150 m across.
 */
const MAX_OFFSET_M = 400;

/** Google is not a register and owes us nothing. A real pause between places, not a token one. */
const POLITE_GAP_MS = 6_000;

/** One place is worth twenty seconds. Beyond that the page is not going to settle. */
const PLACE_TIMEOUT_MS = 20_000;

/**
 * Two tripwires, because a browser stage can fail in two shapes.
 *
 * A run of thrown errors is the browser or the network dying, and five in a row is the same
 * limit `photos-web` uses. A run of places that produce NOTHING — no pin, no heading, no
 * photograph — is the more dangerous shape, because it is also what a genuine string of
 * obscure forest playgrounds looks like, and what a silently changed selector looks like.
 * The limit for it is deliberately high: this stage runs against the six hundred cards no
 * other source could fill, so twenty-five unheard-of places in a row is entirely possible and
 * aborting on ten would abort a working run. Twenty-five is short enough to catch a total
 * breakage well before six hundred navigations have been made in vain.
 *
 * The third one exists because the first two cannot see the breakage this file is most likely
 * to suffer. If Google changes the image host or the shape of the `=w…-h…` suffix, every
 * place still gives a pin and a heading and simply never gives a photograph — so the "nothing
 * at all" streak resets on every one of them, the run finishes cleanly, and the report says
 * `0 stored` with six hundred under "right place, no photograph". That is exactly the
 * confident zero the size-suffix bug already produced once. A place Maps has an entry for
 * almost always has a picture, so twenty-five entries in a row without one is the selector,
 * not the world.
 */
const ERROR_STREAK_LIMIT = 5;
const NOTHING_STREAK_LIMIT = 25;
const PHOTOLESS_STREAK_LIMIT = 25;

/**
 * The size Google will render a place photograph at, and the one we ask for.
 *
 * The thumbnail on the page arrives as `=w408-h306-k-no`; rewriting the suffix to
 * `=w1200-h900-k-no` is answered with the same photograph at card size — verified at 324 kB
 * against a live place. The stored width and height are these numbers because they are what
 * the stored URL returns.
 */
const FULL_WIDTH = 1200;
const FULL_HEIGHT = 900;
const FULL_SIZE_SUFFIX = `=w${FULL_WIDTH}-h${FULL_HEIGHT}-k-no`;

/**
 * Where the browser profile lives, and why it is not thrown away.
 *
 * The first navigation in a fresh profile lands on `consent.google.com`. We answer it by
 * clicking the page's own reject-everything button, which sets `SOCS` in the profile — so
 * keeping one profile directory means that dialog is answered once per machine instead of
 * once per place. It is outside `data/` on purpose: `data/` is the bind mount the container
 * serves the database from, and a hundred megabytes of Chrome cache does not belong in it.
 */
const PROFILE_DIR = process.env.WASGEHT_CHROME_PROFILE ?? join(tmpdir(), "was-geht-maps-chrome");

export type MapsPhotoStats = {
  considered: number;
  stored: number;
  /** Outings that gained at least one picture. Not the same as `stored`: a place gives ~6. */
  improved: number;
  skippedNoName: number;
  skippedNoMunicipality: number;
  /** The search never settled on a place. Google has no entry — a clean no. */
  noPlace: number;
  /** Landed on a place, and it is somewhere else. The gate that matters. */
  rejectedDistance: number;
  /** Landed near enough, and the heading shares no word with ours. */
  rejectedName: number;
  /** The right place, and Maps holds no photograph of it. */
  noPhoto: number;
  /** Passed every gate, and a previous run had already stored this exact photograph. */
  alreadyHeld: number;
  failed: number;
};

type Target = {
  id: number;
  name: string;
  municipality: string | null;
  lat: number;
  lon: number;
  images: number;
};

/** What one visit to Maps produced, before any gate is applied. Cached under the search URL. */
export type PlaceReading = {
  /** The settled place URL, or null if the search never became one. */
  placeUrl: string | null;
  heading: string | null;
  /** The place's photographs, deduped and already rewritten to full size. */
  photoUrls: string[];
};

/** One `<img>` on a Maps place panel, with the two things that say what it is. */
export type MapsImage = { src: string; path: string; label: string };

export async function harvestMapsPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<MapsPhotoStats> {
  const stats: MapsPhotoStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    skippedNoName: 0,
    skippedNoMunicipality: 0,
    noPlace: 0,
    rejectedDistance: 0,
    rejectedName: 0,
    noPhoto: 0,
    alreadyHeld: 0,
    failed: 0,
  };
  const runId = startRun(db, "photos-maps");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;

  try {
    // ALL images, not free ones — the same count the web stage uses, and for the same reason.
    // This tier sits at the bottom of the ladder, so it fills empty slots and must never push
    // a card past what it can show.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.municipality, o.lat, o.lon,
                (SELECT count(*) FROM image i WHERE i.outing_id = o.id) AS images
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            AND (SELECT count(*) FROM image i WHERE i.outing_id = o.id)
                  < ${MIN_IMAGES_PER_OUTING}
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    stats.considered = rows.length;
    if (rows.length === 0) {
      finishRun(db, runId, "ok", stats);
      return stats;
    }

    await withChrome(async (page) => {
      let consentAnswered = false;
      let errorStreak = 0;
      let nothingStreak = 0;
      let photolessStreak = 0;

      for (const o of rows) {
        // Refused before the browser is asked, exactly as the web stage does: a place called
        // "Spielplatz" has no word that could corroborate anything, and the municipality is
        // half the query.
        if (!hasDistinctiveWord(identifyingWords(searchName(o.name, o.municipality)))) {
          stats.skippedNoName++;
          continue;
        }
        if (!o.municipality) {
          stats.skippedNoMunicipality++;
          continue;
        }

        // Base name: `mapsSearchUrl` already appends the municipality, and Maps has never
        // heard of our parenthesis.
        const url = mapsSearchUrl(searchName(o.name, o.municipality), o.municipality);
        let reading = force ? null : cachedReading(db, url);

        if (!reading) {
          try {
            if (!consentAnswered) {
              await answerConsent(page, url);
              consentAnswered = true;
            }
            reading = await readPlace(page, url);
            errorStreak = 0;
          } catch (err) {
            if (err instanceof RunStoppedError) throw err;
            stats.failed++;
            // The gap is paid on the way out too. A failure is the moment we are LEAST
            // entitled to ask again immediately, and without this five navigations would go
            // out back to back on the way to the tripwire.
            await sleep(POLITE_GAP_MS);
            if (++errorStreak >= ERROR_STREAK_LIMIT) {
              throw new RunStoppedError(
                `${ERROR_STREAK_LIMIT} places in a row failed — stopping rather than hammering`,
              );
            }
            continue;
          }
          storeReading(db, url, reading);
          await sleep(POLITE_GAP_MS);

          const nothing =
            !reading.placeUrl && !reading.heading && reading.photoUrls.length === 0;
          nothingStreak = nothing ? nothingStreak + 1 : 0;
          if (nothingStreak >= NOTHING_STREAK_LIMIT) {
            throw new RunStoppedError(
              `${NOTHING_STREAK_LIMIT} places in a row produced nothing at all — either the ` +
                `page has changed shape or we have stopped being answered, so the run stops`,
            );
          }

          // Only entries Maps actually has count towards this one: a place with no listing
          // has no photograph for honest reasons, and folding those in would make the streak
          // fire on a genuine run of unheard-of playgrounds.
          if (reading.placeUrl) {
            photolessStreak = reading.photoUrls.length > 0 ? 0 : photolessStreak + 1;
            if (photolessStreak >= PHOTOLESS_STREAK_LIMIT) {
              throw new RunStoppedError(
                `${PHOTOLESS_STREAK_LIMIT} Maps entries in a row had no photograph we could ` +
                  `see — that is the hero selector having stopped matching, not the world, ` +
                  `so the run stops instead of reporting a confident zero`,
              );
            }
          }
        }

        // Gate one: did we land on a place, and is it OUR place?
        const pin = reading.placeUrl ? placeCoordinate(reading.placeUrl) : null;
        if (!reading.placeUrl || !pin) {
          stats.noPlace++;
          continue;
        }
        const offset = haversineM(o, pin);
        if (offset > MAX_OFFSET_M) {
          stats.rejectedDistance++;
          continue;
        }

        // Gate two: does the heading corroborate, loosely?
        if (!headingCorroborates(reading.heading, searchName(o.name, o.municipality))) {
          stats.rejectedName++;
          continue;
        }

        if (reading.photoUrls.length === 0) {
          stats.noPhoto++;
          continue;
        }

        // Up to what the card still has room for. The place panel yields about six and a
        // card holds three, so this is nearly always the binding limit rather than supply —
        // which is the whole reason the stage was reworked off the single hero.
        const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.images);
        let added = 0;

        for (const photoUrl of reading.photoUrls) {
          if (added >= wanted) break;

          // `stored` counts ROWS WRITTEN, read back from the statement rather than assumed.
          // The insert is guarded by `WHERE NOT EXISTS`, so on a re-run — the normal case
          // here, since every reading is cached for thirty days and replayed at full speed —
          // every one of these is a no-op. Incrementing regardless would report a full count
          // for a run that wrote nothing, and that number is the one used to decide whether
          // the stage is worth its hours. A count that cannot tell work from no work is
          // worse than no count.
          const written = db
            .prepare(
              `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                                  author, source_url, distance_m, is_primary, rights, created_at)
               SELECT ?, 'web', ?, ?, ?, NULL, NULL, NULL, ?, ?, 0, 'unverified', ?
                WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
            )
            .run(
              o.id,
              photoUrl,
              FULL_WIDTH,
              FULL_HEIGHT,
              reading.placeUrl,
              Math.round(offset),
              nowIso(),
              o.id,
              photoUrl,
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
              `${String(Math.round(offset)).padStart(4)} m  ` +
              `${String(added)}/${reading.photoUrls.length} foto  ` +
              `${(reading.heading ?? "").slice(0, 28)}\n`,
          );
        }
      }
      // HEADFUL, and it is not a preference. A headless Chrome is served a degraded place
      // panel: measured over three places, a real window returns 14 googleusercontent images
      // and HeadlessChrome returns exactly 1 — which is where the earlier "Google has one
      // photograph per place" conclusion came from.
      //
      // Off-screen, because the alternative is a Chrome window on the family's desktop for
      // the length of a wide run, and the same three places return the same photographs
      // either way. So headfulness costs nothing visible; it is only slower.
      //
      // Do not read the 14 as the expected yield. That is a Nebelhöhle-class number. Over 17
      // real low-endorsement blank-card places — the cohort this stage exists for — the panel
      // yields a mean of 1.41 accepted photographs and never more than 3. Budget the wide run
      // at about 1.4 per place.
    }, {
      profileDir: PROFILE_DIR,
      headless: false,
      args: ["--window-position=-32000,-32000"],
    });

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * A deliberate stop, as opposed to a crash.
 *
 * Everything that ends this run early — a refusal from Google, a streak that says we have
 * stopped being answered — is a decision the stage made and should reach the operator as one
 * sentence, not as a stack trace. The CLI catches this class and prints the message.
 */
export class RunStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunStoppedError";
  }
}

/** Thrown when Google says no. It is a no; the caller stops rather than working around it. */
export class BlockedError extends RunStoppedError {
  constructor(where: string) {
    super(
      `Google answered with ${where}. That is a refusal, not an obstacle: the run stops here ` +
        `rather than trying to get round it.`,
    );
    this.name = "BlockedError";
  }
}

/** The query is the place and the town, which is what a person would type. */
export const mapsSearchUrl = (name: string, municipality: string): string =>
  `https://www.google.com/maps/search/${encodeURIComponent(`${name} ${municipality}`)}?hl=de`;

/**
 * The pin coordinate a settled Maps place URL carries.
 *
 * `!3d<lat>!4d<lon>` is the PLACE. `@<lat>,<lon>,<zoom>z` earlier in the same URL is only the
 * map's viewport centre, and on a search that found nothing it is centred on the query — a
 * few hundred metres from the outing, which would sail through the distance gate while
 * proving nothing whatsoever. So only the pin is read, and a URL without one is treated as
 * "we never landed on a place".
 */
export function placeCoordinate(url: string): { lat: number; lon: number } | null {
  const m = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(url);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

/**
 * Is this `<img>` one of the place's own photographs?
 *
 * Three signals, all required, and each one earns its place.
 *
 * `/gps…` IS THE PLACE'S MEDIA. Reviewer avatars are served from `/a/` and `/a-/`, and they
 * are the images most likely to be mistaken for content: they sit in the same panel, they are
 * `googleusercontent`, and their alt text reads "Foto von Tanja Wack". Splitting on the path
 * separates them exactly, which no size rule does.
 *
 * `-k-no` IS A PHOTOGRAPH RENDERING rather than a cropped avatar, and it is also the suffix
 * shape `fullSize` knows how to rewrite — so requiring it here means nothing reaches the
 * rewrite that the rewrite would have to refuse.
 *
 * A NON-EMPTY `aria-label` ON THE ENCLOSING BUTTON is the ownership evidence, and it is the
 * subtle one. The place panel is a set of CATEGORY TILES — "Foto von: Nebelhöhle", "Alle",
 * "Neueste·Heute", "Videos", "Vom Inhaber", "Street View & 360°-Fotos" — and each tile's
 * image is itself a real photograph OF this place. Google labels those tiles for screen
 * readers. It does NOT label the five `=w195-h143-p-k-no` images further down, which have no
 * enclosing anchor either, and which may be user review photographs or may be thumbnails of
 * NEARBY places; nothing on the page distinguishes the two. Under ADR 0002 a rule that cannot
 * tell two cases apart declines both, so those five are left. Six labelled photographs of the
 * right place beats eleven that might include somebody else's.
 *
 * THE SIZE SUFFIX IS PARSED, NOT PATTERN-EXCLUDED, wherever it is read — the one thing in
 * this file that was got wrong twice. The obvious avatar filter, dropping
 * `=w\d{1,3}-h\d{1,3}-`, also drops `=w408-h306-k-no`, which is the photograph; the stage
 * then reported a confident zero on every place while looking exactly like a working gate.
 * `docs/pipeline.md` ends on that pattern.
 */
export function isPlacePhoto(img: MapsImage): boolean {
  if (!/^https:\/\//i.test(img.src)) return false;
  if (!img.path.startsWith("/gps")) return false;
  if (!/-k-no/.test(img.src)) return false;
  return img.label.trim().length > 0;
}

/**
 * The identity of a Maps photograph: the URL with its rendering suffix removed.
 *
 * Two tiles routinely show the same picture at two sizes — `=w408-h306-k-no` and
 * `=w397-h298-k-no` of one file — and comparing whole URLs calls those two photographs.
 * Deduping BEFORE the rewrite matters as well as after: rewriting first would make both
 * strings identical and hide how many distinct pictures were actually found, which is the
 * number that says whether this stage is worth its hours.
 */
export const photoIdentity = (src: string): string => src.split("=")[0]!;

/**
 * The place's photographs: accepted, deduped, rewritten to card size, capped at `limit`.
 *
 * Order is preserved from the page, and that is deliberate — the first tile is
 * "Foto von: <place>", Google's own pick, and it should be the first thing on the card.
 */
export function pickPlacePhotos(images: MapsImage[], limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const img of images) {
    if (out.length >= limit) break;
    if (!isPlacePhoto(img)) continue;
    const id = photoIdentity(img.src);
    if (seen.has(id)) continue;
    const full = fullSize(img.src);
    if (!full) continue;
    seen.add(id);
    out.push(full);
  }
  return out;
}

/**
 * The same file at card size, or nothing.
 *
 * Google renders whatever the suffix asks for, so rewriting `=w408-h306-k-no` to
 * `=w1200-h900-k-no` is answered with the same photograph at the size a card wants. A src
 * whose suffix does not have that shape — a query string, a second `=` after it — is
 * REFUSED rather than stored unrewritten, because the row would then hold a 408-pixel
 * thumbnail beside `width = 1200`, and every consumer sizing from those columns would be
 * quietly told a picture is three times the resolution it is.
 */
export function fullSize(src: string): string | null {
  const rewritten = src.replace(/=w\d+-h\d+[^=]*$/, FULL_SIZE_SUFFIX);
  return rewritten.endsWith(FULL_SIZE_SUFFIX) ? rewritten : null;
}

/**
 * Does the heading Google gives this place corroborate that it is ours?
 *
 * ONE distinctive word, not every word — and the difference is a real place, not a
 * hypothetical. Outing "Waldspielplatz Grafenberg" is `Waldspielplatz "Kohlberger Strasse"`
 * on Maps: the same playground, under the name the municipality actually gave it. Every gate
 * elsewhere in this pipeline demands every word of the name, and every one of those gates is
 * reading text somebody wrote ABOUT the place — a filename, a page title — where a missing
 * word means the text is about something else. A Maps heading is not that. It is the place's
 * own official name, and official names and OSM names disagree constantly.
 *
 * So the load is carried by the coordinate and this asks only for corroboration: one word of
 * our name, and a word that could identify a place rather than a category. "Spielplatz" alone
 * is not enough — every playground shares it — which is why the overlap is put through
 * `hasDistinctiveWord` rather than merely counted. What that leaves possible is the second
 * Waldspielplatz in the right village. What it rules out is the pizzeria across the road,
 * which is what a name check is for here.
 *
 * A place with no heading at all is refused: we did not see what Google thinks this is.
 *
 * The cost was measured over the first forty outings rather than assumed, and it is two false
 * negatives, both German compounds splitting differently on the two sides: "Dachensteinturm"
 * against `Dachenstein Aussichtsturm` and "Grillstelle Hannikelhäusle" against
 * `Hannikelhaus und Grillplatz`. Both are the right place and both keep no photograph. Matching
 * in the other direction too — a word of the HEADING appearing inside our name — would recover
 * the first, and it would also let "Heidengraben" be corroborated by a heading reading
 * `Graben`, which is the precise false accept `photos-web` was bitten by. Under ADR 0002 the
 * missing picture is the cheap direction to be wrong in, so the rule stays one-way.
 */
export function headingCorroborates(heading: string | null, outingName: string): boolean {
  if (!heading || !heading.trim()) return false;
  const text = normalizeName(heading);
  const shared = identifyingWords(outingName).filter((w) => text.includes(w));
  return hasDistinctiveWord(shared);
}

/**
 * Answer the consent dialog once, by clicking the button the page puts there.
 *
 * The reject-everything path, not accept: we want the page, not a relationship. The click
 * sets `SOCS` in the profile directory, which is why `PROFILE_DIR` is persistent — otherwise
 * this would happen on every navigation instead of once per machine. Nothing here forges the
 * cookie; if the button is not found we simply carry on, and the next step will fail to find
 * a place, which is the honest outcome.
 */
async function answerConsent(page: Page, url: string): Promise<void> {
  await page.goto(url, PLACE_TIMEOUT_MS);
  const host = await page.evaluate<string>("location.hostname");
  if (!host || !/consent\./i.test(host)) return;

  await page.evaluate<boolean>(
    `(() => {
       const el = [...document.querySelectorAll('button, input[type=submit]')]
         .find(e => /ablehnen|reject/i.test(e.innerText || e.value || ''));
       if (!el) return false;
       el.click();
       return true;
     })()`,
  );
  // The click navigates. Wait for the hostname to stop being the consent host rather than
  // for a fixed time, then let the caller navigate again from a consented profile.
  await page.waitFor<boolean>("!/consent\\./i.test(location.hostname)", PLACE_TIMEOUT_MS);
}

/**
 * One visit: navigate, wait for the page to settle, read the three things we need.
 *
 * THERE IS DELIBERATELY NO SECOND NAVIGATION GUARD HERE. `page.goto` already waits for the
 * document to be REPLACED rather than merely to be complete, and throws if it is not — which
 * matters more in this stage than anywhere else: if a read ran against the page we were
 * leaving, the previous place's URL still carries its `!3d/!4d` pin, so the poll for one
 * succeeds instantly and the heading and photograph belong to somewhere else. The selection
 * is ordered by drive time, so consecutive outings are geographic neighbours and that stale
 * pin would frequently sit inside the 400 m gate: a wrong photograph, stored with a plausible
 * distance beside it, having passed every check.
 *
 * This file used to stamp its own token on the window as a backstop. It was removed rather
 * than kept, because it wrote the stamp without checking that the write had landed — so on a
 * page that refused the evaluate, the absence of the stamp read as "the document was
 * replaced" and the guard cheerfully waved through the very case it existed to catch. Two
 * guards that both assume their stamp succeeded are not twice as safe as one that checks;
 * they are one correct guard plus a way to bypass it.
 */
async function readPlace(page: Page, url: string): Promise<PlaceReading> {
  await page.goto(url, PLACE_TIMEOUT_MS);

  const host = (await page.evaluate<string>("location.hostname")) ?? "";
  const path = (await page.evaluate<string>("location.pathname")) ?? "";
  if (/\/sorry\//i.test(path)) throw new BlockedError("a captcha page (/sorry/)");
  if (/consent\./i.test(host)) throw new BlockedError("the consent wall again");

  // Polled, not read once. The URL only grows its `!3d/!4d` pin after Maps has decided the
  // search resolves to a single place — reading it immediately after load returned undefined
  // on the three places that had in fact worked, which is the same silent-zero shape as the
  // size-suffix bug above.
  const placeUrl = await page.waitFor<string>(
    "/!3d-?\\d+\\.\\d+!4d-?\\d+\\.\\d+/.test(location.href) ? location.href : ''",
    PLACE_TIMEOUT_MS,
  );
  if (!placeUrl) return { placeUrl: null, heading: null, photoUrls: [] };

  const heading = await page.waitFor<string>(
    "(document.querySelector('h1')?.textContent || '').trim()",
    PLACE_TIMEOUT_MS,
  );

  // The acceptance rule is applied IN THE PAGE as well as in `isPlacePhoto` below, and it has
  // to be: `waitFor` stops at the first non-empty answer, and the reviewer avatars render
  // before the photo tiles do. A poll that accepted any googleusercontent image would return
  // a list of 45-pixel faces and never see the photographs at all.
  //
  // THE TILES ARE NEVER CLICKED. Clicking one navigates into the photo viewer, which
  // collapses the panel back to a single image — which is precisely what produced the earlier
  // and wrong conclusion that Google holds one photograph per place. Reading the panel where
  // it stands gives six.
  const images = await page.waitFor<MapsImage[]>(
    `[...document.querySelectorAll('img')].map(i => {
       const s = i.src || '';
       if (s.indexOf('googleusercontent') === -1) return null;
       let p = '';
       try { p = new URL(s).pathname; } catch (e) { return null; }
       const holder = i.closest('button, a');
       const label = (holder && holder.getAttribute('aria-label')) || '';
       return { src: s, path: p, label: label.trim() };
     }).filter(x => x && x.path.indexOf('/gps') === 0 && x.src.indexOf('-k-no') !== -1 && x.label)`,
    PLACE_TIMEOUT_MS,
  );

  return {
    placeUrl,
    heading: heading && heading.trim() ? heading.trim() : null,
    photoUrls: pickPlacePhotos(images ?? [], MAX_IMAGES_PER_OUTING),
  };
}

/**
 * The reading cache, in `fetch_cache` alongside every other remote read.
 *
 * This stage does not fetch, it browses, so `cachedFetch` cannot do it — but the property
 * that makes every other stage resumable is worth having here more than anywhere else: a full
 * pass is six hundred navigations at six seconds apart, which is an hour of somebody's
 * afternoon, and a re-run must not pay it twice. What is stored under the search URL is what
 * we read from that URL, which is what the table is for. `--force` bypasses it exactly as it
 * does elsewhere.
 */
const READING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function cachedReading(db: Db, url: string): PlaceReading | null {
  const row = db
    .prepare("SELECT body, fetched_at FROM fetch_cache WHERE url_hash = ?")
    .get(urlHash(url)) as { body: string; fetched_at: string } | undefined;
  if (!row || Date.now() - Date.parse(row.fetched_at) >= READING_MAX_AGE_MS) return null;
  let reading: PlaceReading;
  try {
    reading = JSON.parse(row.body) as PlaceReading;
  } catch {
    return null;
  }
  // A reading from before this stage read the whole place panel holds `photoUrl`, one hero,
  // and nothing else — because it was taken through a headless browser that Google serves a
  // reduced page to. Those are not merely thinner than what we now collect, they are the
  // measurement error this stage was reworked to fix, so they are treated as a MISS and the
  // place is read again rather than replayed. Recognising the old shape by the absence of
  // the new field costs one check and saves someone wondering why a re-run changed nothing.
  if (!Array.isArray(reading.photoUrls)) return null;
  return reading;
}

function storeReading(db: Db, url: string, reading: PlaceReading): void {
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body)
     VALUES (?, ?, ?, 200, ?)
     ON CONFLICT(url_hash) DO UPDATE SET
       fetched_at = excluded.fetched_at,
       status     = excluded.status,
       body       = excluded.body`,
  ).run(urlHash(url), url, nowIso(), JSON.stringify(reading));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
