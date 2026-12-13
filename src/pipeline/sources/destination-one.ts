import type { Db } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { ENINGEN, haversineM, normalizeName } from "../../lib/geo.ts";

/**
 * destination.one — the open-data pool behind Toubiz, the tourism CMS most Baden-Württemberg
 * municipalities publish through.
 *
 * Anonymous, no key, no token. `experience=open-data` is the filter that restricts the answer
 * to records the contributing municipality has released under a Creative Commons licence,
 * and it is the only reason this source is usable at all: it is the one source in this
 * pipeline that states a licence and a photographer per FILE, which is what `rights = 'free'`
 * requires and what no open-web picture can offer. It does not always state them correctly —
 * see the credit gate below — but where it does, the credit is real.
 *
 *   https://meta.et4.de/rest.ashx/search/ET2014A.json/?experience=open-data&type=POI
 *     &latitude=48.4913&longitude=9.2564&distance=60000
 *
 * `distance` is METRES, not kilometres, and there is no unit in the parameter name to tell
 * you so — a 60 km query written as `distance=60` returns nothing and looks like a dead
 * source. `mein.toubiz.de/api/v1` is a DIFFERENT, `api_token`-gated customer API that answers
 * 401 to everything; it is not this and must not be reached for when something here fails.
 *
 * THREE THINGS ABOUT THE TRANSPORT, each of which cost somebody an hour to find out.
 *
 * `distance` IS ADVISORY, AND IT GETS WORSE THE FURTHER YOU ASK. At 60 km it looks almost
 * right — 170 of the 1 501 records come back beyond the radius, the furthest at 64.8 km — and
 * that near-miss is the trap, because it invites you to trust the parameter. Asked for 80 km
 * the same endpoint returns records out to 440 km with a MEDIAN of 164 km, and only 4 586 of
 * 40 000 inside the box. Trusting it there ingests the whole country, and then every name gate
 * in the pipeline is comparing German compound nouns nationwide. So `searchPois` computes the
 * distance itself and filters hard, and the caller never has to think about it.
 *
 * `calc_distance` on a record IS NOT THE DISTANCE FROM THE QUERY POINT. It disagrees with the
 * great-circle distance by more than 2 km on 707 of the 1 501 records. Whatever it measures,
 * it is not what we need; `haversineM` is.
 *
 * THE RESPONSE IS UTF-8, and says so: `Content-Type: text/html; charset=utf-8`, with the
 * bytes to match — `Grillstelle Hoheäcker` round-trips through `Response.text()` intact and
 * decoding the same bytes as latin-1 is what produces `Grillstelle HoheÃ¤cker`. This is
 * written down because the mangled form is the failure you would expect from a German
 * municipal API and it is very tempting to "fix" a decode that is already correct; a name
 * mangled that way then fails every downstream name gate silently.
 *
 * WHAT IT IS GOOD FOR, measured over the whole 60 km pool on 2026-09-01 (1 501 POI records):
 *
 *   1 501 records   13% survive the category whitelist as a place worth a drive
 *   1 967 images    1 923 with a licence and a credit, 1 851 whose credit is a real name
 *     983 teasers   descriptive prose, CC-BY or CC-BY-SA, 18% of it machine-translated
 *
 * WHAT IT IS NOT GOOD FOR. It is a tourism marketing pool, so the other 65% is car parks
 * (144), cafés and wine bars (69), farm shops (57), railway stations (42), e-bike charging
 * points and hire (34), town halls (23) — plus a category of thing OSM has no equivalent of
 * at all: the PRODUCT. "APP Stadtführungen Sigmaringen", "Geheimnisse von Sigmaringen IV",
 * "Die DonauFelsenLäufe", "Exkursion: Der Plessenteich" are guided tours, apps and events
 * sold by a tourist office, filed as POIs at the town-hall coordinate, and illustrated with
 * photographs of the landmark they are sold beside. Nine of them share one point in
 * Sigmaringen. That is why admission here is a WHITELIST of categories rather than a
 * blacklist of noise: the noise is open-ended and the places are not.
 */

const ENDPOINT = "https://meta.et4.de/rest.ashx/search/ET2014A.json/";

