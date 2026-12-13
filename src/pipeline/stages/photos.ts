import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Photographs from Wikimedia Commons, found by coordinate and kept only when they can be
 * attributed.
 *
 * Rung one of the image ladder already exists: Wikidata's P18, promoted during clustering.
 * It reaches about a third of the deck, because it needs the place to have a Wikidata item,
 * and the unpromoted forest playground never does. Commons itself is far richer — most of
 * its files carry coordinates — and its geosearch will happily list everything photographed
 * within a few hundred metres of a point.
 *
 * That last sentence is also the danger, and it is why most of this file is refusals.
 *
 * WHAT A GEOSEARCH HIT ACTUALLY PROVES. It proves a photograph was taken (or depicts
 * something) near these coordinates. It does NOT prove the photograph is OF the place. Two
 * hundred metres from a castle ruin there is a car park, a road sign, a war memorial and
 * somebody's cat, all correctly geotagged. Storing one of those as the picture of the castle
 * is not a small cosmetic error: on a swipe card the photograph IS the claim, and a wrong
 * one misinforms the family exactly as effectively as a fabricated opening time. ADR 0002
 * forbids inventing a fact; inventing a depiction is the same act with a bigger surface.
 *
 * So proximity is treated as necessary and nowhere near sufficient. A file is accepted only
 * when its own title names the place — the uploader's words, not our inference. Commons
 * filenames are unusually good evidence for this because the convention is descriptive
 * ("Burg Hohenneuffen Innenhof.jpg"), and a file that does not mention the place is
 * discarded even when it is fifty metres away and beautiful.
 *
 * ATTRIBUTION IS A HARD GATE, NOT A FIELD. Nothing is stored without both a licence and a
 * named author read from that specific file's own metadata. "Free-ish, it's Commons"
 * is not good enough: Commons hosts fair-use and restricted files too, and an unattributed
 * photograph is worse than no photograph — it is a licence breach wearing a nice picture.
 * Where the metadata is incomplete the correct outcome is no image, which is why the
 * rejection counters below are reported as prominently as the successes.
 */

const API = "https://commons.wikimedia.org/w/api.php";

/**
 * Commons is not Overpass, but it is still somebody's free service.
 *
 * The gap is taken AFTER a request and only when one was actually made — the shape
 * `photos:tags` already used. A cache hit sends nothing, so pausing in front of one is not
 * politeness towards anybody; it was costing a second per cached answer on every re-run of a
 * stage whose whole design is that a re-run is free.
 */
const POLITE_GAP_MS = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * How far away a photograph may have been taken.
 *
 * Deliberately tighter than the 500 m the API defaults to. Beyond a couple of hundred metres
 * a "nearby" photograph in this landscape is usually of the next thing along the ridge.
 */
const SEARCH_RADIUS_M = 300;

/**
 * How many files one geosearch may list.
 *
 * Named because the shortlist it produces is now looked up in ONE request rather than one
 * per file, and that only stays true while it is under Commons' fifty-per-request limit.
 */
const GEOSEARCH_LIMIT = 20;

/**
 * Width we ask Commons to render. Enough for a full-bleed card, small enough to load fast.
 *
 * Exported so every stage that asks Commons for a file asks for the SAME rendering: two
 * stages filling one gallery at two widths would put visibly different pictures side by side.
 */
export const THUMB_WIDTH = 960;

/**
 * Licences we will publish under, by Commons' own short name.
 *
 * Everything here permits reuse with attribution. Anything not on this list — fair use, "no
 * known copyright holder", the various non-commercial and no-derivatives variants — is
 * rejected rather than guessed at. The list is matched case-insensitively against a prefix,
 * so "CC BY-SA 4.0" and "CC BY-SA 3.0 de" both pass as "cc by-sa".
 */
const ACCEPTABLE_LICENCE_PREFIXES = [
  "cc0",
  "cc by",
  "cc by-sa",
  "public domain",
  "pd",
];

/** Non-commercial and no-derivatives are free to look at and not free to republish. */
const REJECTED_LICENCE_MARKERS = ["nc", "nd", "fair use", "non-free"];

export type PhotoStats = {
  considered: number;
  /** Photographs stored. More than one outing's worth, now that a card is a gallery. */
  stored: number;
  /** Outings that gained at least one. */
  improved: number;
  noCandidate: number;
  rejectedName: number;
  rejectedLicence: number;
  rejectedAttribution: number;
  /** Passed every gate, and was another view of a picture we had already taken. */
  rejectedDuplicate: number;
  failed: number;
};

/**
 * How many photographs a card is worth — a floor and a ceiling, which are not the same
 * number and were wrongly the same constant.
 *
 * One was the old answer and it was never argued for — it was an instruction. The family's
 * correction is that a photograph is the single strongest thing on a card: it is how they
 * decide whether a place is worth the drive with a one-year-old, and one picture answers
 * that question once. Three answer it from three angles.
 *
 * Three was then written down as "a ceiling and never a target", and the family has since
 * corrected that too: three is the MINIMUM they will settle for, not the optimum. So the two
 * ideas are now separate. `MIN` decides which cards still need work, and is what keeps the
 * expensive network stages from re-visiting the whole corpus. `MAX` is what a stage may fill
 * to once it is already there and the source is offering more for free — the Google Maps
 * panel hands over six, a Commons category often more, and throwing five of them away to
 * honour a number nobody argued for is waste, not restraint.
 *
 * What has NOT changed, and must not: neither number is a reason to relax a gate. Reaching a
 * count by loosening what counts as evidence would trade the one property that makes these
 * pictures worth showing — that each is demonstrably of this place — for a fuller gallery,
 * and a family that drives forty minutes to a photograph of somewhere else has been
 * misinformed by us. One correct picture still beats three that include a wrong one, and a
 * card that stops at one because that is all the evidence supports is correct, not unfinished.
 */
export const MIN_IMAGES_PER_OUTING = 3;
export const MAX_IMAGES_PER_OUTING = 8;

