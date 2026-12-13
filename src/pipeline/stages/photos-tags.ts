import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { normalizeName } from "../../lib/geo.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { NOT_A_PHOTOGRAPH } from "./wikipedia-geo.ts";
import {
  commonsAttribution,
  commonsFilesFromTitles,
  commonsTitle,
  fileVarietyKey,
  hasDistinctiveWord,
  holdsCommonsFile,
  identifyingWords,
  MAX_IMAGES_PER_OUTING,
  MIN_IMAGES_PER_OUTING,
  titleMentionsPlace,
  titleNamesPlace,
  varietyKeysAlreadyHeld,
  type FileMeta, searchName } from "./photos.ts";

/**
 * Photographs a mapper already pointed us at, sitting unread in tags we harvested months ago.
 *
 * The Commons stage searches by COORDINATE and the Wikipedia stage searches by COORDINATE.
 * Both exist because most places here have nobody's identifier written down. But some do:
 * 459 anchor POIs in the raw layer carry `wikimedia_commons`, 2 595 carry `wikipedia`,
 * 1 892 carry `wikidata`. Every one of those is a human being who looked at this object and
 * wrote down where its picture is, and until now nothing in the pipeline read them. This
 * stage is the cheapest photo coverage available and it runs before every other photo stage,
 * because it is the only one that starts from somebody's assertion rather than from a
 * distance.
 *
 * ONLY THE ANCHOR'S TAGS, NEVER A COMPANION'S. An outing is an anchor plus everything within
 * a kilometre, and "everything" in Stuttgart includes the zoo. The naive version of this
 * stage — read the tags of every POI in the cluster — gave outing "Burg Stein" the file
 * `File:Wilhelma_Seelöwe_am_Felsenrand.jpg`: a sea lion at the Wilhelma, correctly tagged on
 * a companion POI 700 m away, filed under a castle. Companions are attached to an outing as
 * CONTEXT (toilets, car parks, the next attraction along), and a picture of the context is
 * not a picture of the place. So the join is `is_anchor = 1` and nothing else.
 *
 * A TAG IS EVIDENCE, NOT PROOF, and this is the second thing that has to be said out loud.
 * A mapper's `wikimedia_commons` is one person's judgement typed into a text field, and in
 * this region it is wrong often enough to matter: `Vetterhöhle` points at
 * `File:Deckel Schacht Blautopfhoehle 2.jpg` (a different cave system), `Burg Littstein` at
 * `Category:Naturschutzgebiet Schopflochberg` and `Frundsburg` at
 * `Category:Naturschutzgebiet Bürgle` (both the nature reserve the ruin stands in, not the
 * ruin). Those are not typos — they are a mapper recording the most notable thing nearby,
 * which is a reasonable thing to do to a map and a wrong thing to put on a card. So every
 * pointer goes through `titleNamesPlace`, the same gate the geosearch stage learned the hard
 * way, and the licence-and-author gate is `commonsFilesFromTitles`, unchanged and unsoftened.
 *
 * Measured on the live database before this was written: of 105 `wikimedia_commons` tags on
 * anchors of outings short of a full card, 56 name the place and 49 do not. A stage that
 * skipped the gate would have been right about half the time and confident every time.
 *
 * THE CATEGORY ROUTE WITHOUT A `wikimedia_commons` TAG. The Category route is the only one
 * here that reliably fills two or three slots on one card — it contributed 44 of the 68
 * photographs the first live run stored — and it needed a `wikimedia_commons` tag, which
 * only 55 of the 982 published outings short of a full card have. Wikidata's **P373**
 * (`Commons category`) reaches the same categories from the `wikidata` tag instead, and 243
 * of those 982 carry one. It is the same hop `wikidataImage` already makes, asking for a
 * different property.
 *
 * Measured over 80 outings short of a full card whose anchor carries `wikidata` or
 * `wikipedia` and NO `wikimedia_commons`: 63 yielded a QID, 55 of those a P373, and **24
 * (30% of the 80) a category that passes `titleNamesPlace`**. Of the 24, every one whose
 * member files carry coordinates sits within 1.2 km of the outing; none was elsewhere.
 *
 * It is the one route here whose category MEMBERS are gated as well as its name, because the
 * items it reaches are mostly protected AREAS and membership of an area's category asserts
 * where a photograph was taken rather than what it shows. The argument is written out beside
 * the loop; it is the difference between a category of a thing and a category of a place.
 *
 * Two routes were measured on the same sample and DELIBERATELY NOT BUILT, because a
 * measured dead end is worth more written down than rediscovered:
 *
 * **Commons category SEARCH by the outing's name** (`list=search&srnamespace=14`) reaches
 * every outing, including the 563 with no pointer at all, and it is poison. Of 20 categories
 * it produced that passed `titleNamesPlace` and had geotagged members, **19 sat more than
 * 3 km away** — `Hügelgrab` → `Category:Hügelgrab von Wiera`, `Hohler Stein` →
 * `Category:Hohler Stein (Taunus)`, `Grüner Turm` (Böblingen) → `Category:Grüner Turm
 * (Ravensburg)`, `Naturkundemuseum` → `Category:Naturkundemuseum Niebüll` 665 km off, and
 * `Wichtel` → `Category:Diana Wichtel`, a person. The name gate cannot help: these
 * categories carry the SAME name and differ only in geography. ADR 0002's rule — a rule that
 * cannot tell two cases apart declines both — refuses the whole route, and each acceptance
 * would have brought up to twelve photographs of the wrong place, not one.
 *
 * **The article's Wikidata item** (`wikipedia` tag → `wikibase_item` → P373), for the anchors
 * that have an article but no `wikidata` tag. 18 of the 80 yielded a QID that way and **all
 * 24 hits came from the `wikidata` tag alone**; the article hop added nothing and cost a
 * request per outing. `wbgetentities`'s `commonswiki` sitelink was measured beside P373 on
 * the same items and agreed on all 24, so P373 is asked and the sitelink is not.
 */

