import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { cloudUsable, generate } from "../../lib/ollama.ts";
import { finishRun, startRun } from "../run.ts";
import { hasDistinctiveName, JUDGE_MODEL, verdictIsSamePlace } from "./photos-web.ts";
import {
  BATCH,
  commonsAttribution,
  fileMetaFromPage,
  fileVarietyKey,
  gateFileMeta,
  hasDistinctiveWord,
  holdsCommonsFile,
  identifyingWords,
  MAX_IMAGES_PER_OUTING,
  MIN_IMAGES_PER_OUTING,
  plain,
  THUMB_WIDTH,
  varietyKeysAlreadyHeld,
  type FileMeta,
  type ImagePage, searchName } from "./photos.ts";
import { NOT_A_PHOTOGRAPH } from "./wikipedia-geo.ts";

/**
 * Freely licensed photographs from Wikimedia Commons, found by SEARCHING it rather than by
 * standing at a coordinate or following somebody's identifier.
 *
 * THE GAP THIS FILLS. Three stages already ask Commons for pictures and all three need the
 * place to have been written down somewhere first: `photos` needs a file geotagged within
 * 300 m, `photos-tags` needs a mapper to have typed `wikimedia_commons` or `wikidata` onto
 * the object, and `wikipedia-geo` needs a Wikipedia article. Measured on the live corpus of
 * 1 150 published outings, 428 hold no picture at all — and 72 of those have a Wikipedia
 * source and still got nothing, while 286 have no source of any kind. Commons' own full-text
 * search reaches past every one of those preconditions: `Pfullinger Sagenweg` (outing 4596,
 * zero images) returns nine files, CC BY-SA 4.0, one named author, none of them geotagged and
 * none of them on any article, so nothing in the pipeline could see them.
 *
 * WHY THIS IS NOT THE COMMONS CATEGORY SEARCH THAT WAS KILLED. `docs/findings.md` lists
 * "Commons category search" among the ideas measurement killed. That one guessed a category
 * NAME from an outing name and took whatever was inside it. This one asks Commons which files
 * MENTION the place and then refuses almost all of them; the category is read as evidence
 * about a file, never as a container to empty.
 *
 * THE NAIVE VERSION DOES NOT CLEAR THIS PROJECT'S BAR, AND IT WAS MEASURED. A bare
 * `list=search&srnamespace=6` on the outing name, keeping files whose title contains the
 * municipality token, was probed over 30 zero-image outings: 21 returned some hit, 5 survived
 * the gate, and the 5 are not good enough — `Burg Mühlhausen` drew `File:Burg Mühlhausen,
 * Burgruine.jpg`, which is the homonym trap `findings.md` already documents (other Burg
 * Mühlhausens 300 km and 150 km away); `Dominikanerinnenkloster Reutin` drew a MILL in
 * Wildberg; `Burg Hirschau` drew a scan of `Die Matrikeln der Universität Tübingen`. A search
 * engine ranks by words, and hundreds of German places share their words.
 *
 * SO THE GATE IS THE STAGE, and it is the one the `og:image` channel was revived by, applied
 * to a different kind of evidence. Five refusals in cost order, free code first:
 *
 *   1. THE FILE HAS TO BE A PHOTOGRAPH — `IS_A_PHOTO_FILE`, an allow list, because a
 *      full-text search answers with pronunciation recordings and scanned books — AND ITS OWN
 *      NAME must carry a DISTINCTIVE word of the outing's name, see
 *      `fileTitleCarriesName`. Free, and on its own it removes two of the three failures
 *      above: neither the Wildberg mill nor the Tübingen book scan has "reutin" or "hirschau"
 *      in its filename. It is deliberately looser than `titleNamesPlace`, which the geosearch
 *      stage needs and which would refuse the worked example outright — the outing is
 *      "Pfullinger Sagenweg" and the files say "Sagenweg Pfullingen", so "pfullinger" is not
 *      in any of them. Looser here is safe because a search hit is not a proximity hit: the
 *      file came back BECAUSE its own page mentions this place, and steps 2 to 5 then have to
 *      agree.
 *
 *   2. THE FILE'S OWN COORDINATE, when it publishes one, more than `GEO_LIMIT_M` away is a
 *      refusal before anything else is asked. Free, cannot hallucinate, and it is what
 *      answers the `Burg Mühlhausen` case for nothing. Most files here publish none — that is
 *      why `photos` never found them — so this is a veto, never a requirement.
 *
 *   3. LICENCE AND NAMED AUTHOR, from the file's own `extmetadata`, through `gateFileMeta` —
 *      the same gate, unsoftened, that every other Commons stage passes through. `rights`
 *      stays `free` because both halves are genuinely read from Commons and stored verbatim.
 *      There is no route in this file by which a picture becomes `free` on an invented
 *      credit; where either half is missing the outcome is no photograph.
 *
 *   4. THE FILE'S OWN WORDS MUST PLACE IT HERE — its title, its caption or one of its
 *      categories naming our municipality or our district. Free, and the gate that does most
 *      of the work: see `fileIsPlacedHere` for the 137-of-140 measurement behind it, and for
 *      why removing it makes the channel LESS ACCURATE rather than merely more far-reaching —
 *      a model handed a file it cannot place invents the geography that would place it.
 *
 *   5. THE JUDGE, LAST AND IN THE CLOUD ONLY. A model shown the file's title, its own
 *      description, its own categories and — when it has one — how far its coordinate is from
 *      ours, asked whether that is THIS place in THIS municipality. It is shown fetched
 *      evidence and asked to judge it; it is never asked to recall anything, which is the
 *      line ADR 0002 draws. The categories are what usually decide: the Sagenweg files sit in
 *      `Category:Sagenweg (Pfullingen)` and `Category:2023 in Pfullingen`, which name the
 *      municipality in Commons' own words.
 *
 * NO CLOUD JUDGE MEANS THE CHANNEL WRITES NOTHING. Not the local server, not ungated: the
 * outing is skipped and counted in `noJudge`, because a stage that did not run and a stage
 * that found nothing look identical in a photo count and must not look identical in a report.
 * The reasoning is `cloudOnly` in `lib/ollama.ts` and the header of `photos-web.ts`.
 *
 * MEASURED OVER ALL 428 ZERO-IMAGE OUTINGS, every pick hand-labelled against the file's own
 * Commons page and, where the metadata was not decisive, against the photograph itself:
 * **21 outings gained a picture, 48 pictures stored, 0 wrong-place, 2 wrong-subject** — both
 * of those on one outing, `Keltengrab` in Tübingen-Kilchberg, where the search ranked a
 * street-name plate reading "Am Keltengrab" and the playground beside the mound above the
 * mound itself. 4% per pick against a bar of about one in ten, and the residual failure is
 * no longer "somewhere else" but "the right place, the wrong object" — which no gate here
 * looks for, because every piece of evidence a file carries says Tübingen-Kilchberg and
 * every one of them is true.
 *
 * THE WELL IS SHALLOW AND THAT IS THE REAL FINDING. Of the 428, 187 got no search hit at
 * all, 44 have no name that could identify one place, and 54 more returned nothing whose
 * filename carried a distinctive word — because the outings with no picture are the ones
 * with no NAME: "Grabhügel", "Waldspielplatz", "Römerstraße", "Adventure Golf". The channel
 * reaches 5% of the deck it was pointed at. That is small, it is free, and the 48 it finds
 * are properly licensed and credited, which no other channel can say about this half of the
 * corpus.
 */