/**
 * Two Commons files that are the same photograph twice, near enough.
 *
 * Three crops of one view teach the family nothing, so the third slot should go to a
 * different picture or to nobody. The discriminator is the pair (uploader, title stem) —
 * the title with its extension, its parenthesised qualifier and any run of digits removed.
 * "Burgruine Hohenurach 01" and "Burgruine Hohenurach 02" by one uploader are one walk round
 * one castle; the same stem from two different uploaders is two people who stood in
 * different places on different days, which is exactly the variety we want.
 *
 * It errs towards taking fewer. A numbered series by one photographer genuinely does often
 * contain distinct views, and this rule takes only the nearest of them — but nothing in a
 * filename distinguishes "north wall" from "north wall again", and the instruction where we
 * cannot tell is to take fewer rather than guess.
 */
export function fileVarietyKey(fileTitle: string, author: string | null): string {
  const stem = normalizeName(
    fileTitle
      .replace(/^file:/i, "")
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/\s*\([^)]*\)\s*/g, " ")
      .replace(/\d+/g, " "),
  );
  return `${stem}|${(author ?? "").toLowerCase()}`;
}

type Candidate = { pageid: number; title: string; lat: number; lon: number; dist: number };

export type FileMeta = {
  url: string;
  descriptionUrl: string;
  width: number;
  height: number;
  licence: string | null;
  author: string | null;
  restricted: boolean;
};

/**
 * The outcome of asking Commons about one file, with the refusal named.
 *
 * The callers of this report their rejections as prominently as their successes — a high
 * refusal rate is the gate working — so "no" has to arrive carrying its reason rather than
 * as a bare null.
 */
export type CommonsLookup =
  | { ok: true; meta: FileMeta }
  | { ok: false; reason: "missing" | "licence" | "author" };

/**
 * The licence-and-attribution gate, in one place and one place only.
 *
 * This is the gate from `harvestPhotos`, lifted out so the Wikipedia and tag stages pass
 * through exactly the same one. There is no softer version of it: a photograph Commons will
 * not give both a usable licence and a named author for is not stored, no matter which stage
 * found it. Applying a looser rule in a newer stage is how the last mess got made, and it
 * would be invisible — the picture looks the same either way.
 *
 * `missing` is a real and correct outcome, not a parse failure. German Wikipedia hosts some
 * files locally rather than on Commons, and those are the ones under a claim we cannot
 * verify; declining them is the point. It is also what a wrongly namespaced title looks
 * like, which is worth remembering — see the `Datei:` note in the Wikipedia stage.
 */
export function gateFileMeta(meta: FileMeta | null): CommonsLookup {
  if (meta === null) return { ok: false, reason: "missing" };
  if (!meta.licence || !licenceIsUsable(meta.licence) || meta.restricted) {
    return { ok: false, reason: "licence" };
  }
  if (!meta.author) return { ok: false, reason: "author" };
  return { ok: true, meta };
}

/**
 * Resolve many Commons file titles into the ones we may actually publish, fifty per request.
 *
 * Commons answers `titles=A|B|C` for up to fifty titles in one round trip and it answered
 * them one at a time here for months: 958 of the 977 title lookups in the fetch cache carry
 * a single title. Batching changes only how many round trips a decision costs — every title
 * still goes through `gateFileMeta`, unchanged and unsoftened.
 *
 * THE MAP IS KEYED BY WHAT THE CALLER ASKED FOR, and the keys matter more than they look.
 * Commons answers keyed by PAGE, not in the order it was asked, and it silently rewrites
 * titles it considers equivalent — so a stage that walked the response and the request list
 * in parallel would sooner or later credit one photograph with another file's licence and
 * put it on the wrong card. `fileMetaByTitles` resolves each asked title through the
 * `normalized` mapping and looks the page up by name; nothing here depends on order.
 *
 * A TITLE MISSING FROM THE MAP IS NOT A REFUSAL. It means the request that should have
 * carried it never came back — a timeout, an HTTP error, a response that answered for fewer
 * pages than it was asked about. That is different from "Commons says no", and it stays
 * different: absent keys are left absent so the caller counts them as a failure rather than
 * as a photograph Commons declined. One dead request must not turn its other forty-nine
 * titles into refusals, and it must not turn them into acceptances either.
 */
export async function commonsFilesFromTitles(
  db: Db,
  titles: string[],
  force: boolean,
): Promise<Map<string, CommonsLookup>> {
  // Commons treats two spellings of one title as the same page, so asking for both would
  // spend a slot in the batch on an answer we already have.
  const asked: string[] = [];
  const seen = new Set<string>();
  for (const t of titles) {
    const key = titleKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    asked.push(t);
  }

  const answers = new Map<string, FileMeta | null>();
  for (let i = 0; i < asked.length; i += BATCH) {
    const chunk = asked.slice(i, i + BATCH);
    try {
      for (const [key, meta] of await fileMetaByTitles(db, chunk, force)) answers.set(key, meta);
    } catch {
      // This chunk went unanswered. Its titles are left out of the map below rather than
      // recorded as refusals; the other chunks stand.
    }
  }

  const out = new Map<string, CommonsLookup>();
  for (const t of titles) {
    const meta = answers.get(titleKey(t));
    if (meta === undefined) continue;
    out.set(t, gateFileMeta(meta));
  }
  return out;
}

/**
 * The variety keys of the photographs an outing already holds.
 *
 * Read from the stored rows rather than kept in memory, because the second run is the one
 * that matters: a stage topping a card up from one picture to three has to know what the
 * previous run put there, or it will add the next file in the same numbered series it
 * already took. The title is recovered from the stored URL by `commonsTitle`, which is the
 * same parser the licence backfill uses on the same column.
 */
export function varietyKeysAlreadyHeld(db: Db, outingId: number): Set<string> {
  const rows = db
    .prepare("SELECT url, author FROM image WHERE outing_id = ? AND rights = 'free'")
    .all(outingId) as Array<{ url: string | null; author: string | null }>;
  const keys = new Set<string>();
  for (const r of rows) {
    const title = r.url ? commonsTitle(r.url) : null;
    if (title) keys.add(fileVarietyKey(title, r.author));
  }
  return keys;
}