const COMMONS_API = "https://commons.wikimedia.org/w/api.php";
const WIKIDATA_API = "https://www.wikidata.org/w/api.php";
const DEWIKI_API = "https://de.wikipedia.org/w/api.php";

/** WMF's services are free and shared. One second between real requests, cache hits at speed. */
const POLITE_GAP_MS = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * How many files to pull out of a Commons category.
 *
 * A category of a castle holds anything from three photographs to two hundred. We need at
 * most three and the ones listed first are, by Commons' sort order, the ones named after the
 * subject rather than a detail of it — so a small window is both cheaper and better.
 */
const CATEGORY_FILES = 12;

export type TagPhotoStats = {
  considered: number;
  stored: number;
  improved: number;
  /** The anchor carries no pointer of any kind. Not a failure — most anchors do not. */
  noPointer: number;
  /** A pointer existed and named something else. The gate doing its job. */
  rejectedName: number;
  /** A pointer named the place and led to no file: an empty category, an item with no P18. */
  pointerEmpty: number;
  /**
   * Pointers (`file`, `p18`, `page`) that passed the name gate ONLY because
   * `pointerNamesPlace` tolerates one spelling difference. Counted at the gate, so a pointer
   * later lost to the licence or duplicate check is still in here: this is the number a
   * reviewer hand-checks to keep the tolerance honest, and the printed row carries a `~`.
   */
  acceptedFuzzy: number;
  rejectedLicence: number;
  rejectedAttribution: number;
  /** Commons does not hold this file — a locally hosted Wikipedia file, or a dead pointer. */
  rejectedMissing: number;
  rejectedDuplicate: number;
  failed: number;
  /** Which pointer paid, so the value of each route is visible rather than assumed. */
  fromCommonsFile: number;
  fromCommonsCategory: number;
  /** A category reached through Wikidata P373 rather than through a `wikimedia_commons` tag. */
  fromWikidataCategory: number;
  fromWikidataP18: number;
  fromWikipediaPage: number;
};

/** Where a candidate file came from, kept on the candidate so the report can break it down. */
type Route = "file" | "category" | "wdcategory" | "p18" | "page";

const ROUTE_COUNTER = {
  file: "fromCommonsFile",
  category: "fromCommonsCategory",
  wdcategory: "fromWikidataCategory",
  p18: "fromWikidataP18",
  page: "fromWikipediaPage",
} as const satisfies Record<Route, keyof TagPhotoStats>;

/** `fuzzy` marks a pointer that named the place only within `pointerNamesPlace`'s tolerance. */
type Candidate = { route: Route; title: string; fuzzy?: boolean };

type Target = {
  id: number;
  name: string;
  /** For `searchName`: our own `(Gemeinde)` qualifier must come off before any name gate. */
  municipality: string | null;
  free_images: number;
};

/**
 * The pointers one anchor's tags contain, already parsed and de-duplicated.
 *
 * Kept as a type rather than four loose arrays because an outing can have several anchor
 * POIs — `Zollernschloss Balingen` has three, pointing at the castle, the town wall and the
 * scales museum — and the pointers have to be pooled and gated together, not one anchor at
 * a time.
 */
type Pointers = {
  files: string[];
  categories: string[];
  qids: string[];
  articles: string[];
};