const API = "https://commons.wikimedia.org/w/api.php";

/** Commons is not Overpass, but it is still somebody's free service. A cache hit sends nothing. */
const POLITE_GAP_MS = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * How far down one search response to read.
 *
 * Kept under Commons' own fifty-per-request limit for `pageids=`, so the whole shortlist's
 * metadata is ONE round trip however many of them survive the name gate. Twenty is also where
 * a full-text search stops being about this place: past that the engine has run out of files
 * that mention it and is answering with files that share a word, which is the same population
 * problem that made thirty results worse than twelve in `photos-web`.
 */
const SEARCH_RESULTS = 20;

/**
 * How many candidates one outing may cost the judge.
 *
 * Every gate above it is free, so this only bites where a place genuinely has many files —
 * and there the first ones are the ones the search ranked highest. A card holds eight, so
 * this is that ceiling plus room for a refusal or two on the way to it — and the labelled run
 * never reached it, because the variety rule collapses a numbered series long before.
 */
const MAX_JUDGED_PER_OUTING = 10;

/**
 * How far a file's own coordinate may be from the outing before the file is refused.
 *
 * The same five kilometres the `og:image` channel settled on, for the same reason and not by
 * coincidence: it is a VETO on a coordinate somebody else published, not a claim that the
 * photograph was taken at the pin. A picture of a castle is often taken from the valley, and
 * an uploader's coordinate is where the camera stood — so a tight limit here would refuse
 * correct photographs to remove a rate the judge removes anyway. What five kilometres does
 * remove, for free and without a model, is the other Burg Mühlhausen 150 km away.
 *
 * A file that publishes NO coordinate is not refused. Requiring one would empty this stage:
 * a geotagged file is precisely what `photos` already finds by geosearch, and the files this
 * channel exists for — the nine on the Pfullinger Sagenweg among them — carry none.
 */
const GEO_LIMIT_M = 5_000;

/**
 * What a photograph's filename ends in, as an ALLOW list rather than a block list.
 *
 * The other Commons stages reach files a human already pointed at, or files a geosearch
 * returned, and both populations are overwhelmingly photographs. A full-text search is not:
 * asked about "Römerstraße" Commons offers `De-Römerstraße.ogg`, a pronunciation recording;
 * asked about "Sandburr" it offers three scanned books as PDFs; asked about "Hohenburg" it
 * offers a 100 MB `.tif` orthophoto of the municipality. Each of those is correctly named,
 * genuinely licensed and not a picture of anywhere — and a card with an audio file in its
 * gallery shows the family a broken image.
 *
 * An allow list because the block list cannot be finished: the formats a wiki hosts are not
 * ours to enumerate, and the cost of being wrong in this direction is one unphotographed
 * outing. `.tif` is deliberately outside it — on Commons that extension is mostly scans and
 * official orthophotos, and no card needs a hundred megabytes.
 */
export const IS_A_PHOTO_FILE = /\.(jpe?g|png|webp)$/i;