/**
 * Does this outing already hold this Commons file, under any spelling of its URL?
 *
 * The identity of a photograph is the FILE, never the URL string, and the difference is not
 * academic: `photos:licences` REWRITES `url` when it credits a row, turning Wikidata's
 * `.../Special:FilePath/Foo.jpg` into a rendered `upload.wikimedia.org/.../800px-Foo.jpg`.
 * A guard that compares URLs therefore stops matching the moment the backfill runs, and the
 * next clustering pass inserts the same photograph a second time. That is exactly what
 * happened: 291 outings ended up holding one picture twice, 281 of them published — a
 * gallery that cycles between two copies of one file, which is the precise failure the
 * "two or three pictures per entry" request existed to prevent, and it looks like success
 * in every count we have.
 *
 * Normalisation is `titleKey`, which is what Commons itself treats as one title (spaces and
 * underscores are the same character, case is not significant). Deliberately NOT
 * `fileVarietyKey`: that one strips digits and folds in the uploader, so it answers "is this
 * the same VIEW" rather than "is this the same file". It would call `Hohengundelfingen 2` and
 * `Hohengundelfingen 3` one picture and delete a real photograph — and, because the duplicate
 * pairs here are one credited row plus one uncredited one with a NULL author, it would not
 * even match the pairs it was meant to catch. Measured: 291 groups by title, 0 by variety key.
 *
 * Rows whose URL names no Commons file — everything on the web tier — simply cannot collide
 * with a Commons title and are ignored rather than specially excluded.
 */
export function holdsCommonsFile(db: Db, outingId: number, title: string): boolean {
  const rows = db
    .prepare("SELECT url FROM image WHERE outing_id = ?")
    .all(outingId) as Array<{ url: string | null }>;
  const wanted = titleKey(title);
  return rows.some((r) => {
    const held = r.url ? commonsTitle(r.url) : null;
    return held !== null && titleKey(held) === wanted;
  });
}

/** The credit line stored beside a Commons photograph, assembled in one place only. */
export const commonsAttribution = (meta: FileMeta): string =>
  `${meta.author} / Wikimedia Commons (${meta.licence})`;