export async function harvestTagPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<TagPhotoStats> {
  const stats: TagPhotoStats = {
    considered: 0,
    stored: 0,
    improved: 0,
    noPointer: 0,
    rejectedName: 0,
    pointerEmpty: 0,
    acceptedFuzzy: 0,
    rejectedLicence: 0,
    rejectedAttribution: 0,
    rejectedMissing: 0,
    rejectedDuplicate: 0,
    failed: 0,
    fromCommonsFile: 0,
    fromCommonsCategory: 0,
    fromWikidataCategory: 0,
    fromWikidataP18: 0,
    fromWikipediaPage: 0,
  };
  const runId = startRun(db, "photos-tags");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;

  try {
    // FREE images, not all images — the same asymmetry the Commons stage documents. An
    // unverified stand-in is something the household accepted for an empty slot; it must
    // never be the reason a properly credited photograph of the same place is not fetched,
    // because the ladder prefers the free one and the stand-in disappears with the purge.
    //
    // "Fewer than three" rather than "none": 187 published outings show exactly one picture
    // and would otherwise never be asked about again.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.municipality,
                (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') AS free_images
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            ${opts.force ? "" : `AND (SELECT count(*) FROM image i
                                       WHERE i.outing_id = o.id AND i.rights = 'free')
                                     < ${MIN_IMAGES_PER_OUTING}`}
            -- Only outings whose anchor carries SOMETHING. A coarse string match on the raw
            -- tag JSON, deliberately: anchorPointers below does the real parse, and this
            -- exists so that --limit 20 means twenty outings worth asking about rather than
            -- twenty free no-ops. Without it the first forty rows of this ordering are all
            -- noPointer, because a mapper who writes an identifier down is the same mapper
            -- whose place ends up with an endorsement.
            AND EXISTS (
              SELECT 1 FROM outing_poi op JOIN poi p ON p.id = op.poi_id
               WHERE op.outing_id = o.id AND p.is_anchor = 1
                 AND (p.tags LIKE '%"wikimedia_commons"%'
                   OR p.tags LIKE '%"wikidata"%'
                   OR p.tags LIKE '%"wikipedia"%'
                   OR p.tags LIKE '%"wikipedia:de"%'))
          -- Least endorsed first, for the reason the Commons stage gives: endorsement and
          -- photo coverage are the same signal twice, "Entdecken" shows the unendorsed places
          -- first, and a run cut short should have spent itself on the cards the family sees.
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    for (const o of rows) {
      const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.free_images);
      // Counted here rather than from `rows.length`, because `--force` drops the
      // fewer-than-three predicate from the query and every full card would otherwise be
      // reported as considered and then silently skipped — a summary whose breakdown cannot
      // be reconciled with its total, which is the one property these reports have to keep.
      if (wanted === 0) continue;
      stats.considered++;

      const pointers = anchorPointers(db, o.id);
      if (
        pointers.files.length === 0 &&
        pointers.categories.length === 0 &&
        pointers.qids.length === 0 &&
        pointers.articles.length === 0
      ) {
        stats.noPointer++;
        continue;
      }

      let candidates: Candidate[];
      try {
        candidates = await resolveCandidates(db, o, pointers, wanted, force, stats);
      } catch {
        stats.failed++;
        continue;
      }
      if (candidates.length === 0) continue;

      const taken = varietyKeysAlreadyHeld(db, o.id);
      let added = 0;

      // Every candidate's licence in ONE request, and the duplicate check runs FIRST so it
      // still costs nothing.
      //
      // The candidate loop below is unchanged: it walks the candidates in the same order,
      // applies the same gates in the same sequence and stops at the same point. All that
      // moved is where the metadata comes from — a map filled by one batched lookup rather
      // than a request per candidate, which on this route is the difference between about
      // eight requests per outing and one. Metadata may be fetched for candidates the loop
      // never reaches, which costs nothing: fifty titles and one title are the same request.
      //
      // The `holdsCommonsFile` filter is applied here as well as in the loop, and that is
      // the point rather than a duplication — an outing whose candidates we already hold
      // must still cost ZERO requests, which is most of them on a re-run. The loop's own
      // check stays authoritative: it runs after this outing's earlier inserts.
      const lookups = await commonsFilesFromTitles(
        db,
        candidates.filter((c) => !holdsCommonsFile(db, o.id, c.title)).map((c) => c.title),
        force,
      );

      for (const c of candidates) {
        if (added >= wanted) break;

        // IDENTITY IS THE FILE, NOT THE URL, and it is checked before the network rather
        // than after. This stage arrives holding a TITLE, which is the thing Commons calls
        // one photograph — so `holdsCommonsFile` answers "do we already have this picture"
        // exactly, whatever spelling of the URL the row happens to carry. The guard on the
        // INSERT below compares URL strings and cannot: `photos:licences` REWRITES `url`
        // when it credits a row, turning a `Special:FilePath` link into a rendered
        // thumbnail, and every one of the 291 duplicate pairs that had to be swept came
        // from a URL guard that stopped matching the moment the backfill ran. The variety
        // key below does not cover this either — it folds in the uploader, and the
        // duplicate pairs are reliably one credited row plus one with a NULL author.
        //
        // Doing it here also saves a request per already-held candidate, which on a re-run
        // over four hundred outings is most of them.
        if (holdsCommonsFile(db, o.id, c.title)) {
          stats.rejectedDuplicate++;
          continue;
        }

        // Absent from the map means the request carrying this title never came back — the
        // same thing the per-title lookup threw for, and counted as `failed`. It is
        // deliberately NOT read as `missing`: "Commons has no such file" is a decision about
        // this photograph and "we were not told" is not, and one batch going dark must not
        // report forty-nine files as refused.
        const lookup = lookups.get(c.title);
        if (lookup === undefined) {
          stats.failed++;
          continue;
        }
        if (!lookup.ok) {
          if (lookup.reason === "missing") stats.rejectedMissing++;
          else if (lookup.reason === "licence") stats.rejectedLicence++;
          else stats.rejectedAttribution++;
          continue;
        }
        const meta: FileMeta = lookup.meta;

        const key = fileVarietyKey(c.title, meta.author);
        if (taken.has(key)) {
          stats.rejectedDuplicate++;
          continue;
        }
        taken.add(key);

        // `distance_m` stays NULL and that is the honest value: this photograph was not
        // found by measuring a distance, it was found because somebody wrote its name on
        // the object. There is no distance to record.
        const written = db
          .prepare(
            `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                                author, source_url, distance_m, is_primary, rights, created_at)
             SELECT ?, 'wikimedia', ?, ?, ?, ?, ?, ?, ?, NULL, 0, 'free', ?
              WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
          )
          .run(
            o.id,
            meta.url,
            meta.width,
            meta.height,
            meta.licence,
            commonsAttribution(meta),
            meta.author,
            meta.descriptionUrl,
            nowIso(),
            o.id,
            meta.url,
          );
        // Counted from what the statement actually wrote. `WHERE NOT EXISTS` makes this a
        // no-op when the outing already holds the file, which the variety key usually
        // catches first but not always — a row whose stored URL does not parse back to a
        // title has no variety key to compare. Incrementing anyway would report photographs
        // that were not added, and `improved` below would count an outing that did not move.
        if (Number(written.changes) === 0) {
          stats.rejectedDuplicate++;
          continue;
        }
        stats.stored++;
        stats[ROUTE_COUNTER[c.route]]++;
        added++;
        process.stdout.write(
          `  ${String(o.id).padStart(5)}  ${o.name.slice(0, 34).padEnd(34)} ` +
            `${(c.route + (c.fuzzy ? "~" : "")).padEnd(8)} ${meta.licence}\n`,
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
 * Every image pointer on this outing's ANCHOR POIs, parsed and pooled.
 *
 * `is_anchor = 1` is the whole safety property of this stage — see the sea lion in the
 * header. `outing_poi.role` would nearly do the same job, but the flag lives on the POI and
 * says what the thing IS rather than what one cluster decided to do with it, which is the
 * question being asked here.
 */
export function anchorPointers(db: Db, outingId: number): Pointers {
  const rows = db
    .prepare(
      `SELECT p.tags FROM outing_poi op
         JOIN poi p ON p.id = op.poi_id
        WHERE op.outing_id = ? AND p.is_anchor = 1`,
    )
    .all(outingId) as Array<{ tags: string }>;

  const files = new Set<string>();
  const categories = new Set<string>();
  const qids = new Set<string>();
  const articles = new Set<string>();

  for (const r of rows) {
    let tags: Record<string, unknown>;
    try {
      tags = JSON.parse(r.tags) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const p of commonsPointers(str(tags["wikimedia_commons"]))) {
      (p.kind === "file" ? files : categories).add(p.title);
    }
    const qid = str(tags["wikidata"]);
    if (qid && /^Q\d+$/.test(qid)) qids.add(qid);
    const article = germanArticleTitle(str(tags["wikipedia"]));
    if (article) articles.add(article);
    // `wikipedia:de` is the per-language form of the same tag, so its value is a bare title
    // with no `de:` in front of it. Four anchors in the whole raw layer use it; it is here
    // because reading it is two lines and noticing later that it was missed is not.
    const perLanguage = clean(str(tags["wikipedia:de"]) ?? "");
    if (perLanguage) articles.add(perLanguage);
  }

  return {
    files: [...files],
    categories: [...categories],
    qids: [...qids],
    articles: [...articles],
  };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * What a `wikimedia_commons` tag points at.
 *
 * Two forms, and they are not equally useful.
 *
 *   File:Mauerreste Ehinger Burg.jpg   one named photograph
 *   Category:Burg Habsberg             a category of files OF the thing
 *
 * The category is the stronger of the two and it is the reason this stage is worth writing.
 * The geosearch in `photos` finds files taken NEAR a coordinate and has to hope a filename
 * proves the subject; a Commons category is an index maintained by people, and membership of
 * `Category:Burg Habsberg` is a human assertion that this file depicts Burg Habsberg. It is
 * also the only route in the whole pipeline that reliably yields two or three DIFFERENT
 * photographs of one place, which is exactly what a three-slot card wants.
 *
 * OSM allows several values separated by semicolons, and a handful of tags omit the
 * namespace entirely (`Känzele (Naturschutzgebiet)` — a category, written bare). A bare value
 * with a file extension is read as a file and anything else as a category, which is what the
 * MediaWiki namespace rules would do with it.
 */
export function commonsPointers(
  value: string | null,
): Array<{ kind: "file" | "category"; title: string }> {
  if (!value) return [];
  const out: Array<{ kind: "file" | "category"; title: string }> = [];
  for (const raw of value.split(";")) {
    const v = raw.trim().replace(/_/g, " ");
    if (!v) continue;
    if (/^file:/i.test(v)) out.push({ kind: "file", title: `File:${v.slice(5).trim()}` });
    else if (/^category:/i.test(v)) {
      out.push({ kind: "category", title: `Category:${v.slice(9).trim()}` });
    } else if (/\.(jpe?g|png|gif|tiff?|svg|webp)$/i.test(v)) {
      out.push({ kind: "file", title: `File:${v}` });
    } else out.push({ kind: "category", title: `Category:${v}` });
  }
  return out;
}

/**
 * The German article a `wikipedia` tag names, in either of the two spellings we hold.
 *
 * OSM mappers write `de:Burg Hohenurach`. The Wikidata harvest writes the sitelink URL,
 * `https://de.wikipedia.org/wiki/Burg_Hohenurach`, into the same key — 1 268 of the 2 595
 * values in the raw layer are that form, so reading only the first spelling would silently
 * halve this route. Other languages are ignored rather than followed: an English article
 * about a Swabian ruin is not more likely to carry a picture, and `de` is the corpus.
 */
export function germanArticleTitle(value: string | null): string | null {
  if (!value) return null;
  const prefixed = /^de:(.+)$/i.exec(value);
  if (prefixed) return clean(prefixed[1]!);
  const url = /^https?:\/\/de\.(?:m\.)?wikipedia\.org\/wiki\/(.+)$/i.exec(value);
  if (url) {
    try {
      return clean(decodeURIComponent(url[1]!));
    } catch {
      return null;
    }
  }
  return null;
}

/** A wiki title without its section anchor, underscores or surrounding space. */
const clean = (t: string): string | null => {
  const s = t.split("#")[0]!.replace(/_/g, " ").trim();
  return s.length > 0 ? s : null;
};

/**
 * Turn one outing's pointers into a list of Commons file titles worth looking up, best
 * evidence first.
 *
 * The order is the argument of the stage. A `File:` tag is one person naming one photograph
 * of this exact object and it is checked against the place's own name, so it goes first. A
 * category comes next because it is the only route that can fill more than one slot, and the
 * category a `wikimedia_commons` tag names comes before the one Wikidata's P373 names because
 * a tag is written onto the object and P373 onto an item that stands for it. P18 and
 * the article's lead image come last: both are one file chosen to illustrate a WIKIDATA ITEM
 * or an ARTICLE, which is a slightly different subject from the thing standing in the forest
 * — for a vanished monastery the article's picture is reliably the modern building on its
 * site (`Franziskanerkloster Reutlingen` → `Spendhaus Reutlingen.jpg`), which is why they
 * are gated by name like everything else and not trusted for being official.
 */
async function resolveCandidates(
  db: Db,
  o: Target,
  pointers: Pointers,
  wanted: number,
  force: boolean,
  stats: TagPhotoStats,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let namedSomethingElse = false;
  const note = (named: boolean): void => void (namedSomethingElse ||= !named);
  /** Categories already listed, so P373 does not re-fetch the one the tag already named. */
  const seenCategories = new Set<string>();

  // Stop resolving once there is comfortably more than the card can hold. The File and
  // Category routes are free — the pointers are already in hand — but P18 and the article
  // image each cost a request and a second of politeness, and over four hundred outings that
  // is a quarter of an hour spent looking up files that would be thrown away as duplicates.
  // The margin is there because a candidate can still be lost to the licence gate or to the
  // variety key, and a route abandoned early cannot be gone back to.
  const enough = (): boolean => out.length >= wanted + 2;

  /**
   * The name gate of the three ONE-FILE routes, with `pointerNamesPlace`'s spelling tolerance.
   * Pushes the candidate when the pointer names the place and counts a tolerated one.
   */
  const gatePointer = (route: "file" | "p18" | "page", title: string): void => {
    const verdict = pointerNamesPlace(title, searchName(o.name, o.municipality));
    note(verdict !== null);
    if (verdict === null) return;
    if (verdict === "fuzzy") stats.acceptedFuzzy++;
    out.push({ route, title, ...(verdict === "fuzzy" ? { fuzzy: true } : {}) });
  };

  for (const title of pointers.files) gatePointer("file", title);

  for (const category of pointers.categories) {
    // THE CATEGORY NAME IS CHECKED; ITS MEMBERS ARE NOT, and that is a deliberate asymmetry.
    //
    // A Commons category is a statement about a subject, and every file inside
    // `Category:Ruine Wielandstein` was put there by a person saying "this is a picture of
    // the Wielandstein ruin". That assertion is stronger than a filename, which is one
    // photographer's shorthand: the files in a good castle category are called
    // `Bergfried von Süden.jpg`, `P1010023.jpg`, `Innenhof im Winter.jpg`, and re-running
    // `titleNamesPlace` over them would throw away nearly all of them — including every
    // picture of a DETAIL, which is precisely the second and third view a card wants.
    // Checking each member would leave the category route yielding what the File route
    // already yields, and there would be no reason to have written it.
    //
    // What protects us is that the check happens where the human assertion is: the category
    // must NAME THE PLACE. `Category:Burg Habsberg` on outing Burg Habsberg passes;
    // `Category:Naturschutzgebiet Schopflochberg` on outing Burg Littstein does not, and
    // neither does `Category:Blautopfhöhle` on Burg Blauenstein. Both of those are real tags
    // in the live data, and both would have delivered a plausible photograph of the wrong
    // thing. `cmtype=file` keeps this to the files directly in the category and does not
    // recurse into subcategories, where the subject drifts.
    //
    // STRICT `titleNamesPlace`, NOT THE SPELLING-TOLERANT `pointerNamesPlace`, here and in the
    // P373 loop below. A category is the route that fills two or three slots from ONE name
    // check, so a wrongly accepted category costs a whole card of wrong pictures where a wrongly
    // accepted file costs one. The tolerance was measured on single files only, and P373's own
    // documented near-miss (`Kobelhöhle` / `Köbelehöhle`, right and unprovable) shows the
    // category names are where two spellings of two things also live.
    const named = titleNamesPlace(category.replace(/^category:/i, ""), searchName(o.name, o.municipality));
    note(named);
    if (!named) continue;
    seenCategories.add(categoryKey(category));
    for (const title of await categoryFiles(db, category, force)) {
      out.push({ route: "category", title });
    }
  }

  // THE SAME CATEGORY, REACHED FROM THE `wikidata` TAG INSTEAD. P373 is Wikidata's
  // `Commons category`, and it is how the Category route above reaches the 243 outings that
  // carry a `wikidata` tag rather than the 55 that carry a `wikimedia_commons` one. The
  // assertion behind it is a person deciding that this ITEM's pictures live in that category,
  // which is one remove further from the object in the forest than a tag on the object — so
  // the category name is gated exactly as above, and the members are gated too. The second
  // half of that is the difference between the two loops; see the comment inside this one.
  //
  // It runs after the tagged category and before P18 because it is a weaker assertion than a
  // tag written onto this very object and a stronger one than a single illustrating image,
  // and because a category can fill more than one slot where P18 never can. `enough()` guards
  // it, unlike the two free loops above: this one costs a request per QID.
  //
  // The gate earns its keep here more than anywhere else in this file. A clustered anchor's
  // `wikidata` tag routinely names the notable thing beside it, and P373 then hands back a
  // category of that thing: outing `Streichelzoo` gets `Category:Killesbergturm`, outing
  // `Großvoliere / Sardischer Garten` gets `Category:Strafvollzugsmuseum Ludwigsburg`, outing
  // `Wichtel` gets `Category:Motorworld Region Stuttgart`. Twelve of the seventeen refusals in
  // the measured sample were that shape. The other five were right and unprovable —
  // `Kobelhöhle` / `Category:Köbelehöhle` is one spelling apart — and under ADR 0002 they go
  // with the rest, because nothing in a category name separates the two cases.
  for (const qid of pointers.qids) {
    if (enough()) break;
    const bare = await wikidataCommonsCategory(db, qid, force);
    if (!bare) continue;
    const named = titleNamesPlace(bare, searchName(o.name, o.municipality));
    note(named);
    if (!named) continue;
    const category = `Category:${bare}`;
    if (seenCategories.has(categoryKey(category))) continue;
    seenCategories.add(categoryKey(category));
    for (const title of await categoryFiles(db, category, force)) {
      // AND HERE, UNLIKE ABOVE, THE MEMBERS ARE CHECKED TOO — loosely, and for a reason that
      // is about what the two categories ASSERT rather than about wanting a second gate.
      //
      // `wikimedia_commons` is a mapper pointing at THIS OBJECT and saying "its pictures are
      // there", so membership is a statement about the subject and re-checking it would throw
      // away every detail shot. P373 is a Wikidata editor saying "this ITEM's pictures are
      // there", and the items this route actually reaches are overwhelmingly AREAS: nine of
      // the sixteen outings it filled in the first run are Naturschutzgebiete, because a
      // protected area gets a `wikidata` tag from the harvest and almost never a
      // `wikimedia_commons` one. Membership of `Category:Naturschutzgebiet Am Rank (Röhmsee)`
      // asserts that the photograph was taken INSIDE the reserve — which is precisely what a
      // geosearch hit asserts, and `photos.ts` says at length why that is necessary and
      // nowhere near sufficient. Ungated, this route put a buzzard and a falcon in flight on
      // `Am Rank (Röhmsee)`, a flood-retention dam under construction and a mistletoe on
      // `Bühler Tal und Unterer Bürg`, a mine adit on `Unteres Feuerbachtal`, and a ball court
      // on a different street on `Spielplatz am Naturfreundehaus`.
      //
      // `titleMentionsPlace` and not `titleNamesPlace`, because the file is still inside a
      // human-curated category and the strict rule would delete the detail views this route
      // exists for — `S18Wielandstein01.jpg` in `Category:Naturschutzgebiet Tobeltal mit
      // Mittagsfels und Wielandstein` fails it, and it is right. Measured over the 28 files
      // the ungated version stored: this drops seven, six of them one of the drifted subjects
      // above, and drops none that shows the place.
      //
      // What it still cannot do is tell a museum from the street outside it: `SCHAUWERK
      // Sindelfingen` keeps `File:Eschenbrünnlestraße Sindelfingen 04.jpg` on the strength of
      // the municipality alone, which is the exact false positive `titleNamesPlace` documents.
      // Subtracting the municipality's own words was measured and refused — it removes those
      // two and also removes two correct pictures of `Schönbuch-Westhang/Ammerbuch`, whose
      // municipality IS Ammerbuch.
      if (!titleMentionsPlace(title, searchName(o.name, o.municipality))) continue;

      // AND A BOUNDARY MAP IS NOT A PHOTOGRAPH. This is the one place in this stage where
      // run 85's failure could happen again: a reserve's Commons category very often holds
      // `Karte NSG Foo.png` or a `.svg` of its outline, and that file NAMES the place, so the
      // gate above waves it through. `wikipedia-geo`'s predicate is imported rather than
      // copied for the reason that repair exists — a rule that gets re-implemented drifts
      // from the rule, and three of that regex's alternatives once sat in the file as
      // backspace bytes while still looking right in an editor. It is not applied to the
      // tagged-category loop above: that route has run over the live corpus twice, its output
      // was reviewed, and widening a gate is a separate change from adding one.
      //
      // Its `karte` alternative is unanchored, so it also refuses a `Kartause`. That is a
      // real cost and it is the cheap direction to be wrong in: one lost picture of a
      // charterhouse against a relief map presented as a photograph of a nature reserve.
      if (NOT_A_PHOTOGRAPH.test(title)) continue;
      out.push({ route: "wdcategory", title });
    }
  }

  for (const qid of pointers.qids) {
    if (enough()) break;
    const file = await wikidataImage(db, qid, force);
    if (!file) continue;
    gatePointer("p18", `File:${file}`);
  }

  for (const article of pointers.articles) {
    if (enough()) break;
    const file = await articleImage(db, article, force);
    if (!file) continue;
    gatePointer("page", `File:${file}`);
  }

  // The refusal is named, so the run's summary is a breakdown of outings rather than a
  // residue. The caller only gets here with at least one pointer in hand, so an outing that
  // yields nothing did one of two different things: it pointed at somewhere else, or it
  // pointed at the right place and there was no file behind the pointer — an empty category,
  // an item with no P18, an article with no lead image. Both would otherwise read as silence.
  if (out.length === 0) {
    if (namedSomethingElse) stats.rejectedName++;
    else stats.pointerEmpty++;
  }
  return out;
}

/**
 * Does this ONE-FILE pointer name the place, allowing one vowel of difference in one long word?
 *
 * `titleNamesPlace` first, unchanged: `"exact"` is its yes. Then, and only for the `file`,
 * `p18` and `page` routes, a second chance that returns `"fuzzy"`. `null` is a refusal.
 * `titleNamesPlace` itself is NOT loosened — the geosearch and search stages measured their
 * false-positive rates against it, and a geosearch hit has no mapper behind it.
 *
 * WHY TOLERATE ANYTHING. A pointer is a person writing down this object's picture, and the
 * gate exists to catch the person naming the NEIGHBOUR (`Vetterhöhle` → a Blautopfhöhle
 * shaft). It was also refusing the person spelling the name differently from whoever named
 * the outing, which is a different thing:
 *
 *   Birtinle               File:ND_Birtenle_01.jpg      i/e   (seed DB, `file` route)
 *   Katherinenlindenturm   Katharinenlindenturm.jpg     e/a   (P18; the OUTING is misspelt)
 *
 * Umlauts and ß need no rule of their own: `normalizeName` folds ü→ue, ß→ss on both sides
 * before anything is compared, so `Tübingen` and `tuebingen` are already the same word.
 *
 * THE RULE. Every identifying word must still be in the title exactly as `titleNamesPlace`
 * wants it, except AT MOST ONE word, which may instead equal one whole title token with ONE
 * VOWEL SUBSTITUTED FOR ANOTHER, provided:
 *
 *   - the word is >= 7 characters and distinctive, and so is the token (`hasDistinctiveWord`),
 *     so head nouns and short names still match exactly;
 *   - the first four characters agree — `photos.ts`'s `MIN_ONSET_CHARS`, for its pair
 *     `Ehingen` / `Eningen`, one letter and sixty kilometres apart;
 *   - the last three characters agree, so an inflection is never read as a spelling;
 *   - the vowel sits at least two characters clear of a place-name head (`PLACE_NAME_HEADS`)
 *     wherever it occurs in the word, because `-berg`/`-burg` and `-ingen` are where two places
 *     differ, and a compound (`Altenburgweg`) carries the head away from the end.
 *
 * IT STARTED AS DAMERAU–LEVENSHTEIN 1 AND THE SEED DB KILLED THAT. Every outing name tested
 * against every OTHER outing's Commons filenames (5 229 names × 1 917 files) — the shape of a
 * mapper pointing at the neighbour — gave 112 cross-outing accepts under one-edit-on-a-
 * 7-char-distinctive-word with the onset rule. Every kind is refused by one clause above:
 *
 *   Im Höhlet              ← Wimsener Höhle, Falkensteiner Hoehle … one deletion onto a
 *                            generic word — 76 of the 112          token must be distinctive
 *   Römischer Gutshof      ← "… römischen Gutshof …"  (r/n)        last three must agree
 *   Mauerreste             ← Mauerrest Oberrommental  (deletion)   vowel only, last three
 *   Schloss Böblingen      ← Schloss Böbingen         (two towns)  vowel only
 *   Schloss Gomaringen     ← Grafeneck bei Gomadingen (two towns)  vowel only
 *   Burg Hornsberg         ← Burg Hornberg            (two castles) vowel only
 *   Olgahöhle              ← NSG Bei der Olgahöhe     (cave / hill) vowel only
 *   Wackelstein            ← Naturdenkmal Wackerstein               vowel only
 *   Kernenturm             ← Kernerturm               (n/r)         vowel only
 *   Waldspieplatz          ← Waldspielplatz Böblingen (outing typo) vowel only
 *
 * and the near-misses reasoned about rather than found: `Steinach` / `Steinbach` (an insertion,
 * and inside `-bach`), `Altenburg` / `Altenberg` (a vowel, but inside `-burg`), `Bissingen` /
 * `Bisingen` (deletion, onset). Under the final rule the same cross-check accepts NOTHING, and
 * over the real pointers it rescues exactly `Birtinle` (`Wilhelma` ← `Giraffe Wilhema
 * Stuttgart.JPG`, a right picture one deletion off, is the price).
 *
 * What it still cannot rule out is two distinct proper names one interior vowel apart where a
 * mapper pointed at the other one. No rule over two strings can; `acceptedFuzzy` counts these
 * so the rows get looked at rather than assumed.
 *
 * NOT RESCUED, and deliberately: `Freibad (Tübingen)` / `File:Freibad-tuebingen.jpg`. That is
 * not a spelling difference. `searchName` takes off the `(Tübingen)` qualifier, leaving
 * `Freibad`, a bare category word with nothing distinctive, and the file names the type and
 * the town — which is what every Freibad in Tübingen would be called.
 */
export function pointerNamesPlace(pointer: string, outingName: string): "exact" | "fuzzy" | null {
  if (titleNamesPlace(pointer, outingName)) return "exact";
  const words = identifyingWords(outingName);
  if (!hasDistinctiveWord(words)) return null;
  const title = normalizeName(pointer.replace(/^file:/i, "").replace(/\.[a-z0-9]+$/i, ""));
  const tokens = title.split(" ");
  let tolerated = 0;
  for (const w of words) {
    if (title.includes(w)) continue;
    if (w.length < MIN_FUZZY_CHARS || !hasDistinctiveWord([w])) return null;
    if (!tokens.some((t) => spellingVariant(w, t))) return null;
    if (++tolerated > 1) return null;
  }
  // `tolerated === 0` would mean every word matched exactly, which `titleNamesPlace` accepted
  // above; kept total so a future change to either function cannot turn it into a silent yes.
  return tolerated === 1 ? "fuzzy" : null;
}

/** Below this a word is too short for one vowel to be a spelling rather than another word. */
const MIN_FUZZY_CHARS = 7;

/** The `MIN_ONSET_CHARS` of `photos.ts`, for the same `Ehingen` / `Eningen` pair. */
const FUZZY_ONSET_CHARS = 4;

/** `römischer` / `römischen`, `Gutshof` / `Gutshofs`: an ending is grammar, not spelling. */
const FUZZY_TAIL_CHARS = 3;

/** How far clear of a place-name head the vowel must sit (`Altenb|u|rg`, `-ingen`). */
const HEAD_MARGIN_CHARS = 2;

/**
 * German place-name endings. A letter inside one of these, or just before it, is the
 * difference between two places (`Steinach` / `Steinbach`, `Altenburg` / `Altenberg`).
 */
const PLACE_NAME_HEADS = [
  "ingen", "hausen", "hofen", "heim", "bach", "ach", "berg", "burg", "dorf", "stein",
  "feld", "weiler", "wald", "tal", "see", "stetten", "stadt", "brunn", "wangen",
];

const VOWELS = new Set(["a", "e", "i", "o", "u", "y"]);

/** The same word but for one vowel swapped for another, away from both ends. */
function spellingVariant(word: string, token: string): boolean {
  if (word.length !== token.length || !hasDistinctiveWord([token])) return false;
  let at = -1;
  for (let i = 0; i < word.length; i++) {
    if (word[i] === token[i]) continue;
    if (at !== -1) return false;
    at = i;
  }
  if (at === -1 || !VOWELS.has(word[at]!) || !VOWELS.has(token[at]!)) return false;
  const tail = word.length - 1 - at;
  if (at < FUZZY_ONSET_CHARS || tail < FUZZY_TAIL_CHARS) return false;
  return !nearPlaceNameHead(word, at) && !nearPlaceNameHead(token, at);
}

/**
 * Whether `at` falls inside, or within `HEAD_MARGIN_CHARS` before, ANY occurrence of a place-name
 * head — not only one ending the word. `Altenb|u|rgweg` / `Altenbergweg` differ inside a `-burg`
 * that a compound has carried away from the end.
 */
function nearPlaceNameHead(word: string, at: number): boolean {
  for (const h of PLACE_NAME_HEADS) {
    for (let i = word.indexOf(h); i !== -1; i = word.indexOf(h, i + 1)) {
      if (at >= i - HEAD_MARGIN_CHARS && at < i + h.length) return true;
    }
  }
  return false;
}

/**
 * One category title as Commons itself would compare it — spaces and underscores are the same
 * character there and case is not significant after the namespace. Used only to stop the P373
 * route re-listing a category a `wikimedia_commons` tag already named, which is common: an
 * object that carries one identifier usually carries the other.
 */
const categoryKey = (title: string): string =>
  title.replace(/^category:/i, "").replace(/_/g, " ").trim().toLowerCase();

/** The files sitting directly in a Commons category, newest listing order, no subcategories. */
async function categoryFiles(db: Db, category: string, force: boolean): Promise<string[]> {
  const url =
    `${COMMONS_API}?action=query&list=categorymembers` +
    `&cmtitle=${encodeURIComponent(category)}&cmtype=file&cmlimit=${CATEGORY_FILES}` +
    `&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons ${res.status}`);
  const parsed = JSON.parse(res.body) as {
    query?: { categorymembers?: Array<{ title?: string }> };
  };
  return (parsed.query?.categorymembers ?? [])
    .map((m) => m.title)
    .filter((t): t is string => typeof t === "string" && /^file:/i.test(t));
}

/** The P18 of a Wikidata item, as a bare Commons filename. */
async function wikidataImage(db: Db, qid: string, force: boolean): Promise<string | null> {
  return firstStringClaim(db, qid, "P18", force);
}

/**
 * The Commons CATEGORY of a Wikidata item, as a bare category name with no namespace.
 *
 * P373 is a plain string (`"Burg Hohenurach"`, not `"Category:Burg Hohenurach"`), which is why
 * the caller adds the prefix rather than trusting the value. Wikidata's `commonswiki` sitelink
 * points at the same place and was measured beside this on the same 80 outings — it agreed on
 * all 24 hits and cost a second request, so only P373 is asked.
 */
async function wikidataCommonsCategory(
  db: Db,
  qid: string,
  force: boolean,
): Promise<string | null> {
  const bare = await firstStringClaim(db, qid, "P373", force);
  // A handful of items write the namespace into the string anyway. Strip it, or the caller
  // would ask Commons for `Category:Category:Foo`.
  return bare ? (bare.replace(/^category:/i, "").replace(/_/g, " ").trim() || null) : null;
}

/**
 * The first value of one string-valued claim on one item.
 *
 * `wbgetclaims` for a single property rather than `wbgetentities`: the full claim set of a
 * castle runs to a hundred kilobytes and every byte of it would sit in the fetch cache for
 * thirty days so that one filename could be read out of it.
 */
async function firstStringClaim(
  db: Db,
  qid: string,
  property: "P18" | "P373",
  force: boolean,
): Promise<string | null> {
  const url = `${WIKIDATA_API}?action=wbgetclaims&entity=${qid}&property=${property}&format=json`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`wikidata ${res.status}`);
  const parsed = JSON.parse(res.body) as {
    claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
  };
  const value = parsed.claims?.[property]?.[0]?.mainsnak?.datavalue?.value;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The lead image of a German Wikipedia article, as a bare Commons filename.
 *
 * `piprop=original` hands back an upload URL rather than a title, so it is parsed with
 * `commonsTitle` — the same parser the licence backfill uses on the same shape of URL. A
 * file German Wikipedia hosts ITSELF comes back under `/wikipedia/de/`, which that parser
 * does not recognise and should not: those are the files under a claim we cannot verify, and
 * declining them is the point (see the `Datei:` note in the Wikipedia stage).
 */
async function articleImage(db: Db, article: string, force: boolean): Promise<string | null> {
  const url =
    `${DEWIKI_API}?action=query&titles=${encodeURIComponent(article)}` +
    // `redirects=1` because a mapper writes the name that is on the sign and Wikipedia files
    // the article under the official one. Without it the redirect stub answers, carries no
    // pageimage, and the outing is booked as pointing nowhere when the picture was one hop
    // away.
    `&redirects=1&prop=pageimages&piprop=original&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`dewiki ${res.status}`);
  const parsed = JSON.parse(res.body) as {
    query?: { pages?: Array<{ original?: { source?: string } }> };
  };
  const source = parsed.query?.pages?.[0]?.original?.source;
  if (!source) return null;
  const title = commonsTitle(source);
  return title ? title.replace(/^file:/i, "") : null;
}