export type CommonsSearchStats = {
  considered: number;
  /** Photographs stored. */
  stored: number;
  /** Outings that gained at least one. */
  improved: number;
  /** Names with nothing in them that could identify one place — asked before any request. */
  skippedNoName: number;
  /** No municipality, so there is nothing for the judge to test the file against. */
  skippedNoMunicipality: number;
  /** Outings that already hold a full card's worth. Only reachable under `force`. */
  skippedFull: number;
  /** Commons' search returned nothing at all for this name. */
  noCandidate: number;
  /**
   * OUTINGS where nothing the search returned was a photograph whose own filename carried a
   * distinctive word of the outing's name. In outings, unlike the file-level counters below,
   * because twelve files refused for one reason are one card without a picture and counting
   * them twelve times would make the report add up to more than it considered.
   */
  rejectedName: number;
  /** Files refused by their own published coordinate, before a model was asked anything. */
  rejectedGeo: number;
  /** Files Commons will not give a usable licence for. */
  rejectedLicence: number;
  /** Files Commons names no author for. */
  rejectedAttribution: number;
  /** Files Commons holds a page for and no renderable file. Its refusal, not our failure. */
  rejectedMissing: number;
  /**
   * Files the card already holds, and files that passed everything and turned out to be
   * another view of a picture it already holds. Both are the gallery refusing to repeat
   * itself, which is why they share a counter.
   */
  rejectedDuplicate: number;
  /** Files whose own metadata never names our municipality or our district. */
  rejectedUnplaced: number;
  /** Files the judge did not call the same place. */
  rejectedModel: number;
  /**
   * OUTINGS the channel declined because there was no cloud judge — no key, a model this key
   * is not free on, or a call that did not come back. Counted in outings, not files: the
   * whole outing is abandoned rather than half-gated.
   */
  noJudge: number;
  /**
   * Outings Commons refused a request for and that were put back on the queue for one more
   * turn. Not a failure yet — see the queue in the run body — and printed beside `failed` so
   * a run that throttled badly and recovered cannot look like a run that did neither.
   */
  retried: number;
  /** A request that did not come back. Not a refusal, and deliberately not counted as one. */
  failed: number;
};

type Target = {
  id: number;
  name: string;
  municipality: string | null;
  district: string | null;
  lat: number;
  lon: number;
  /** The OSM kinds behind this outing: a cave and a playground share a village and nothing else. */
  kinds: string | null;
  /** How many pictures the card already holds that we may publish. */
  free_images: number;
};

/**
 * One Commons file as Commons describes it, which is the only description this stage trusts.
 *
 * `meta` is `null` when Commons answered and there is no renderable file; a file the request
 * never came back for is absent from the map entirely, which is a different thing and is
 * counted as a failure rather than a refusal.
 */
type CommonsFile = {
  pageid: number;
  title: string;
  /** The uploader's own caption, markup stripped. */
  description: string | null;
  /** The file's visible categories, `Category:` prefix removed. Read, never edited. */
  categories: readonly string[];
  /**
   * EVERY coordinate the file publishes, which is one to three and usually none.
   *
   * Not one, and not the first: a Commons file carries `{{Location}}` (where the photographer
   * stood, and the PRIMARY coordinate) and `{{Object location}}` (where the thing is, and
   * secondary). Both are claims about where this file belongs, they can be a kilometre apart
   * for a landmark shot from the valley, and which arrives first is not ours to predict. The
   * veto takes the NEAREST, so it fires only when every coordinate the file publishes is far.
   */
  coords: ReadonlyArray<{ lat: number; lon: number }>;
  meta: FileMeta | null;
};