/** The API's own page ceiling; asking for more silently returns this many. */
const PAGE_SIZE = 250;

/** Politeness between uncached pages. Seven requests cover the whole pool. */
const POLITE_GAP_MS = 1_100;

/** Runaway guard: the pool is ~1 500 records and `overallcount` is what actually stops us. */
const MAX_PAGES = 40;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Categories we accept, and what our taxonomy calls them.
 *
 * This is the extension point, the same way `taxonomy.ts` is for OpenStreetMap: adding a kind
 * of place is a row here, not code. Three things make it messier than the OSM table and all
 * three are properties of the upstream rather than of this file.
 *
 * FIRST, the vocabulary is open and bilingual. 331 distinct category strings appear across
 * 1 501 records, with English and German names for the same thing side by side ("Cave" and
 * "Höhle", "Playground" and "Spielplatz", "Campfire site" and "Grillplatz") because each
 * contributing municipality supplies its own. Both spellings are listed; there is no
 * canonical form to map to.
 *
 * SECOND, a category asserts less than an OSM tag does. `Viewpoint` is 94 records and holds
 * "Aussichtspunkt Teufelsloch" alongside "Aussichtsbank Leisabühl", "Bank Ettenfeld" and
 * three "Selfie-Point"s. `Historical Site` is 91 and is mostly parish churches. Neither is
 * here. What IS here is the set of categories where the category NAME is the claim — a cave
 * is a cave, a Grillstelle is a Grillstelle — which is the same standard `ANCHORS` applies to
 * an OSM selector.
 *
 * THIRD, `anchor` is deliberately narrower than the OSM equivalent. `viewpoint`, `spring`,
 * `peak`, `shelter` and `park` are SUPPORTING in our taxonomy — nobody drives to a bench —
 * and supporting POIs are only ever useful when `nearby` finds them beside a real anchor,
 * which it does with its own Overpass query and not from this table. Harvesting them here
 * would write rows nothing ever reads. They are therefore absent rather than present with
 * `anchor: false`.
 */
export const POOL_CATEGORY_KIND: ReadonlyMap<string, string> = new Map(
  Object.entries({
    // Grill sites are the single best thing in this pool: 31 records, almost all of them
    // "Grillstelle <hill>" on the Alb, reachable on foot only, and exactly the unpromoted
    // kind of place the project exists for. OSM has many of them and not these.
    "Campfire site": "bbq",
    Grillplatz: "bbq",
    Grillstelle: "bbq",

    Cave: "cave",
    Höhle: "cave",
    Waterfall: "waterfall",
    Wasserfall: "waterfall",
    Gorge: "gorge",
    Schlucht: "gorge",

    // A tower is a destination; the "Aussichtspunkt/-türme" bucket mixes the two and is left
    // out for that reason — see the viewpoint note above.
    "Lookout Tower": "obs_tower",
    Aussichtsturm: "obs_tower",

    Stronghold: "castle",
    Castle: "castle",
    Burg: "castle",
    Schloss: "castle",
    "Burgen/Schlösser": "castle",
    "Burgen & Schlösser": "castle",

    Mine: "mine",
    Bergwerk: "mine",
    "Archäologische Stätte": "archaeology",

    Playground: "playground",
    Spielplatz: "playground",
    Spielplätze: "playground",
    Kinderspielplätze: "playground",
    "Besondere Spielplätze": "playground",

    "Outdoor Swimming Pool": "swimming",
    Freibad: "swimming",
    Freibäder: "swimming",
    Badesee: "swimming",

    "Zoo / Wildlife Park": "zoo",
    Wildpark: "zoo",
    Tierpark: "zoo",

    "High Ropes Course": "climb_park",
    Hochseilgarten: "climb_park",
    Kletterwald: "climb_park",

    "Miniature Golf": "minigolf",
    Minigolf: "minigolf",
    "Bike Park": "bike_park",
    "Skate Park": "skate",
    "Leisure Park": "theme_park",
    Rodeln: "toboggan",
    "Kneipp Therapy": "kneipp",
    Kneippanlage: "kneipp",

    // Indoors, and the one kind of place a wet Saturday makes better — the same argument
    // `ANCHORS` makes for `tourism=museum`, and the same absence of a payoff: looking at
    // vitrines is looking, and `look_at_only` is the honest label until something says
    // otherwise.
    Museum: "museum",
    Museen: "museum",
    Spezialmuseum: "museum",
    "Historisches Museum": "museum",
    "Museen/Sammlungen": "museum",

    // Large and often better as context than as a destination — exactly what the OSM
    // `nature_res` selector's own note says — but a named Naturschutzgebiet in this pool
    // comes with a description of what is actually there, which is the part OSM lacks.
    "Nature Reserve": "nature_res",
    Naturschutzgebiet: "nature_res",
    Naturpark: "nature_res",
    Naturerlebnisraum: "nature_res",

    Geotope: "geotope",
    Geotop: "geotope",
    "Natural Monument": "geotope",
    Naturdenkmal: "geotope",
  }),
);