export async function harvestPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<PhotoStats> {
  const stats: PhotoStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    noCandidate: 0,
    rejectedName: 0,
    rejectedLicence: 0,
    rejectedAttribution: 0,
    rejectedDuplicate: 0,
    failed: 0,
  };
  const runId = startRun(db, "photos");
  const maxDrive = opts.maxDriveMinutes ?? 60;

  try {
    // Outings that do not yet hold a full card's worth of photographs we may publish.
    //
    // This used to read "no photograph at all", which was right when a card showed one
    // picture and is the thing now holding coverage down: 506 published outings have exactly
    // one image and would never have been asked about again. `detail.js` already cycles
    // through however many rows exist, so a second and a third are visible the moment they
    // are written.
    //
    // The count is of FREE images only, and the asymmetry with the web stage is deliberate.
    // Unverified web material is a stand-in the household keeps for private use; it must
    // never stop us fetching a properly licensed picture of the same place, because the
    // ladder prefers the free one on its own and the stand-in disappears with the purge
    // whether or not anybody remembers it is there. So an outing can briefly carry more than
    // three rows — and after `DELETE FROM image WHERE rights = 'unverified'` it carries at
    // most three, all of them credited, which is the state that matters.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.municipality, o.lat, o.lon,
                (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') AS free_images
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            ${opts.force ? "" : `AND (SELECT count(*) FROM image i
                                       WHERE i.outing_id = o.id AND i.rights = 'free') < ${MIN_IMAGES_PER_OUTING}`}
          -- Lowest endorsement first, which is the opposite of every other stage here and
          -- deliberate. Endorsement and photo coverage are the same signal twice: both come
          -- from having a Wikipedia article, so the well-endorsed places are already at 100%
          -- and nothing this stage does can improve them. The unendorsed ones are at nearly
          -- zero — and "Entdecken" sorts lowest-endorsement first, so they are exactly what
          -- the family is shown. Same request budget, spent where the blanks actually are.
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Array<{
      id: number;
      name: string;
      /** For `searchName`: our own `(Gemeinde)` qualifier comes off before the name gate. */
      municipality: string | null;
      lat: number;
      lon: number;
      free_images: number;
    }>;

    stats.considered = rows.length;

    for (const o of rows) {
      const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.free_images);
      if (wanted === 0) continue;

      let candidates: Candidate[];
      try {
        candidates = await geosearch(db, o.lat, o.lon, opts.force ?? false);
      } catch {
        stats.failed++;
        continue;
      }

      // The name gate. Everything else in this stage is bookkeeping around it, and it is
      // applied to every candidate rather than to the nearest one — filling the second and
      // third slots must not mean loosening what gets into the first.
      const named = candidates.filter((c) =>
        titleNamesPlace(c.title, searchName(o.name, o.municipality)));
      if (candidates.length > 0 && named.length === 0) stats.rejectedName++;
      if (named.length === 0) {
        if (candidates.length === 0) stats.noCandidate++;
        continue;
      }

      // Nearest first: among files that all name the place, the closest is the likeliest to
      // show it rather than a sign pointing at it — so it is also the one that should end up
      // at the front of the gallery.
      named.sort((a, b) => a.dist - b.dist);

      // The whole shortlist's licences in ONE request. It used to be one request per file,
      // 471 of them in the fetch cache, and the geosearch has already handed us every page
      // id — so nothing about WHICH file is accepted changes here, only how many round trips
      // it costs to find out. Metadata is fetched for files the loop below may never reach,
      // which is free: twenty ids and one id cost the same single request.
      let metaByPageid: Map<number, FileMeta | null>;
      try {
        metaByPageid = await fileMetaByPageids(
          db,
          named.map((c) => c.pageid),
          opts.force ?? false,
        );
      } catch {
        // The request did not come back. Every file on this shortlist is undecided, which is
        // what the per-file version recorded when its own request failed.
        metaByPageid = new Map();
      }

      const taken = varietyKeysAlreadyHeld(db, o.id);
      let added = 0;

      for (const pick of named) {
        if (added >= wanted) break;

        // Absent from the map is "Commons did not answer for this id"; `null` is "Commons
        // answered and there is no renderable file". Both were `failed` before batching and
        // both stay `failed`, because neither is a photograph and neither is a refusal we
        // could report a reason for.
        const meta = metaByPageid.get(pick.pageid);
        if (meta === undefined || meta === null) {
          stats.failed++;
          continue;
        }

        if (!meta.licence || !licenceIsUsable(meta.licence) || meta.restricted) {
          stats.rejectedLicence++;
          continue;
        }
        if (!meta.author) {
          stats.rejectedAttribution++;
          continue;
        }

        const key = fileVarietyKey(pick.title, meta.author);
        if (taken.has(key)) {
          stats.rejectedDuplicate++;
          continue;
        }
        taken.add(key);

        // Attribution is assembled once, in one helper, and stored on the row — so the
        // credit shown beside a photograph can never drift from the photograph it credits.
        const attribution = commonsAttribution(meta);

        db.prepare(
          `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                              author, source_url, distance_m, is_primary, created_at)
           SELECT ?, 'wikimedia', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?
            WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
        ).run(
          o.id,
          meta.url,
          meta.width,
          meta.height,
          meta.licence,
          attribution,
          meta.author,
          meta.descriptionUrl,
          Math.round(pick.dist),
          nowIso(),
          o.id,
          meta.url,
        );
        stats.stored++;
        added++;
        process.stdout.write(
          `  ${String(o.id).padStart(5)}  ${o.name.slice(0, 34).padEnd(34)} ` +
            `${String(Math.round(pick.dist)).padStart(4)} m  ${meta.licence}
`,
        );
      }
      if (added > 0) stats.improved++;
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Does this filename actually name the place?
 *
 * EVERY word of the outing's name must appear in the file's name. That is deliberately
 * severe, and the severity was bought the hard way: an earlier version accepted a file that
 * matched any ONE distinctive word, which sounds reasonable until you remember that in
 * German the distinctive word is usually the VILLAGE. "Burg Plieningen" duly matched
 * "Turnierstraße in Plieningen und Pizzeria La-Taverna", "Burg Hirschau" matched "Mutter und
 * Kind (Statue in Hirschau)", and "Aussichtsturm Stuttgart-Degerloch" matched a photograph
 * of a street in Stuttgart. Every one of those is geotagged within a few hundred metres and
 * correct about the settlement; none of them shows the place, and each would have appeared
 * on a card as though it did.
 *
 * Requiring the head word too — "burg", "aussichtsturm" — is what separates a photograph OF
 * the castle from a photograph NEAR the castle, because a Commons uploader who photographs
 * the castle says so in the filename.
 *
 * The cost is false negatives: "Burgruine Hohenneuffen" will not match a file called "Burg
 * Hohenneuffen", and that outing simply keeps no photograph. Under ADR 0002 that is the
 * cheap direction to be wrong in — a missing picture is an honest gap, a confidently wrong
 * one is a claim we invented.
 */
export function titleNamesPlace(fileTitle: string, outingName: string): boolean {
  const title = normalizeName(fileTitle.replace(/^file:/i, "").replace(/\.[a-z0-9]+$/i, ""));
  const words = identifyingWords(outingName);
  if (words.length === 0) return false;

  // At least one word has to identify THIS place rather than its type, or "Spielplatz.jpg"
  // would be accepted as the picture of every playground in the region.
  if (!hasDistinctiveWord(words)) return false;

  return words.every((w) => title.includes(w));
}

/**
 * Does this filename mention the place at all?
 *
 * The deliberately loose sibling of `titleNamesPlace`: ONE identifying word is enough. The
 * two are not versions of the same idea and merging them would be wrong in both directions,
 * so the reason they differ is written down here rather than left to be rediscovered.
 *
 * `titleNamesPlace` gates a GEOSEARCH hit, where the only thing linking the file to the
 * place is a coordinate — the file was never *about* anything in particular, which is why
 * every word including the head noun has to be there. This one gates a pointer a human
 * mapper wrote onto this specific object: `image=` on an OSM way, P18 on a Wikidata item.
 * That is far better evidence, and the gate is only here to catch the cases where the human
 * was wrong or was describing the neighbour.
 *
 * Measured on the 336 Wikimedia-hosted rows the old ungated promotion in `cluster.ts` had
 * already written:
 *
 *   gate                                           kept   refused
 *   titleNamesPlace (every word, head noun too)     188       148
 *   one identifying word present                    303        33
 *
 * The 115 in the gap are not marginal. They are photographs whose filename simply omits the
 * type noun, which is exactly what a German uploader does:
 *
 *   Burg Habsberg           File:Habsberg.jpg
 *   Burg Hohengundelfingen  File:Hohengundelfingen 2.jpg
 *
 * while the loose rule still refuses what the missing gate was letting onto the cards:
 *
 *   Burg Bonlanden          File:Fildorado outdoor pool 2022-12-28.jpg
 *   Ruine Berg              File:Stuttgarter Straßenbahnmuseum 2.jpg
 *
 * SO TIGHTENING THIS TO `titleNamesPlace` WOULD DELETE ROUGHLY 120 CORRECT PHOTOGRAPHS.
 * That sentence is what this comment is for.
 *
 * What the looseness costs, said plainly rather than implied: a handful of the 33 it refuses
 * are correct and unprovable — `Wimsener Höhle` / `File:Wimsen1.JPG`, `Killesbergturm` /
 * `File:Killesberg Tower.jpg` (English), `Katherinenlindenturm` /
 * `File:Katharinenlindenturm.jpg` (the OUTING name is the misspelling), `Schloss Leonberg` /
 * `File:PomeranzenGarden.jpg` (the Pomeranzengarten is that castle's garden). Under ADR 0002
 * a rule that cannot tell those apart from a wrong picture declines both, so they go.
 *
 * It also lets four rows through on a type noun alone, because `identifyingWords` keeps
 * "wasserfall" and "schloss" where `hasDistinctiveWord` would not. Three of the four are
 * right and fail the strict rule only on a German adjectival ending (`Gönninger Wasserfall`
 * / `File:Gönningen Wasserfall (1).jpg`); the fourth, `Steinbruch Lauster` /
 * `File:...Steinbruch im Gewann Obere Ulrichshalde 01.jpg`, is a different quarry. Demanding
 * a distinctive word would have refused 54 rather than 33, because it also throws out every
 * short proper name — `Schloss Riet` / `File:Schloss Riet.JPG`, `Max-Eyth-See`, `Burg Teck`.
 * Twenty right pictures to remove one wrong one: measured, and not done.
 */
export function titleMentionsPlace(fileTitle: string, outingName: string): boolean {
  const title = normalizeName(fileTitle.replace(/^file:/i, "").replace(/\.[a-z0-9]+$/i, ""));
  return identifyingWords(outingName).some((w) => title.includes(w));
}

/**
 * Does this set of words contain anything that could name ONE place rather than a category?
 *
 * Length alone is not enough — "Spielplatz" is ten characters and identifies nothing — so a
 * word also has to survive GENERIC_WORDS. Shared with the Wikipedia stage, which asks the
 * same question of an article title, so the two gates cannot drift apart on what counts as
 * a name.
 */
export const hasDistinctiveWord = (words: readonly string[]): boolean =>
  words.some((w) => w.length >= 6 && !GENERIC_WORDS.has(w));

/**
 * The shortest word that two names DEMONSTRABLY have in common, or null.
 *
 * The third member of the `titleNamesPlace` / `titleMentionsPlace` family and the loosest of
 * the three, because it compares two NAMES rather than a name against a description. Both of
 * those ask whether a filename contains our words verbatim; this one has to survive German
 * morphology on BOTH sides, since the two names were written by different people about the
 * same place.
 *
 * Three ways a word can be the same word, and each was bought by a row in the corpus:
 *
 *   containment      `Roßbergturm` / `Roßberg`     — the tower on the hill, compounded
 *   shared stem >= 6 `Gönninger` / `Gönningen`     — the adjectival ending on a settlement
 *   one edit apart   `Katherinen…` / `Katharinen…` — the two spellings of one name
 *                    `Reutin` / `Reuthin`
 *
 * The last two are the ones that decide whether this is worth having. Measured over the 471
 * published summaries that carry a Wikipedia reference, plain containment refuses `Kloster
 * Reuthin` for `Dominikanerinnenkloster Reutin` and `Katharinenlindenturm` for
 * `Katherinenlindenturm` — both correct summaries, and the second is already recorded in
 * `titleMentionsPlace` above as a case no gate had been able to keep. With the stem and edit
 * rules the same gate refuses ONE non-flagged summary in 440.
 *
 * SIX CHARACTERS IS THE FLOOR IN BOTH RULES, and it is `hasDistinctiveWord`'s floor rather
 * than a new number: a four-character agreement is `wald` inside `Waldspielplatz`, which is
 * how a summary about four burial mounds in the "Obere Wald" would otherwise be accepted as
 * a description of a forest playground. The caller still has to ask `hasDistinctiveWord` of
 * what comes back, because `schloss` and `parkplatz` are long, shared and identify nothing.
 */
export function sharedNameWord(a: string, b: string): string | null {
  if (a === b) return a;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.includes(short)) return short;
  let prefix = 0;
  while (prefix < short.length && short[prefix] === long[prefix]) prefix++;
  if (prefix >= MIN_SHARED_CHARS) return short.slice(0, prefix);
  if (short.length >= MIN_SHARED_CHARS && prefix >= MIN_ONSET_CHARS && oneEditApart(a, b)) {
    return short;
  }
  return null;
}

/** The same floor `hasDistinctiveWord` uses: below it a German compound head is not a name. */
const MIN_SHARED_CHARS = 6;

/**
 * How much of the word the edit rule may NOT differ in, and the pair that fixed the number.
 *
 * `Ehingen` and `Eningen` are one substitution apart and are two towns sixty kilometres
 * apart — one of them is where this project's family lives. Both spelling pairs the rule
 * exists for differ in the middle of the word (`Reut|h|in`, `Kath|e|rinen`), so requiring the
 * onset to match costs them nothing and refuses the homonym outright.
 *
 * It also refuses `Rottenburg` / `Rotenburg`, which IS one town under two spellings — and
 * that turned out to be the right answer for the row it decides: outing 234 `Weilerburg
 * (Rottenburg)` was carrying the text of `Burgstall Rotenburg`, a different castle site in
 * the same town. Sharing a settlement name was never meant to be an agreement here.
 */
const MIN_ONSET_CHARS = 4;

/** One substitution, insertion or deletion apart — the two spellings of one German name. */
function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length === b.length) {
      i++;
      j++;
    } else if (a.length > b.length) i++;
    else j++;
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * The words of a place name that could identify it: long enough to mean something, and not
 * scaffolding. Shared with the web-photo stage, so both gates agree on what a name is made
 * of even though they look for those words in different places.
 */
export function identifyingWords(name: string): string[] {
  return normalizeName(name)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
}

/**
 * The name to MATCH AND SEARCH on: the display name minus a `(Gemeinde)` qualifier, and
 * nothing else.
 *
 * `names:qualify` renames `Grillplatz` to `Grillplatz (Sonnenbühl)` so the family can tell
 * eleven of them apart. To a gate that qualifier is a ten-character non-generic word, and it
 * smuggles identity into names that have none: measured over the 191 rows that stage renames,
 * 30 flip from a correct refusal to fully searched, and `hasDistinctiveName` turns true for
 * exactly the common nouns it exists to refuse. Sending it outward is worse still — Commons
 * ANDs its search terms, so `Grillplatz (Sonnenbühl)` asks for files carrying both.
 *
 * ONLY THE MUNICIPALITY COMES OFF, and the distinction is not pedantry. Names in this corpus
 * carry source-given parentheticals that ARE the identity — `Grienwiesen (Schüle-See)`,
 * `Burg Göffingen (Die alte Schlossmauer)`, `Burg Weiler (Bechingen)`. Stripping every
 * trailing parenthesis loses the only distinctive word those names have, and photos-tags has
 * a test that catches it: `Grienwiesen (Schüle-See)` stops matching `File:Schüle-See.jpg`.
 *
 * With no municipality to compare against, nothing is stripped. That is the safe direction:
 * a qualifier left on tightens a gate, and only removing a real word loosens one.
 */
export function searchName(name: string, municipality: string | null | undefined): string {
  if (!municipality) return name;
  const parts = /^(.*\S)\s*\(([^()]*)\)\s*$/.exec(name);
  if (!parts) return name;
  return normalizeName(parts[2]!) === normalizeName(municipality) ? parts[1]!.trim() : name;
}

/** Words long enough to survive the length filter that still carry no identity. */
const STOPWORDS = new Set(["unter", "ober", "beim", "nach", "ueber", "alte", "neue", "grosse"]);

/**
 * Long words that still identify nothing on their own.
 *
 * Every one of these is a common German compound head that appears in hundreds of place
 * names in this region. Matching on them would attach the photograph of one Wanderparkplatz
 * to every other.
 */
const GENERIC_WORDS = new Set([
  "spielplatz",
  "wanderparkplatz",
  "parkplatz",
  "aussichtsturm",
  "aussichtspunkt",
  "burgruine",
  "naturschutzgebiet",
  "wasserfall",
  "freibad",
  "schwimmbad",
  "minigolf",
  "grillplatz",
  "grillstelle",
  "picknickplatz",
  "wanderheim",
  "tierpark",
  "wildpark",
  "wildgehege",
  "kletterwald",
  "hochseilgarten",
  "sportplatz",
  // Bare type-nouns that are the whole name of dozens of different places in this region.
  // "Alte Mühle" reduces to one word after the stopword filter, and there are more Alte
  // Mühlen within an hour's drive than anyone has counted; matching on `muehle` would hand
  // every one of them the same photograph. Added when the Wikipedia stage started asking
  // this question of ARTICLE titles too, where the same words appear as whole titles.
  "hoehle",
  "muehle",
  "schloss",
  "kapelle",
  "kirche",
  "kloster",
  "schlucht",
  "steinbruch",
  "denkmal",
  "brunnen",
  "bahnhof",
  "rathaus",
  "friedhof",
  "gemeinde",
  "landkreis",
  "wanderweg",
]);

async function geosearch(
  db: Db,
  lat: number,
  lon: number,
  force: boolean,
): Promise<Candidate[]> {
  const url =
    `${API}?action=query&list=geosearch&gscoord=${lat}%7C${lon}` +
    `&gsradius=${SEARCH_RADIUS_M}&gslimit=${GEOSEARCH_LIMIT}&gsnamespace=6` +
    `&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons ${res.status}`);
  const parsed = JSON.parse(res.body) as { query?: { geosearch?: Candidate[] } };
  return parsed.query?.geosearch ?? [];
}

/**
 * One page of an `action=query&prop=imageinfo` response, read as a file's licence and author.
 *
 * `extmetadata` is Commons' own machine-readable rendering of the file's licence template,
 * which is why it is read per file rather than assumed from the category or the search: two
 * photographs of the same castle, uploaded on the same day, routinely carry different
 * licences.
 *
 * `null` is the answer for a page Commons reports missing and for one whose imageinfo names
 * no file we could render — both are "Commons says no", which is a decision. It is NOT the
 * answer for a page that never came back; those never reach here at all.
 */
export type ImagePage = {
  pageid?: number;
  title?: string;
  missing?: boolean;
  imageinfo?: Array<{
    thumburl?: string;
    url?: string;
    descriptionurl?: string;
    thumbwidth?: number;
    thumbheight?: number;
    extmetadata?: Record<string, { value?: string }>;
  }>;
};

export function fileMetaFromPage(
  page: ImagePage,
  descriptionUrlFallback?: string,
): FileMeta | null {
  const info = page.imageinfo?.[0];
  if (page.missing || !info) return null;

  const resolved = stripTracking(info.thumburl ?? info.url ?? "");
  if (!resolved) return null;

  const em = info.extmetadata ?? {};
  return {
    url: resolved,
    descriptionUrl: info.descriptionurl ?? descriptionUrlFallback ?? resolved,
    width: info.thumbwidth ?? 0,
    height: info.thumbheight ?? 0,
    licence: plain(em["LicenseShortName"]?.value ?? em["UsageTerms"]?.value ?? null),
    // Artist is the uploader's own credit line and is the field Commons' reuse guidance
    // points at; Credit ("Own work") is a poor second and only used when Artist is absent.
    author: plain(em["Artist"]?.value ?? null) ?? plain(em["Credit"]?.value ?? null),
    restricted: Boolean(plain(em["Restrictions"]?.value ?? null)),
  };
}

/**
 * The licence and author of up to fifty files at once, keyed by page id.
 *
 * A geosearch already hands back the page id of every file it found, so this route needs no
 * title round trip and no normalisation: a page id is what MediaWiki calls a page and it
 * comes back on the page it belongs to. The response is keyed by page and arrives in
 * whatever order the API pleases, so the map is built from `page.pageid` and nothing here
 * depends on the order the ids were asked in.
 *
 * A page id absent from the returned map was NOT answered for — an id the API rejected as
 * bad, or a response that came back short. It is deliberately not the same as a page mapped
 * to `null`, which is Commons declining a file it does hold a page for.
 */
async function fileMetaByPageids(
  db: Db,
  pageids: number[],
  force: boolean,
): Promise<Map<number, FileMeta | null>> {
  const out = new Map<number, FileMeta | null>();

  for (let i = 0; i < pageids.length; i += BATCH) {
    const chunk = pageids.slice(i, i + BATCH);
    const url =
      `${API}?action=query&pageids=${chunk.join("%7C")}&prop=imageinfo` +
      `&iiprop=url%7Csize%7Cextmetadata&iiurlwidth=${THUMB_WIDTH}&format=json&formatversion=2`;
    const res = await cachedFetch(db, url, { timeoutMs: 60_000, ...(force ? { force } : {}) });
    if (!res.cached) await sleep(POLITE_GAP_MS);
    if (res.status !== 200) throw new Error(`commons ${res.status}`);

    const parsed = JSON.parse(res.body) as { query?: { pages?: ImagePage[] } };
    for (const page of parsed.query?.pages ?? []) {
      if (typeof page.pageid !== "number") continue;
      out.set(
        page.pageid,
        fileMetaFromPage(page, `https://commons.wikimedia.org/?curid=${page.pageid}`),
      );
    }
  }

  return out;
}