export async function harvestCommonsSearchPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<CommonsSearchStats> {
  const stats: CommonsSearchStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    skippedNoName: 0,
    skippedNoMunicipality: 0,
    skippedFull: 0,
    noCandidate: 0,
    rejectedName: 0,
    rejectedGeo: 0,
    rejectedLicence: 0,
    rejectedAttribution: 0,
    rejectedMissing: 0,
    rejectedDuplicate: 0,
    rejectedUnplaced: 0,
    rejectedModel: 0,
    noJudge: 0,
    retried: 0,
    failed: 0,
  };
  const runId = startRun(db, "photos-commons");
  const maxDrive = opts.maxDriveMinutes ?? 60;

  try {
    // Outings short of a full card's worth of pictures we may PUBLISH, least endorsed first.
    //
    // The count is of free images only, the same asymmetry `photos` argues for: an unverified
    // web stand-in must never stop us fetching a properly licensed picture of the same place,
    // because the ladder prefers the free one and the stand-in disappears with the purge.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.municipality, o.district, o.lat, o.lon,
                (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') AS free_images,
                (SELECT group_concat(DISTINCT p.kind)
                   FROM outing_poi op JOIN poi p ON p.id = op.poi_id
                  WHERE op.outing_id = o.id AND p.kind IS NOT NULL) AS kinds
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            ${
              opts.force
                ? ""
                : `AND (SELECT count(*) FROM image i
                          WHERE i.outing_id = o.id AND i.rights = 'free')
                       < ${MIN_IMAGES_PER_OUTING}`
            }
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    stats.considered = rows.length;

    /**
     * The work queue, so an outing Commons THROTTLED gets one more turn rather than none.
     *
     * A run that asks Commons twice per outing for a thousand outings is asking it steadily
     * for over an hour, and it answers some of that with a 429. `cachedFetch` already retries
     * four times with backoff and caches nothing when it gives up — so the outing costs the
     * run a `failed` and is never looked at again, and the only thing that recovers it is a
     * human noticing the counter and re-running the stage by hand. Measured on the live
     * corpus after run 166: **15 of the 163 outings whose search found a plausible file lost
     * their whole shortlist that way**, among them `Dachensteinturm`,
     * `Freizeitwellenbad Schellbronn` and `Nature reserve Scharlenbachtal-Hofwald`, each of
     * which the judge accepts a correctly licensed photograph for.
     *
     * The retry goes to the BACK of the queue, which is the whole trick: coming round again
     * hundreds of outings later means the burst that earned the 429 is long over, and it
     * costs no wall clock at all when nothing failed. `retried` caps it at one extra turn
     * per outing, so a genuinely unreachable Commons ends the run instead of looping on it.
     */
    const queue: Target[] = [...rows];
    const retried = new Set<number>();
    /** A request failed: one more turn if this outing has not had one, a `failed` if it has. */
    const giveUp = (o: Target): void => {
      if (requeueOnce(queue, retried, o) === "requeued") stats.retried++;
      else stats.failed++;
    };

    while (queue.length > 0) {
      const o = queue.shift()!;
      // Counted rather than quietly dropped, so `considered` reconciles with the outcomes:
      // `force` drops the "short of a full card" predicate, and then most of the corpus
      // lands here — a report whose buckets do not add up is how a non-bug gets chased.
      const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.free_images);
      if (wanted === 0) {
        stats.skippedFull++;
        continue;
      }

      // Refused before a request is made: an outing called "Spielplatz" has no word that
      // could ever identify it, and a full-text search on it would answer with somebody
      // else's playground.
      if (!hasDistinctiveName(searchName(o.name, o.municipality))) {
        stats.skippedNoName++;
        continue;
      }
      // Without a municipality there is nothing to hold a file's categories against, so the
      // judge could only ever answer "unklar". Declining here saves the request.
      if (!o.municipality) {
        stats.skippedNoMunicipality++;
        continue;
      }
      // ASKED PER OUTING, NOT ONCE PER RUN: a key can be refused halfway through, and every
      // outing after that must decline too rather than quietly drop the gate.
      if (!cloudUsable(JUDGE_MODEL)) {
        stats.noJudge++;
        continue;
      }

      let hits: Array<{ pageid: number; title: string }>;
      try {
        // Base name. CirrusSearch ANDs its terms, so `Grillplatz (Sonnenbuehl)` would
        // require every file to carry the municipality in its own title — which is the
        // job of `fileIsPlacedHere`, applied later against the file's real metadata
        // rather than smuggled into the query.
        hits = await searchFiles(db, searchName(o.name, o.municipality), opts.force ?? false);
      } catch {
        giveUp(o);
        continue;
      }
      if (hits.length === 0) {
        stats.noCandidate++;
        continue;
      }

      // GATE 1, free. The file has to BE a photograph, and its name has to carry a
      // distinctive word of the outing's name.
      const named = hits.filter(
        (h) =>
          IS_A_PHOTO_FILE.test(h.title) &&
          !NOT_A_PHOTOGRAPH.test(h.title) &&
          fileTitleCarriesName(h.title, searchName(o.name, o.municipality)),
      );
      if (named.length === 0) {
        stats.rejectedName++;
        continue;
      }

      // A file this card already holds, under any spelling of its URL, is not a candidate —
      // and asking Commons about it would spend a slot in the batch on an answer we cannot
      // use. `holdsCommonsFile` compares FILES, not URL strings; see its note in `photos.ts`.
      const fresh = named.filter((h) => !holdsCommonsFile(db, o.id, h.title));
      if (fresh.length === 0) {
        stats.rejectedDuplicate += named.length;
        continue;
      }

      let files: Map<number, CommonsFile>;
      try {
        files = await filesByPageids(
          db,
          fresh.map((h) => h.pageid),
          opts.force ?? false,
        );
      } catch {
        // The request did not come back. Every file on this shortlist is undecided, which is
        // a failure rather than a refusal we could name a reason for — and it is the failure
        // the queue above exists for, so the outing gets one more turn before it is one.
        giveUp(o);
        continue;
      }
      // Counted only once the request came back, and that ordering is the retry queue's
      // doing: an outing that throttled here comes round again and walks this same list, so
      // adding the already-held files to the tally BEFORE the call that may fail would count
      // them twice for exactly the outings the queue exists to rescue.
      stats.rejectedDuplicate += named.length - fresh.length;

      const taken = varietyKeysAlreadyHeld(db, o.id);
      let added = 0;
      let judged = 0;

      for (const hit of fresh) {
        if (added >= wanted || judged >= MAX_JUDGED_PER_OUTING) break;

        const file = files.get(hit.pageid);
        // ABSENT is "Commons did not answer for this id" — a timeout, a response that came
        // back short — and that is a failure rather than a refusal. A file Commons DID answer
        // for goes on to `gateFileMeta` below even when its `meta` is null, because null
        // there is Commons declining a file it holds a page for, which `photos.ts` names
        // `missing` and is explicit is "a real and correct outcome, not a parse failure".
        if (file === undefined) {
          stats.failed++;
          continue;
        }

        // GATE 2, free and unable to hallucinate: the file's own coordinates, when it has
        // any. The NEAREST of them, so the veto fires only when every coordinate the file
        // publishes is far away — see `CommonsFile.coords`.
        const away = nearest(file.coords, o);
        if (away !== null && away > GEO_LIMIT_M) {
          stats.rejectedGeo++;
          continue;
        }

        // GATE 3, free: the licence-and-attribution gate every other Commons stage uses,
        // unchanged and unsoftened. A file Commons will not give BOTH a usable licence and a
        // named author for is not stored — there is no route here to `free` on a credit we
        // made up.
        const lookup = gateFileMeta(file.meta);
        if (!lookup.ok) {
          if (lookup.reason === "licence") stats.rejectedLicence++;
          else if (lookup.reason === "author") stats.rejectedAttribution++;
          else stats.rejectedMissing++;
          continue;
        }
        const meta = lookup.meta;

        // Free, and before the model because a picture we would not keep anyway is not worth
        // a call: three crops of one view teach the family nothing.
        const key = fileVarietyKey(file.title, meta.author);
        if (taken.has(key)) {
          stats.rejectedDuplicate++;
          continue;
        }

        // GATE 4, free, and the one that does most of the work. See `fileIsPlacedHere`.
        if (!fileIsPlacedHere(file, o.municipality, o.district)) {
          stats.rejectedUnplaced++;
          continue;
        }

        // GATE 5, and the only one that costs anything.
        judged++;
        const verdict = await judgeFile(o, file, away);
        if (verdict === null) {
          // The judge went away mid-outing. Abandon the outing rather than finish it on a
          // weaker gate: the stage is re-runnable and a wrong-place photograph is not.
          stats.noJudge++;
          break;
        }
        if (!verdict) {
          stats.rejectedModel++;
          continue;
        }

        taken.add(key);
        const written = db.prepare(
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
          commonsAttribution(meta),
          meta.author,
          meta.descriptionUrl,
          // NULL where the file publishes no coordinate, which is most of them here. A
          // distance we cannot compute is not a distance of zero.
          away === null ? null : Math.round(away),
          nowIso(),
          o.id,
          meta.url,
        );
        // The guard above is belt and braces over `holdsCommonsFile`, and it has never fired
        // in a measured run — but a `stored` that counted a no-op insert would be a number
        // `docs/findings.md` decisions get made from, so it is asked rather than assumed.
        if (Number(written.changes) === 0) continue;
        stats.stored++;
        added++;
        process.stdout.write(
          `  ${String(o.id).padStart(5)}  ${o.name.slice(0, 30).padEnd(30)} ` +
            `${file.title.replace(/^File:/i, "").slice(0, 44).padEnd(44)} ${meta.licence}\n`,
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
 * Does this filename mention the place by a word that could only mean THIS place?
 *
 * A third gate on filenames, and the reason there are three rather than one is that the three
 * sit on different evidence:
 *
 *   `titleNamesPlace`    every identifying word, head noun included. Gates a GEOSEARCH hit,
 *                        where the only link between file and place is a coordinate.
 *   `titleMentionsPlace` any identifying word, generic ones included. Gates a POINTER a human
 *                        mapper wrote onto this object, which is far better evidence.
 *   this one             any DISTINCTIVE identifying word. Gates a SEARCH hit, where the link
 *                        is that Commons' own index says this file's page mentions the place.
 *
 * Strict is wrong here and it is worth saying why rather than leaving it to be rediscovered.
 * `titleNamesPlace` refuses the worked example: the outing is "Pfullinger Sagenweg", the files
 * are "Sagenweg Pfullingen …", and no file contains "pfullinger". German inflects the
 * settlement into an adjective and the uploader does not.
 *
 * Loose is wrong too. `titleMentionsPlace` accepts on a generic word, so "Waldspielplatz
 * Sonnenbühl" would match `File:Waldspielplatz.jpg` from anywhere in Germany — and unlike a
 * mapper's pointer there is no human behind a search hit vouching for it.
 *
 * So: at least one word that is long enough to mean something AND is not a common German
 * compound head, present in the filename. `hasDistinctiveWord` is asked of one word at a time
 * so that this gate and the geosearch gate can never drift apart on what a distinctive word is.
 */
export function fileTitleCarriesName(fileTitle: string, outingName: string): boolean {
  const title = normalizeName(fileTitle.replace(/^file:/i, "").replace(/\.[a-z0-9]+$/i, ""));
  const distinctive = identifyingWords(outingName).filter((w) => hasDistinctiveWord([w]));
  return distinctive.some((w) => title.includes(w));
}

/**
 * Do the file's OWN words place it in our municipality or our district?
 *
 * THIS IS THE GATE THE MEASUREMENT ADDED, and it is worth saying why rather than leaving it
 * as a cheap optimisation. Over the first 45-outing sample the three gates above passed 140
 * files to the judge, the judge refused 137, and essentially all 137 were the same shape: the
 * zero-image half of the corpus is where the COMMON-NOUN names live — "Römerstraße",
 * "Grabhügel", "Waldspielplatz", "Keltengrab", "Wildschweingehege", "Adventure Golf" — because
 * a place nobody has written about is a place nobody has named. Commons has files for all of
 * those nouns and none of them are ours: the Römerstraße in Winterthur, the Grabhügel in
 * Lindetwald, the Keltengrab in Tübingen-Kilchberg, mini-golf in Niagara Falls. Every one is
 * refused by asking a question code can answer — does anything in this file's own title,
 * caption or categories say it is HERE — and asking it first turned 98 model calls into a
 * handful without changing a single picture that was stored.
 *
 * IT IS A PRE-FILTER, NOT A DECISION: it can only ever REMOVE candidates from the judge's
 * list, never add one or accept one. `findings.md` is explicit that a settlement word on its
 * own is not enough to ACCEPT: `Burg Mühlhausen` names Mühlhausen and so do the two other Burg
 * Mühlhausens 300 km and 150 km away. That case still passes this gate, exactly as it should,
 * and is then answered by the coordinate veto and the judge.
 *
 * IT IS ALSO LOAD-BEARING FOR ACCURACY, WHICH IS THE OPPOSITE OF WHAT THIS COMMENT USED TO
 * SAY, AND IT WAS MEASURED. The old sentence read "so it cannot make the channel less
 * accurate, only less far-reaching" — the standard argument that a pre-filter is free to
 * remove and cheap to widen. It is wrong here, because what stands behind this gate is a
 * MODEL, and a model handed a file it cannot place will place it itself.
 *
 * The experiment: over all 649 published outings holding no free picture, 163 have a search
 * hit whose filename carries a distinctive word of the place's own name, and **145 of them
 * reach nothing at all with this gate the only reason** — 530 files refused, 3.7 per outing.
 * Judging those 530 anyway, everything else in the stage unchanged, was run against the real
 * corpus. It accepted **three of 530, and two of the three are wrong-place photographs**:
 *
 *   Schlattstaller Goldloch (Lenningen) <- File:Goldloch Schlattstall.jpg           right
 *   Fensterstollen (Veringenstadt)      <- File:Statue am Fensterstollen Bürs.jpg   WRONG
 *   Barfußpfad (Tübingen)               <- File:Tieringen Barfußpfad 03.jpg         WRONG
 *
 * The two wrong ones fail the SAME way, which is what makes this a rule rather than bad luck.
 * Asked why, the judge answered *"Bürs ist ein Ortsteil von Veringenstadt"* and *"Tieringen
 * ist ein Ortsteil von Tübingen"*. Neither is true — Bürs is in Vorarlberg, and the file's own
 * categories say `Walgauwerk` and `Lünerseewerk II`, two Austrian power stations; Tieringen is
 * part of Meßstetten, sixty kilometres away. Nothing in either prompt says otherwise. Shown a
 * file it cannot place, the model INVENTS the containment claim that would place it, which is
 * exactly the assertion ADR 0002 forbids and which the system prompt's "ergänzt nichts aus
 * eigenem Wissen" did not prevent. Two wrong of three picks against a bar of one in ten.
 *
 * So this gate is not buying reach with cost, it is buying accuracy — it is the only thing in
 * the stage that keeps the judge inside the geography we fetched. Its price is real and small:
 * about ONE correct photograph across the whole corpus, always the same shape, the file naming
 * the ORTSTEIL (`Category:Schlattstall` for an outing in Lenningen) where the gate knows only
 * the municipality and the district. Widening it with a VERIFIED list of Ortsteile is a
 * different proposal and a defensible one, because then CODE carries the containment claim.
 * Widening it by letting the judge decide is measured, and refused.
 *
 * ANY word, not every word — which is looser than `webResultNamesPlace`'s all-or-nothing rule
 * on purpose, because loosening a pre-filter costs nothing and tightening it costs pictures.
 * "Esslingen am Neckar" would fail an every-word rule on a caption reading "Sirnauer Hof bei
 * Esslingen", which is one of the three photographs this channel actually found.
 *
 * The district counts as well as the municipality, since "Category:Landkreis Reutlingen" is
 * the same claim about where a file is. The administrative scaffolding is dropped first:
 * "Landkreis" and "Gemeinde" appear in thousands of Commons categories and place nothing.
 */
/**
 * Put a throttled outing back at the END of the queue, at most once.
 *
 * Exported only so it can be tested: the two properties that matter are invisible from
 * outside the run otherwise, and both of them are the kind of thing an "obvious" one-line
 * rewrite gets wrong. The FIRST is that it appends rather than unshifts — a retry at the
 * front of the queue is another request to the host that just refused one, which is how a
 * retry turns a throttle into a stall. The SECOND is that the ledger is keyed on the outing
 * and never cleared, so a Commons that is down does not become an infinite loop over a
 * thousand rows: the whole queue drains, once, and the run reports it.
 */
export function requeueOnce<T extends { id: number }>(
  queue: T[],
  retried: Set<number>,
  item: T,
): "requeued" | "failed" {
  if (retried.has(item.id)) return "failed";
  retried.add(item.id);
  queue.push(item);
  return "requeued";
}

export function fileIsPlacedHere(
  file: Pick<CommonsFile, "title" | "description" | "categories">,
  municipality: string,
  district: string | null,
): boolean {
  // Each source gets its own short-name fallback, which is why they are not concatenated
  // first: "Ulm" is three letters, and asked together with "Alb-Donau-Kreis" it would be
  // dropped as too short because the DISTRICT supplied a long word. That turns the fallback
  // off for exactly the municipalities it exists for, and leaves the outing placed by a
  // river word instead — see `locatingWords`.
  const words = [...locatingWords(municipality), ...locatingWords(district ?? "")];
  if (words.length === 0) return false;
  const haystack = normalizeName(
    [file.title, file.description ?? "", ...file.categories].join(" "),
  );
  return words.some((w) => haystack.includes(w));
}

/** Administrative nouns that appear in every district's name and locate nothing. */
const SCAFFOLDING = new Set(["landkreis", "kreis", "gemeinde", "stadt", "stadtkreis"]);

/**
 * The words of ONE place name — a municipality, or a district — that could actually place a
 * file. Never both at once; see the note at the call site.
 *
 * `identifyingWords` does the real work, so this gate and every other name gate in the
 * pipeline agree on what a word is: four characters or more, and not one of the German
 * connectives that survive a length filter and identify nothing. That last part matters more
 * than it looks here, because the match below is a SUBSTRING match — "Eningen unter Achalm"
 * keeping "unter" would place any file whose caption says "unterhalb", and Eningen unter
 * Achalm is this project's own home municipality.
 *
 * Short names then need the fallback: "Ulm" and "Calw" are under the bar and still the whole
 * municipality, and a place there must not be unphotographable forever. Same shape as
 * `municipalityWords` in `photos-web`, which answers the same question about a page title.
 */
function locatingWords(place: string): string[] {
  const words = identifyingWords(place).filter((w) => !SCAFFOLDING.has(w));
  if (words.length > 0) return words;
  return normalizeName(place)
    .split(" ")
    .filter((w) => w.length > 0 && !SCAFFOLDING.has(w));
}

/**
 * The files Commons' own full-text index says mention this place, best match first.
 *
 * The query is the outing's NAME and nothing else. Adding the municipality was considered and
 * not done: CirrusSearch ANDs its terms, so a file page that never repeats the settlement —
 * which is most of them, the settlement being in the category rather than the caption — would
 * drop out of the result set entirely rather than merely rank lower. The municipality is used
 * where it belongs, as the thing the judge holds the file's own metadata against.
 *
 * `srprop=` asks for no snippet. A snippet is the search engine's rendering of the page with
 * its own match markup in it, and the evidence this stage judges has to be the file's own
 * words — its description and its categories — not a search engine's summary of them.
 */
async function searchFiles(
  db: Db,
  name: string,
  force: boolean,
): Promise<Array<{ pageid: number; title: string }>> {
  const url =
    `${API}?action=query&list=search&srsearch=${encodeURIComponent(name)}` +
    `&srnamespace=6&srlimit=${SEARCH_RESULTS}&srprop=&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons ${res.status}`);
  const parsed = JSON.parse(res.body) as {
    query?: { search?: Array<{ pageid?: number; title?: string }> };
  };
  const out: Array<{ pageid: number; title: string }> = [];
  for (const hit of parsed.query?.search ?? []) {
    if (typeof hit.pageid === "number" && typeof hit.title === "string") {
      out.push({ pageid: hit.pageid, title: hit.title });
    }
  }
  return out;
}

/**
 * Everything this stage needs to know about up to fifty files, in one request.
 *
 * `imageinfo` for the licence and the author, `categories` and the description for the judge,
 * `coordinates` for the free geographic veto. Asking for them together rather than in three
 * passes is not only cheaper — it means the licence and the evidence a file was accepted on
 * came from the same answer, so they cannot describe two different versions of the page.
 *
 * THREE TRAPS, THE FIRST TWO FROM `docs/findings.md`. The response comes back keyed by page id
 * and NOT in the order the ids were asked in, so the map is built from `page.pageid` and
 * nothing here depends on order. `cllimit` caps categories across the WHOLE request rather
 * than per page: at 500 for fifty files that is ten categories each, which is generous for a
 * photograph — but a file whose categories were cut short simply carries less evidence, and
 * less evidence makes the judge decline rather than accept, which is the safe direction.
 *
 * AND `colimit` IS THE SAME KIND OF CAP WITH A DEFAULT OF TEN, which is the one that bites.
 * Measured live: this URL without `colimit` asked about twenty geotagged files and answered
 * with coordinates for the first ten and a `cocontinue` token for the rest. Files ranked
 * eleventh and below therefore arrive looking like files that publish no coordinate at all,
 * and the free geographic veto — the half of the gate that cannot hallucinate — silently
 * stops running for half the shortlist. `colimit=max` is not a tuning parameter here; without
 * it a homonym castle 150 km away keeps its refusal purely by ranking low.
 *
 * `coprimary=all` IS THE SAME BUG ONE PARAMETER OVER. GeoData answers with the PRIMARY
 * coordinate only unless asked otherwise, and on Commons the primary one is `{{Location}}`,
 * where the photographer stood. A landmark is normally tagged `{{Object location}}` instead,
 * which is secondary — so the default answer omits the coordinate for exactly the files this
 * stage exists for. Measured over the 48 photographs the labelled run stored: 13 publish a
 * primary coordinate and 24 publish one at all, so the default was hiding half the veto's
 * evidence. None of the 24 is further away than `GEO_LIMIT_M`, which is why the labelled
 * numbers stand unchanged and the gate is simply stronger.
 *
 * A page id absent from the returned map was not answered for. That is deliberately not the
 * same as a page whose `meta` is null, which is Commons declining a file it does hold.
 */
async function filesByPageids(
  db: Db,
  pageids: number[],
  force: boolean,
): Promise<Map<number, CommonsFile>> {
  const out = new Map<number, CommonsFile>();

  for (let i = 0; i < pageids.length; i += BATCH) {
    const chunk = pageids.slice(i, i + BATCH);
    const url =
      `${API}?action=query&pageids=${chunk.join("%7C")}` +
      `&prop=imageinfo%7Ccategories%7Ccoordinates` +
      `&iiprop=url%7Csize%7Cextmetadata&iiurlwidth=${THUMB_WIDTH}` +
      `&cllimit=max&clshow=!hidden&colimit=max&coprimary=all` +
      `&format=json&formatversion=2`;
    const res = await cachedFetch(db, url, { timeoutMs: 60_000, ...(force ? { force } : {}) });
    if (!res.cached) await sleep(POLITE_GAP_MS);
    if (res.status !== 200) throw new Error(`commons ${res.status}`);

    const parsed = JSON.parse(res.body) as { query?: { pages?: SearchPage[] } };
    for (const page of parsed.query?.pages ?? []) {
      if (typeof page.pageid !== "number") continue;
      const em = page.imageinfo?.[0]?.extmetadata ?? {};
      out.set(page.pageid, {
        pageid: page.pageid,
        title: page.title ?? "",
        // ObjectName is the uploader's short caption and ImageDescription the long one; the
        // long one is preferred because it is where a German uploader writes the place.
        description:
          plain(em["ImageDescription"]?.value ?? null) ??
          plain(em["ObjectName"]?.value ?? null),
        categories: (page.categories ?? [])
          .map((c) => c.title?.replace(/^Category:/i, "") ?? "")
          .filter((c) => c !== ""),
        coords: (page.coordinates ?? []).flatMap((c) =>
          typeof c.lat === "number" && typeof c.lon === "number"
            ? [{ lat: c.lat, lon: c.lon }]
            : [],
        ),
        meta: fileMetaFromPage(
          page,
          `https://commons.wikimedia.org/?curid=${page.pageid}`,
        ),
      });
    }
  }

  return out;
}

/**
 * How far the nearest of a file's published coordinates is from the outing, or null when it
 * publishes none. Null is "we were not told", and never "zero metres away".
 */
function nearest(
  coords: ReadonlyArray<{ lat: number; lon: number }>,
  o: { lat: number; lon: number },
): number | null {
  let best: number | null = null;
  for (const c of coords) {
    const d = haversineM({ lat: o.lat, lon: o.lon }, c);
    if (best === null || d < best) best = d;
  }
  return best;
}

/** An `ImagePage` with the two extra props this stage asks for alongside `imageinfo`. */
type SearchPage = ImagePage & {
  categories?: Array<{ title?: string }>;
  coordinates?: Array<{ lat?: number; lon?: number }>;
};

/**
 * How many of a file's categories the judge is shown.
 *
 * The description needs no cap of its own — `plain` returns at most 200 characters — but a
 * well-catalogued landmark carries dozens of categories, and burying the actual question
 * behind them is how a prompt stops being read. The ones that place a file come first on a
 * Commons page. `photos-web` caps its page evidence for the same reason.
 */
const JUDGE_CATEGORIES = 15;

// ── the judge ───────────────────────────────────────────────────────────────────────

/**
 * The system prompt. The middle two sentences are the whole point of it, and the last one is
 * ADR 0002 said to the model directly: it is shown metadata we fetched and asked to JUDGE it,
 * never to supply a fact of its own. Asked instead to RECALL — to name regional outing sites —
 * the same class of model returned 18 confident domains of which 14 did not resolve.
 */
const JUDGE_SYSTEM =
  "Du prüfst, ob eine Bilddatei genau einen bestimmten Ort zeigt. " +
  "Viele deutsche Ortsnamen wie Burg Mühlhausen, Keltengrab oder Waldspielplatz bezeichnen " +
  "hunderte verschiedene Orte. Gleicher Name ist kein Beweis. " +
  "Du beurteilst ausschließlich die mitgelieferten Dateiangaben und ergänzt nichts aus " +
  "eigenem Wissen. " +
  'Antworte nur mit JSON. Im Zweifel antwortest du "unklar".';

/**
 * True if the judge says this file shows this place, false if it says anything else, and NULL
 * if there was no judge to ask — which the caller must not confuse with a refusal.
 *
 * `awayM` is a COMPUTED fact, not an inference: the file published a coordinate and we
 * measured it. It is offered because it is the strongest evidence a file can carry when its
 * categories are thin, and it is simply absent for the majority that publish none.
 */
async function judgeFile(
  o: Target,
  file: CommonsFile,
  awayM: number | null,
): Promise<boolean | null> {
  const prompt = [
    "Unser Ort:",
    `Name: ${o.name}`,
    `Gemeinde: ${o.municipality ?? "unbekannt"}`,
    `Landkreis: ${o.district ?? "unbekannt"}`,
    `Art: ${o.kinds ?? "unbekannt"}`,
    "",
    "Die Datei auf Wikimedia Commons:",
    `Dateiname: ${file.title.replace(/^File:/i, "")}`,
    `Beschreibung: ${file.description ?? "(keine)"}`,
    `Kategorien: ${
      file.categories.length
        ? file.categories.slice(0, JUDGE_CATEGORIES).join(", ")
        : "(keine)"
    }`,
    awayM === null
      ? "Aufnahmeort: die Datei nennt keine Koordinaten."
      : `Aufnahmeort laut Dateidaten: ${Math.round(awayM)} m von unserem Ort entfernt.`,
    "",
    "Zeigt diese Datei GENAU DIESEN Ort in dieser Gemeinde — nicht einen gleichnamigen Ort",
    "anderswo, nicht ein Buch oder eine Urkunde, keine Landkarte, kein anderes Objekt?",
    "",
    'Antworte als JSON: {"urteil":"gleich"|"anders"|"unklar","grund":"<kurz>"}',
    '"gleich" nur, wenn die Dateiangaben selbst diese Gemeinde oder diesen Landkreis nennen',
    'oder sonst eindeutig machen, dass es dieser Ort ist. Sonst "anders" oder "unklar".',
  ].join("\n");

  const raw = await generate(prompt, {
    cloudModel: JUDGE_MODEL,
    cloudOnly: true,
    system: JUDGE_SYSTEM,
    format: "json",
    maxTokens: 200,
  });
  // Only the word "gleich" is a yes; a truncated or unexpected answer is a refusal. Shared
  // with `photos-web` so the two gates can never disagree about what an acceptance looks like.
  return raw === null ? null : verdictIsSamePlace(raw);
}