/**
 * Anchor kinds, by our own taxonomy.
 *
 * Everything admitted above is an anchor, and that is a consequence of the whitelist rather
 * than a separate decision: a category that does not describe somewhere a family would set
 * out for on purpose is not in the map. The set is written out so a later addition has to
 * answer the question explicitly instead of inheriting the answer.
 */
export const POOL_ANCHOR_KINDS: ReadonlySet<string> = new Set(POOL_CATEGORY_KIND.values());

/**
 * Image hosts destination.one serves media from, verified by hand on 2026-09-01.
 *
 * The same argument as `isWikimediaHosted` in the clustering promotion: a URL from an
 * unexpected host is refused rather than stored, because a `rights = 'free'` row is a claim
 * that we know where the file is and under what terms. All three answer over HTTPS — the
 * pool spells `img.oastatic.com` as `http://` and 301s to `https://` — so the scheme is
 * upgraded on the way in rather than storing a link the browser will block as mixed content.
 */
const IMAGE_HOSTS: ReadonlySet<string> = new Set([
  "img.oastatic.com",
  "dam.destination.one",
  "data.bayerncloud.digital",
]);

/** Media roles that are photographs of the place. `socialmedia` and `booking` are neither. */
const PHOTO_RELS: ReadonlySet<string> = new Set(["default", "imagegallery"]);

/**
 * Credits that are not a photographer, and the reason both refusals are the same refusal.
 *
 * The pool's promise is a licence and a named author on every medium, and on 1 851 of its
 * 1 923 credited images that is exactly what arrives. On the other 72 the field holds
 * something else, and storing those as `rights = 'free'` would put a claim in the database
 * that we cannot stand behind — which is the whole thing migration 0008 exists to prevent.
 *
 * A STOCK LIBRARY, 51 rows: "Pixabay, Pixabay", "Adobe Stock, Adobe Stock", "Shutterstock
 * 132711494, Stadt Sigmaringen". The last one is the alarming shape — a municipality has
 * published a LICENSED stock photograph, complete with its Shutterstock asset number, under a
 * CC-BY-SA declaration it has no authority to make. We cannot tell from here which of the 51
 * are a genuine free-stock image mislabelled and which are somebody else's copyright, and
 * under ADR 0002 a rule that cannot tell two cases apart declines both. It also disposes of
 * the milder complaint on its own: "Pixabay" in the author column is the name of a warehouse
 * standing where a photographer's name belongs, which 0008 calls out by name.
 *
 * LICENCE TEXT THAT LEAKED INTO THE CREDIT, 21 rows: `license` is `CC-BY` and `source` begins
 * "-SA 4.0 Ulm/Neu-Ulm Touristik GmbH, Johannes Gloeggler". One field has been split across
 * two, so BOTH are wrong — the real licence is CC-BY-SA 4.0 and the real author is buried
 * after it. A human can see that; a rule that reassembled it would be guessing at where the
 * licence stops and the name starts, and it would write a licence the record does not state.
 * Declining costs 21 photographs and keeps the column honest.
 */
const STOCK_LIBRARY =
  /\b(shutterstock|adobe ?stock|istock|getty|fotolia|depositphotos|pixabay|unsplash|pexels|envato|dreamstime|123rf)\b/i;

/** A credit that opens with the tail of a licence identifier, or is one. */
const CREDIT_IS_LICENCE_TEXT = /^\s*[-–—]?\s*(sa|nd|nc|by)\b|^\s*cc[-\s]/i;

