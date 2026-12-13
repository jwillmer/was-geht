import type { Db } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { ENINGEN } from "../../lib/geo.ts";

const ENDPOINT = "https://query.wikidata.org/sparql";

/**
 * Wikidata classes worth harvesting, with what they mean to us.
 *
 * Cleaner than OSM (curated, deduplicated, and it carries a Wikipedia article and often a
 * freely licensed photograph) but far sparser. It is the corroborating source, not the
 * bulk one — and P18 is the first rung of the image ladder.
 */
export const WIKIDATA_CLASSES: ReadonlyArray<{
  qid: string;
  kind: string;
  anchor: boolean;
  payoff?: readonly string[];
}> = [
  { qid: "Q23413",   kind: "castle",      anchor: true, payoff: ["klettern", "aussicht"] }, // Burg
  { qid: "Q751876",  kind: "palace",      anchor: true, payoff: ["aussicht"] },             // Schloss
  { qid: "Q109607",  kind: "ruin",        anchor: true, payoff: ["klettern", "verstecken"] },
  { qid: "Q35509",   kind: "cave",        anchor: true, payoff: ["hoehle"] },
  { qid: "Q34038",   kind: "waterfall",   anchor: true, payoff: ["wasser"] },
  { qid: "Q1440300", kind: "obs_tower",   anchor: true, payoff: ["aussicht", "klettern"] }, // Aussichtsturm
  { qid: "Q820477",  kind: "mine",        anchor: true, payoff: ["hoehle"] },
  { qid: "Q43501",   kind: "zoo",         anchor: true, payoff: ["tiere"] },
  { qid: "Q194195",  kind: "theme_park",  anchor: true, payoff: ["rutschen"] },
  { qid: "Q167346",  kind: "botanic",     anchor: true },
  { qid: "Q44613",   kind: "monastery",   anchor: true },
  { qid: "Q23397",   kind: "lake",        anchor: true, payoff: ["wasser", "buddeln"] },
  { qid: "Q1435994", kind: "geotope",     anchor: true, payoff: ["klettern"] },             // Geotop
];

export type WikidataRow = {
  qid: string;
  name: string;
  lat: number;
  lon: number;
  image: string | null;
  article: string | null;
};

function sparql(qid: string, radiusKm: number): string {
  return `SELECT ?item ?itemLabel ?coord ?image ?article WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:center "Point(${ENINGEN.lon} ${ENINGEN.lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radiusKm}" .
  }
  ?item wdt:P31/wdt:P279* wd:${qid} .
  OPTIONAL { ?item wdt:P18 ?image }
  OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://de.wikipedia.org/> }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en" }
}`;
}

/** "Point(9.2522 48.4831)" -> { lat, lon }. Wikidata puts longitude first. */
function parsePoint(wkt: string): { lat: number; lon: number } | null {
  const m = /Point\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/.exec(wkt);
  if (!m?.[1] || !m[2]) return null;
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

type SparqlBinding = Record<string, { value: string } | undefined>;

export async function fetchClass(
  db: Db,
  qid: string,
  radiusKm: number,
  force = false,
): Promise<WikidataRow[]> {
  const url = `${ENDPOINT}?format=json&query=${encodeURIComponent(sparql(qid, radiusKm))}`;
  const res = await cachedFetch(db, url, {
    headers: { accept: "application/sparql-results+json" },
    timeoutMs: 120_000,
    retries: 2,
    ...(force ? { force } : {}),
  });
  if (res.status !== 200) {
    throw new Error(`wikidata ${res.status}: ${res.body.slice(0, 200)}`);
  }

  const parsed = JSON.parse(res.body) as { results?: { bindings?: SparqlBinding[] } };
  const rows: WikidataRow[] = [];
  const seen = new Set<string>();

  for (const b of parsed.results?.bindings ?? []) {
    const itemUri = b["item"]?.value;
    const coord = b["coord"]?.value;
    if (!itemUri || !coord) continue;

    const qidOut = itemUri.split("/").pop() ?? itemUri;
    if (seen.has(qidOut)) continue; // OPTIONALs can multiply rows
    seen.add(qidOut);

    const point = parsePoint(coord);
    if (!point) continue;

    rows.push({
      qid: qidOut,
      name: b["itemLabel"]?.value ?? qidOut,
      lat: point.lat,
      lon: point.lon,
      image: b["image"]?.value ?? null,
      article: b["article"]?.value ?? null,
    });
  }
  return rows;
}