function licenceIsUsable(licence: string): boolean {
  const l = licence.toLowerCase();
  // Check the rejections first: "CC BY-NC-SA" starts with an acceptable prefix and is not
  // acceptable. Word-boundary matching keeps "nc" from firing on "unclear".
  if (REJECTED_LICENCE_MARKERS.some((m) => new RegExp(`\\b${m}\\b`).test(l))) return false;
  return ACCEPTABLE_LICENCE_PREFIXES.some((p) => l.startsWith(p));
}

/**
 * extmetadata values arrive as HTML fragments — the author is typically a link to a user
 * page. The credit has to be renderable as plain text beside a photograph, so the markup is
 * stripped and the entities that actually occur are decoded.
 */
export function plain(html: string | null): string | null {
  if (!html) return null;
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 0 ? text.slice(0, 200) : null;
}

/** Commons appends analytics parameters to the URLs it hands out; they are not part of the file. */
function stripTracking(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

/**
 * Backfill licence and author onto the photographs that predate this stage.
 *
 * The Wikidata pass records P18 as a bare Commons filename, and clustering promoted it into
 * the image ladder with the literal string "Wikimedia Commons" in the attribution column.
 * That is not an attribution — it names the warehouse, not the photographer — and the code
 * that wrote it said as much at the time: "the individual file's licence is checked at that
 * point, not assumed here." It never was. So the app has been showing hundreds of
 * photographs it cannot credit, which is an unsourced claim with a picture attached.
 *
 * A row Commons will not give BOTH a licence and a named author for is deleted, not kept
 * and not shown with an empty credit. That is exactly the rule `harvestPhotos` applies to a
 * new file, and applying a softer one to old rows purely because they are already on screen
 * would have it backwards: the outing falls back to having no picture, which is an honest
 * gap this stage can later fill properly by geosearch.
 *
 * Titles are resolved fifty at a time — Commons' own batch limit — so the whole backlog
 * costs about twenty requests rather than nine hundred.
 */
export type BackfillStats = {
  considered: number;
  updated: number;
  deletedNoLicence: number;
  deletedNoAuthor: number;
  deletedMissing: number;
  deletedNotFree: number;
  unresolved: number;
};

export const BATCH = 50;

export async function backfillPhotoLicences(
  db: Db,
  opts: { limit?: number; force?: boolean } = {},
): Promise<BackfillStats> {
  const stats: BackfillStats = {
    considered: 0,
    updated: 0,
    deletedNoLicence: 0,
    deletedNoAuthor: 0,
    deletedMissing: 0,
    deletedNotFree: 0,
    unresolved: 0,
  };
  const runId = startRun(db, "photos-backfill");

  try {
    const rows = db
      .prepare(
        // Only rows that claim to be free. A web-tier row has no licence BY DESIGN — it is
        // unverified material the household keeps for private use — and this stage would
        // otherwise read "no licence, not hosted by Wikimedia" as "delete it", quietly
        // undoing the whole web pass every time the backfill is re-run.
        `SELECT id, url FROM image
          WHERE rights = 'free' AND (licence IS NULL OR author IS NULL)
          ORDER BY id
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as Array<{ id: number; url: string }>;

    // A Wikimedia URL we merely failed to parse is left alone — "we cannot look this up" is
    // a different claim from "this cannot be attributed", and the parser can improve. A
    // photograph hosted somewhere else with no licence recorded is a different matter: there
    // is nothing to look up and never will be, so it goes.
    const wanted: Array<{ id: number; title: string }> = [];
    for (const r of rows) {
      stats.considered++;
      const title = commonsTitle(r.url);
      if (!title) {
        if (isWikimediaHosted(r.url)) {
          stats.unresolved++;
        } else {
          db.prepare("DELETE FROM image WHERE id = ?").run(r.id);
          stats.deletedNotFree++;
        }
        continue;
      }
      wanted.push({ id: r.id, title });
    }

    for (let i = 0; i < wanted.length; i += BATCH) {
      const chunk = wanted.slice(i, i + BATCH);
      let byTitle: Map<string, FileMeta | null>;
      try {
        byTitle = await fileMetaByTitles(
          db,
          chunk.map((c) => c.title),
          opts.force ?? false,
        );
      } catch {
        stats.unresolved += chunk.length;
        continue;
      }

      for (const c of chunk) {
        const meta = byTitle.get(titleKey(c.title));
        if (meta === undefined) {
          stats.unresolved++;
          continue;
        }
        if (meta === null) {
          db.prepare("DELETE FROM image WHERE id = ?").run(c.id);
          stats.deletedMissing++;
          continue;
        }
        if (!meta.licence || !licenceIsUsable(meta.licence) || meta.restricted) {
          db.prepare("DELETE FROM image WHERE id = ?").run(c.id);
          stats.deletedNoLicence++;
          continue;
        }
        if (!meta.author) {
          db.prepare("DELETE FROM image WHERE id = ?").run(c.id);
          stats.deletedNoAuthor++;
          continue;
        }

        db.prepare(
          `UPDATE image
              SET url = ?, width = ?, height = ?, licence = ?, author = ?,
                  attribution = ?, source_url = ?
            WHERE id = ?`,
        ).run(
          meta.url,
          meta.width,
          meta.height,
          meta.licence,
          meta.author,
          commonsAttribution(meta),
          meta.descriptionUrl,
          c.id,
        );
        stats.updated++;
      }

      const dropped =
        stats.deletedNoLicence +
        stats.deletedNoAuthor +
        stats.deletedMissing +
        stats.deletedNotFree;
      process.stdout.write(
        `  ${String(Math.min(i + BATCH, wanted.length)).padStart(4)}/${wanted.length} ` +
          `looked up, ${stats.updated} credited, ${dropped} dropped\n`,
      );
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * The Commons file title hiding inside a stored URL.
 *
 * None of these rows carries a page id, so the filename is the only handle we have — and
 * Wikidata has spelled it four different ways over the years. All four appear in the live
 * table, so all four are recognised here rather than writing off the ones that do not match
 * the commonest form: a photograph we could have credited and did not is a row deleted for
 * no reason.
 *
 *   File:Röterturm.jpg                                  a bare title
 *   .../wiki/Special:FilePath/Foo.jpg                    a redirect to the file
 *   .../wiki/File:Foo.jpg                                the description page
 *   .../wikipedia/commons/thumb/7/7c/Foo.JPG/1920px-...  a rendered thumbnail
 *
 * The thumbnail form is the awkward one: the filename appears twice, once as a path segment
 * and again inside the rendered name, and it is the SEGMENT that is the real title.
 */
export function commonsTitle(url: string): string | null {
  const decode = (s: string): string | null => {
    try {
      const name = decodeURIComponent(s).split("?")[0]!.replace(/_/g, " ").trim();
      return name ? `File:${name}` : null;
    } catch {
      // A malformed percent-escape is not worth failing a batch of fifty over.
      return null;
    }
  };

  if (/^File:/i.test(url)) return decode(url.slice(5));

  const filePath = /Special:FilePath\/(.+)$/.exec(url);
  if (filePath) return decode(filePath[1]!);

  // "Datei:" is the German Wikipedia's name for the File: namespace, and "#/media/File:..."
  // is what you get when somebody copies the address out of an image viewer. Both name a
  // file that Commons will answer for.
  const mediaAnchor = /#\/media\/(?:File|Datei):(.+)$/i.exec(url);
  if (mediaAnchor) return decode(mediaAnchor[1]!);

  const wikiPage = /\/wiki\/(?:File|Datei):(.+)$/i.exec(url);
  if (wikiPage) return decode(wikiPage[1]!);

  // Both the thumbnail and the original live under two hash directories; the segment that
  // follows them is the file. A thumbnail then appends "<width>px-<file>", which is dropped.
  const upload = /\/wikipedia\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/]+)/i.exec(url);
  if (upload) return decode(upload[1]!);

  // A bare filename with no path at all, which is how some upstream records store it.
  if (/^[^/:]+\.(jpe?g|png|gif|tiff?|svg|webp)$/i.test(url)) return decode(url);

  return null;
}

/**
 * Is this URL somewhere we could ever establish a licence?
 *
 * The image table turned out to contain photographs served straight from municipal tourism
 * sites, a district council CMS and a photo aggregator. Nothing about those grants us a
 * licence to display them — the licence there is, reliably, "no" — and unlike a Commons file
 * there is no metadata to go and read, so they can never become attributable. They are
 * deleted rather than left in place as a permanent unattributable row, which is the same
 * call the rest of this stage makes, applied to a case where the answer will never change.
 */
export function isWikimediaHosted(url: string): boolean {
  return /^(https?:)?\/\/[a-z0-9.-]*\bwikimedia\.org\//i.test(url) ||
    /^(https?:)?\/\/[a-z0-9.-]*\bwikipedia\.org\//i.test(url);
}

/** Commons treats spaces and underscores in a title as the same character; so must we. */
const titleKey = (t: string): string => t.replace(/_/g, " ").trim().toLowerCase();

/**
 * The licence and author of up to fifty files at once, asked for by title.
 *
 * MATCHING THE ANSWERS BACK IS THE WHOLE JOB, and it is the one place in this file where a
 * quiet mistake would put a photograph on the wrong card rather than merely lose it. Commons
 * answers keyed by PAGE, in whatever order it pleases, and it silently rewrites titles it
 * considers equivalent — reporting the rewrites separately in `normalized`. So the walk is
 * over what we ASKED for: each asked title is resolved through `normalized` and the page is
 * looked up by name.
 *
 * Walking the RESPONSE instead — which is what this did while it only ever carried one title
 * — cannot survive a batch. Two asked titles can normalise onto one page (`Image:Foo.jpg`
 * and `File:Foo.jpg`), the response then holds one page for the two of them, and a
 * response-first walk credits one asked title and leaves the other looking like a file
 * Commons does not hold.
 *
 * A title the response did not answer for is left OUT of the map, never mapped to `null`.
 * `null` is Commons declining a file; absence is us not having been told. `pageids=` never
 * enters here: it needs no normalisation and is handled by `fileMetaByPageids`.
 *
 * Fifty titles is Commons' own limit for one request. Both callers chunk to `BATCH` before
 * calling; a longer list would come back as an API error, which reads here as every title
 * unanswered — the safe direction, but not one to rely on.
 */
async function fileMetaByTitles(
  db: Db,
  titles: string[],
  force: boolean,
): Promise<Map<string, FileMeta | null>> {
  const url =
    `${API}?action=query&titles=${encodeURIComponent(titles.join("|"))}` +
    `&prop=imageinfo&iiprop=url%7Csize%7Cextmetadata&iiurlwidth=${THUMB_WIDTH}` +
    `&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 60_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons ${res.status}`);

  const parsed = JSON.parse(res.body) as {
    query?: { normalized?: Array<{ from: string; to: string }>; pages?: ImagePage[] };
  };

  const pageByKey = new Map<string, ImagePage>();
  for (const page of parsed.query?.pages ?? []) {
    if (page.title) pageByKey.set(titleKey(page.title), page);
  }
  const normalisedTo = new Map<string, string>();
  for (const n of parsed.query?.normalized ?? []) {
    normalisedTo.set(titleKey(n.from), titleKey(n.to));
  }

  const out = new Map<string, FileMeta | null>();
  for (const asked of titles) {
    const key = titleKey(asked);
    const page = pageByKey.get(normalisedTo.get(key) ?? key);
    if (!page) continue;
    out.set(key, fileMetaFromPage(page));
  }
  return out;
}