/** Is this `source` value a person or an organisation we can put under a photograph? */
export const isNamedAuthor = (credit: string): boolean =>
  !STOCK_LIBRARY.test(credit) && !CREDIT_IS_LICENCE_TEXT.test(credit);

/**
 * The shortest thing that can be a description.
 *
 * 23 of the pool's teasers are under twenty characters, and the failure is not that they are
 * terse — it is that several are a single punctuation mark. "playground Salmendingen" ships
 * the text "-", which reached a card as its whole description before this gate existed. A
 * summary has to contain letters and enough of them to say something; NULL is the correct
 * value for the rest (ADR 0002) and reads honestly in the app, where "-" reads as a bug.
 */
const MIN_TEXT_CHARS = 20;
const hasWords = (s: string): boolean => /\p{L}/u.test(s);

export type PoolImage = {
  /** destination.one's own id for the file — stable, and the identity we dedupe on. */
  id: string;
  url: string;
  /** Never null: an image whose photographer is unnamed is refused, not stored blank. */
  author: string;
  licence: string;
  caption: string | null;
};

export type PoolRecord = {
  globalId: string;
  title: string;
  lat: number;
  lon: number;
  /** Great-circle metres from Eningen, computed here — see the `distance` note at the top. */
  distanceM: number;
  /** Our taxonomy kinds, from the whitelist above. Non-empty by construction. */
  kinds: string[];
  categories: string[];
  city: string | null;
  web: string | null;
  /** Whoever the pool names as the author of the RECORD, for the text's attribution. */
  author: string | null;
  licence: string | null;
  /** Where the record itself came from, e.g. "opentourism.net". */
  sourceName: string | null;
  text: string | null;
  images: PoolImage[];
};

type RawMedia = {
  rel?: string;
  url?: string;
  type?: string;
  source?: string;
  license?: string;
  id?: string;
  value?: string;
};

type RawItem = {
  global_id?: string;
  title?: string;
  type?: string;
  categories?: string[];
  texts?: Array<{ rel?: string; type?: string; value?: string }>;
  city?: string;
  web?: string;
  geo?: { main?: { latitude?: number | null; longitude?: number | null } };
  media_objects?: RawMedia[];
  attributes?: Array<{ key?: string; value?: string }>;
  addresses?: Array<{ rel?: string; name?: string }>;
  source?: { value?: string };
};

/** `http://img.oastatic.com/...` -> `https://...`, or null when the host is not one of ours. */
export function normalizeImageUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (!IMAGE_HOSTS.has(parsed.hostname)) return null;
  if (parsed.protocol === "http:") parsed.protocol = "https:";
  else if (parsed.protocol !== "https:") return null;
  return parsed.toString();
}

/**
 * The photographs on a record we may actually publish.
 *
 * Three refusals, and the first two are the whole reason this source is worth having: a row
 * written here claims `rights = 'free'`, which under migration 0008 means a real licence and
 * a real named author. The pool supplies both on 1 923 of its 1 967 images. The other 44 have
 * an empty `source`, and an unattributable photograph is declined rather than stored with a
 * blank credit or the name of the warehouse — that substitution is what migration 0008 calls
 * out by name as how the last mess was made.
 *
 * The licence is stored verbatim and no licence value is refused. Across the pool: CC-BY-SA
 * 1 859, CC-BY 63, CC-BY-ND 35, CC0 10. CC-BY-ND is the one worth a sentence, because "no
 * derivatives" sounds like a problem and here is not one: we store the publisher's own URL and
 * the card displays that file unchanged with its credit line. Nothing in this pipeline resizes,
 * crops or re-hosts a destination.one image — the URL rewriting that happens elsewhere is
 * `photos:licences` swapping a Commons `Special:FilePath` for a rendered thumbnail. That stage
 * selects `rights = 'free' AND (licence IS NULL OR author IS NULL)` and a row written here has
 * both, so it is invisible to it; `photos:repair` and `photos:dedupe` both scope themselves to
 * `tier = 'wikimedia'` and cannot see it either. If a future stage ever wants to transform a
 * stored image, ND is the licence that has to be checked first.
 */
export function imagesOf(item: RawItem): PoolImage[] {
  const out: PoolImage[] = [];
  const seen = new Set<string>();
  for (const m of item.media_objects ?? []) {
    if (!PHOTO_RELS.has(m.rel ?? "")) continue;
    if (!(m.type ?? "").startsWith("image/")) continue;
    const licence = m.license?.trim();
    const author = m.source?.trim();
    if (!licence || !author) continue;
    if (!isNamedAuthor(author)) continue;
    const url = m.url ? normalizeImageUrl(m.url) : null;
    if (!url) continue;
    const id = m.id?.trim() || url;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, url, author, licence, caption: m.value?.trim() || null });
  }
  return out;
}

/**
 * The record's description, as plain text.
 *
 * `teaser` before `details`, which is the opposite of "take the most information". A teaser
 * is one to three sentences saying what the place is — "Grillstelle inmitten der Natur. Nur
 * zu Fuß erreichbar." — and `details` is the same municipality's full page, which runs to
 * opening times, ticket prices and directions and is the marketing copy. A card wants the
 * first. `text/plain` is asked for by `rel` and `type` together because every text appears
 * twice, once as HTML.
 *
 * Note what is NOT done here: no language check. 68 of the 371 admitted records with text are
 * in English rather than German, all but a handful from two municipalities that publish
 * machine translations ("water playground Hörschwag"). Guessing the language of a two-word
 * German place name is not a rule that can tell its two cases apart, so nothing is refused on
 * it; the harvest counts them instead so the size of the wart is visible.
 */
export function textOf(item: RawItem): string | null {
  const pick = (rel: string): string | null => {
    const t = item.texts?.find((x) => x.rel === rel && x.type === "text/plain");
    const v = t?.value?.replace(/\s+/g, " ").trim();
    return v && v.length >= MIN_TEXT_CHARS && hasWords(v) ? v : null;
  };
  return pick("teaser") ?? pick("details");
}

const addressNamed = (item: RawItem, rel: string): string | null =>
  item.addresses?.find((a) => a.rel === rel)?.name?.trim() || null;

const attributeNamed = (item: RawItem, key: string): string | null =>
  item.attributes?.find((a) => a.key === key)?.value?.trim() || null;

/** One raw item, or null when it is not a place we recognise or has no usable position. */
export function toRecord(item: RawItem): PoolRecord | null {
  const globalId = item.global_id?.trim();
  const title = item.title?.trim();
  const lat = item.geo?.main?.latitude;
  const lon = item.geo?.main?.longitude;
  if (!globalId || !title) return null;
  if (typeof lat !== "number" || typeof lon !== "number") return null;

  const categories = item.categories ?? [];
  const kinds = [...new Set(categories.flatMap((c) => POOL_CATEGORY_KIND.get(c) ?? []))];
  if (kinds.length === 0) return null;

  return {
    globalId,
    title,
    lat,
    lon,
    distanceM: Math.round(haversineM(ENINGEN, { lat, lon })),
    kinds,
    categories,
    city: item.city?.trim() || null,
    web: item.web?.trim() || null,
    author: addressNamed(item, "author"),
    licence: attributeNamed(item, "license"),
    sourceName: item.source?.value?.trim() || null,
    text: textOf(item),
    images: imagesOf(item),
  };
}

/**
 * The pool identity of a record, for the duplicate the pool itself contains.
 *
 * 252 of the 1 501 titles appear more than once, because several channels contribute the same
 * municipality's data and each copy gets its own `global_id`. They are not near-duplicates to
 * be resolved by distance — they are the same record, at the same coordinate, so name plus
 * position is exact rather than fuzzy. Deduping on `global_id` alone would write both, and
 * `upsertPoi` would keep both because its key is `(source_kind, external_id)`.
 */
export const poolKey = (r: PoolRecord): string =>
  `${normalizeName(r.title)}@${r.lat.toFixed(5)},${r.lon.toFixed(5)}`;

/**
 * Fold two copies of one record into one, taking the union of what they carry.
 *
 * The identity is the SMALLEST `global_id`, and picking it by content instead is a bug that
 * has already happened here. The first version kept whichever copy had more images, which
 * makes the winner depend on what the credit gate throws away — so tightening that gate moved
 * the identity to a different `global_id`, `upsertPoi` (keyed on `(source_kind, external_id)`)
 * wrote a NEW row, and the old one sat in `poi` forever holding the ungated images, still the
 * anchor of its outing and still feeding them onto a card. A stable id and a merged payload
 * means re-running with different gates rewrites the SAME row, which is what makes a harvest
 * idempotent in the way the rest of this pipeline assumes.
 */
export function mergeCopies(a: PoolRecord, b: PoolRecord): PoolRecord {
  const [keep, other] = a.globalId <= b.globalId ? [a, b] : [b, a];
  const images = [...keep.images];
  const seen = new Set(images.map((i) => i.id));
  for (const img of other.images) {
    if (!seen.has(img.id)) {
      seen.add(img.id);
      images.push(img);
    }
  }
  return {
    ...keep,
    images,
    text: keep.text ?? other.text,
    author: keep.author ?? other.author,
    licence: keep.licence ?? other.licence,
    web: keep.web ?? other.web,
    city: keep.city ?? other.city,
    categories: [...new Set([...keep.categories, ...other.categories])],
    kinds: [...new Set([...keep.kinds, ...other.kinds])],
  };
}

export type SearchStats = {
  pages: number;
  overallCount: number;
  returned: number;
  /** Places the API sent that lie outside the radius it was asked for, and were dropped. */
  beyondRadius: number;
};

/**
 * Every open-data POI within `radiusM` of Eningen, deduplicated against the pool's own copies.
 *
 * Records that map to no kind we recognise are dropped HERE rather than by the caller, so the
 * count the stage reports is places rather than rows — and so the whitelist is applied in one
 * place. `stats.returned` is the raw item count for the same reason: the ratio between the two
 * is the honest measure of how much of a tourism pool is a family outing.
 */
export async function searchPois(
  db: Db,
  opts: { radiusM: number; force?: boolean },
): Promise<{ records: PoolRecord[]; stats: SearchStats }> {
  const records = new Map<string, PoolRecord>();
  const stats: SearchStats = { pages: 0, overallCount: 0, returned: 0, beyondRadius: 0 };

  for (let offset = 0, page = 0; page < MAX_PAGES; page++) {
    const url =
      `${ENDPOINT}?experience=open-data&type=POI&limit=${PAGE_SIZE}&offset=${offset}` +
      `&latitude=${ENINGEN.lat}&longitude=${ENINGEN.lon}&distance=${Math.round(opts.radiusM)}`;
    const res = await cachedFetch(db, url, {
      headers: { accept: "application/json" },
      timeoutMs: 60_000,
      ...(opts.force ? { force: true } : {}),
    });
    if (res.status !== 200) {
      throw new Error(`destination.one ${res.status}: ${res.body.slice(0, 200)}`);
    }
    if (!res.cached) await sleep(POLITE_GAP_MS);

    const parsed = JSON.parse(res.body) as { overallcount?: number; items?: RawItem[] };
    const items = parsed.items ?? [];
    stats.pages++;
    stats.overallCount = parsed.overallcount ?? stats.overallCount;
    stats.returned += items.length;

    for (const item of items) {
      const record = toRecord(item);
      if (!record) continue;
      if (record.distanceM > opts.radiusM) {
        stats.beyondRadius++;
        continue;
      }
      const key = poolKey(record);
      const held = records.get(key);
      records.set(key, held ? mergeCopies(held, record) : record);
    }

    if (items.length === 0) break;
    offset += items.length;
    if (stats.overallCount > 0 && offset >= stats.overallCount) break;
  }

  return { records: [...records.values()], stats };
}

/**
 * A stable, addressable url for one record.
 *
 * The pool publishes no per-record web page of its own, so this is the API call that returns
 * exactly this item. It is what `source_ref.url` records and what an exclusion keys on, so it
 * has to be derivable from the record alone and never change — hence `global_id`, which is
 * stable across channels, rather than the per-channel `id`.
 */
export const itemUrl = (globalId: string): string =>
  `https://meta.et4.de/rest.ashx/detail/ET2014A.json/?experience=open-data&id=${globalId}`;
