import { createHash } from "node:crypto";

import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { TEXT_MODEL, cloudStats, cloudUsable, generate, ollamaAvailable } from "../../lib/ollama.ts";
import { addSourceRef } from "../poi-repo.ts";
import { finishRun, startRun } from "../run.ts";
import { COMPRESS_SYSTEM, compressExtract, compressPrompt } from "./summarise.ts";

/**
 * Descriptions from the Landesamt für Denkmalpflege, asked BY COORDINATE.
 *
 * Every other route into German heritage text goes through a name, and a German compound
 * place name matches hundreds of different places: `Hohler Stein` is a cave here and a cave
 * in the Taunus, `Grüner Turm` is in Böblingen and in Ravensburg. The whole reason this
 * source is worth having is that it is not asked a name at all. A WMS `GetFeatureInfo` is a
 * point query: it hands back the monument records whose polygon CONTAINS the pixel we asked
 * about, so there is no matching step to get wrong and no wrong-place risk of that kind.
 *
 * What replaces it is a different risk, and the gates below are all about that one: a
 * polygon can be a whole Gesamtanlage, an Altstadt, or 98 km² of Truppenübungsplatz, and its
 * prose then describes the DISTRICT rather than the place we are standing on. See
 * `MAX_AREA_HA` and `MAX_SOURCE_CHARS`.
 *
 * Licence, verbatim from the service's own AccessConstraints: "Datenlizenz Deutschland -
 * Namensnennung - Version 2.0", attribution "Landesamt für Denkmalpflege im
 * Regierungspräsidium Stuttgart, www.denkmalpflege-bw.de". Free to use with attribution,
 * which is recorded on every row this stage writes.
 *
 * One caveat the data states about itself and which is therefore recorded rather than
 * hidden: it is "eine inoffizielle Version der Liste" and "für Planungszwecke nicht
 * geeignet". For telling a family what is in the wood that is entirely fine; it would not be
 * fine as a legal source, and nothing here treats it as one.
 */

export const DENKMAL_LICENCE = "dl-de/by-2-0";
export const DENKMAL_ATTRIBUTION =
  "dl-de/by-2-0: Landesamt für Denkmalpflege im Regierungspräsidium Stuttgart, " +
  "www.denkmalpflege-bw.de";
export const DENKMAL_SOURCE_KIND = "denkmalpflege-bw";

const OWS = "https://owsproxy.lgl-bw.de/owsproxy/ows";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One request a second to one host, which is the whole of the politeness this needs. */
const POLITE_GAP_MS = 1_100;

/**
 * A browser User-Agent. This is an OGC endpoint behind a state geoportal rather than a
 * documented API, and it has no robots.txt at all (404) because it is not a crawlable site.
 */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/131.0.0.0 Safari/537.36";

/**
 * The two services and the layers worth asking, one request each.
 *
 * They answer differently and both are wanted. `bau` (Bau- und Kunstdenkmalpflege) returns
 * building prose; `arch` (archaeology) returns earthworks — ramparts, ditches, burial
 * mounds, spur castles — which is the half a six-year-old can actually walk into.
 */
export const SERVICES = [
  {
    name: "bau",
    service: "WMS_LAD_Kulturdenkmale_Bau_Kunstdenkmalpflege",
    layers: "v_bau_kunstdenkmalpflege_kulturdenkmale,v_bau_kunstdenkmalpflege_gesamtanlagen",
  },
  {
    name: "arch",
    service: "WMS_LAD_Archaeologische_Kulturdenkmale_BW",
    layers: "v_archaeologie_kulturdenkmale,v_archaeologie_grabungsschutzgebiete",
  },
] as const;

/**
 * Half-width of the query box, in degrees. ~55 m, so one of the 101 pixels is ~1.1 m.
 *
 * This is not a search radius and there is no tolerance to tune. WMS answers about the pixel
 * at `I`/`J`, so a box this small makes the request a point-in-polygon test on the outing's
 * own coordinate. Widening it would only blur which pixel is meant.
 */
const SPAN_DEG = 0.0005;

/**
 * Above this the polygon is a district, not a place, and its prose says so.
 *
 * Measured over 60 published outings, 40 returned records. Every record that was genuinely
 * about the outing was 11.6 ha or smaller; every record about something else was 15.1 ha or
 * larger, and there was nothing in between. The large ones are the failure this threshold
 * exists for and they are worth naming, because each looked perfectly plausible: outing
 * `Burg Stein` got 159.6 ha of "Paläolithische Freilandstationen" covering the whole right
 * bank of the Neckar in Stuttgart, `Gustav-Jakob-Höhle` got the 2 123 ha Heidengraben
 * plateau, and `Turm Lenné` got 9 798 ha — the entire Truppenübungsplatz Münsingen.
 *
 * The gap is wide enough that the exact number does not matter much; 12 sits in the middle
 * of it.
 */
const MAX_AREA_HA = 12;

/**
 * Above this the record is an INVENTORY of a complex, not a description of a place.
 *
 * Past roughly this length the text stops being prose and becomes a component list —
 * "Kloster, bestehend aus: - Fruchtkasten (Nr. 2 und 3) [§ 2], zweigeschossiges Gebäude mit
 * Walmdach…" — running to five thousand characters. Two separate reasons to decline it,
 * either of which would be enough:
 *
 *  - Compressing an inventory to two sentences means CHOOSING which components matter, and
 *    that is judgement rather than compression. ADR 0002 allows grounded rewriting and
 *    forbids the model deciding what is true, and this crosses the line.
 *  - A complex is exactly where the polygon reaches past the outing. All three records in
 *    the sample that described the wrong subject while passing the area gate were over
 *    2 000 characters: `Daimlerturm` got 6 292 characters about the Kurpark Bad Cannstatt it
 *    stands in, `Killesbergturm` 2 711 about the 1993 garden show, and `Turmuhrenarchiv`
 *    2 113 about the air-raid bunker at the same address.
 *
 * Under the cap the sample was 11 records for 11 outings, all about the outing itself, all
 * readable: measured precision 11/11. Over it, 8 correct records are declined along with the
 * 3 wrong ones. That is the trade ADR 0002 asks for when a rule cannot tell two cases apart.
 */
const MAX_SOURCE_CHARS = 1500;

/**
 * The longest thing that may reach a card, AFTER compression has had its turn.
 *
 * `compressExtract` targets 260 characters and hands the original back untouched whenever
 * the local model declines — and the model declining is not the rare case it looks like.
 * `ollamaAvailable` only asks whether the server answers; it cannot see that another client
 * has a different model resident, which makes every call swap a twelve-gigabyte model in and
 * out and pushes some of them past their timeout. On the first live run that put a
 * 1 302-character genealogy of the Grafen von Werdenberg on the `Schloss Sigmaringen` card,
 * with nothing in the output saying compression had not happened.
 *
 * So there is a ceiling on what is stored, not only on what is fetched. Over it the outing
 * keeps its NULL and the next run picks it up again — the record is still there, the fetch is
 * cached, and a run made when the model is free will compress it and store it. Leaving the
 * field null until it can be said in two sentences is the correct value (ADR 0002), and it
 * is also the only version of this that is self-healing.
 *
 * Generous rather than tight at 260: a record already short enough to read on a phone does
 * not need a model's permission to be stored.
 */
const MAX_STORED_CHARS = 600;

/**
 * Below this the record is a bare designation, not a description.
 *
 * The archaeology layer often answers with nothing but a name — "Heidengraben - Oppidum der
 * Spätlatènezeit", "Kloster zum Heiligen Grab mit zugehörigem Maierhof und Klostermühle".
 * True, and not a summary: the card already shows the outing's name.
 */
const MIN_SOURCE_CHARS = 120;

/**
 * The register's own closing formula, which says nothing about the place.
 *
 * "Nähere Erkenntnisse zur Bau- und Nutzungsgeschichte könnten weitere, im Boden zu
 * erwartende Funde und Befunde ermöglichen" is a standing note that digging here might teach
 * an archaeologist something. It closed 2 of the 40 records in the first sample. Ollama drops
 * it whenever it compresses, so this is only visible on a record short enough to be stored as
 * it stands — and then it is the last thing on the card. Removed as a fixed string, before
 * the length gates, so it cannot be what pushes a record over one.
 *
 * THE MIDDLE NOUN VARIES and the tail does not. Counted across all 317 distinct records in
 * `fetch_cache` on 2026-09-01: `Bau- und Nutzungsgeschichte` 13, `Datierung und
 * Siedlungsgeschichte` 3, `Siedlungsgeschichte` 2, `Nutzungsgeschichte` 2 — 19 distinct
 * records, and every one of them ends "…könnten weitere, im Boden zu erwartende Funde und
 * Befunde ermöglichen." So the wildcard sits in the MIDDLE and the invariant tail is matched
 * literally, rather than the other way round: a bare `zur [^.]*\.$` would also eat a real
 * closing sentence that merely opens the same way, and there is no reason to take that risk
 * for a formula this fixed.
 *
 * WHAT WIDENING IT CHANGED, measured before it was done: 7 more records lose their trailer,
 * and **zero** cross a length gate in either direction — not `MIN_SOURCE_CHARS`, not
 * `MAX_SOURCE_CHARS`, not `MAX_STORED_CHARS`. `readableInfo` runs at WRITE time, so no
 * already-stored summary is rewritten either; the one stored row carrying the old trailer
 * (outing 314) keeps it, because it is no longer a contentless stub and nothing will revisit
 * it. This was a strictly additive change to what future runs store.
 */
const REGISTER_BOILERPLATE =
  /\s*N[äa]here Erkenntnisse zur [^.]*k[öo]nnten weitere, im Boden zu erwartende Funde und Befunde erm[öo]glichen\.\s*$/;

type Feature = {
  /** Which of the two services answered, kept so a stored row says where it came from. */
  service: string;
  url: string;
  objektid: string;
  info: string;
  areaHa: number;
};

export type DenkmalStats = {
  considered: number;
  queried: number;
  noRecord: number;
  rejectedArea: number;
  rejectedLength: number;
  tooLongToStore: number;
  summaries: number;
  compressedLocally: number;
  failed: number;
};

export async function harvestHeritageText(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<DenkmalStats> {
  const stats: DenkmalStats = {
    considered: 0,
    queried: 0,
    noRecord: 0,
    rejectedArea: 0,
    rejectedLength: 0,
    tooLongToStore: 0,
    summaries: 0,
    compressedLocally: 0,
    failed: 0,
  };

  const runId = startRun(db, "denkmal");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;
  const canCompress = await ollamaAvailable();
  if (!canCompress) {
    process.stdout.write("  ollama unavailable — records will be stored uncompressed\n");
  }

  try {
    // Only outings this stage could actually help, and `--force` does NOT widen it.
    //
    // This register is the fallback, not the first choice: Wikipedia's opening paragraph is
    // written for a reader and the monument register's is written for a conservation
    // officer. So `summary IS NULL` is unconditional here, and `--force` means only what it
    // means everywhere else in this pipeline — refetch rather than read the thirty-day
    // cache. A `--force` that also relaxed this clause would quietly replace every
    // Wikipedia summary in range with a worse one, and there would be nothing in the output
    // saying so.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.lat, o.lon, o.field_layers
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            AND o.summary IS NULL
          ORDER BY o.endorsement DESC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Array<{
      id: number;
      name: string;
      lat: number;
      lon: number;
      field_layers: string;
    }>;

    stats.considered = rows.length;

    for (const outing of rows) {
      // The family's own answer is the best evidence in the system and nothing here may
      // touch it, whatever `--force` says.
      if (hasHumanField(outing.field_layers, "summary")) continue;

      let features: Feature[];
      try {
        features = await queryHeritage(db, outing.lat, outing.lon, force);
      } catch {
        stats.failed++;
        continue;
      }
      stats.queried++;

      if (features.length === 0) {
        stats.noRecord++;
        continue;
      }

      // Smallest polygon first: of several records covering one point, the tightest is the
      // one making the most specific statement about it. Outing `Schanze` is the case that
      // shows it — three records, of which the 642 ha and 2 123 ha ones describe the
      // Heidengraben oppidum and only the 0.6 ha one is the Schanze itself.
      const ranked = [...features].sort((a, b) => a.areaHa - b.areaHa);
      const inArea = ranked.filter((f) => f.areaHa <= MAX_AREA_HA);
      if (inArea.length === 0) {
        stats.rejectedArea++;
        continue;
      }

      const chosen = inArea.find((f) => {
        const text = readableInfo(f.info);
        return text.length >= MIN_SOURCE_CHARS && text.length <= MAX_SOURCE_CHARS;
      });
      if (!chosen) {
        stats.rejectedLength++;
        continue;
      }

      const source = readableInfo(chosen.info);
      const { text: summary, compressed } = await compressExtract(source, canCompress);
      if (summary.length > MAX_STORED_CHARS) {
        stats.tooLongToStore++;
        continue;
      }
      if (compressed) stats.compressedLocally++;

      tx(db, () => {
        db.prepare(
          `UPDATE outing
              SET summary = ?,
                  field_layers = json_set(field_layers, '$.summary', 'harvested'),
                  updated_at = ?
            WHERE id = ?`,
        ).run(summary, nowIso(), outing.id);

        addSourceRef(db, {
          subjectKind: "outing",
          subjectId: outing.id,
          sourceKind: DENKMAL_SOURCE_KIND,
          externalId: chosen.objektid,
          url: chosen.url,
          title: outing.name,
          licence: DENKMAL_LICENCE,
          attribution: DENKMAL_ATTRIBUTION,
          // The record as fetched, so the stored sentence can always be checked against
          // what the source actually said — including the area that let it through.
          raw: {
            layerGroup: chosen.service,
            objektid: chosen.objektid,
            areaHa: chosen.areaHa,
            info: chosen.info,
          },
        });
      });

      stats.summaries++;
      if (stats.summaries % 25 === 0) {
        process.stdout.write(`  ${stats.summaries} summaries from ${stats.queried} queried\n`);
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
 * The `GetFeatureInfo` for one service at one coordinate.
 *
 * Pulled out so a test can seed `fetch_cache` against the URL the stage will actually ask for,
 * rather than a second copy of it that can drift.
 *
 * FORMAT is the image format the (unrequested) map would have had. It is meaningless to a
 * GetFeatureInfo and the service refuses the request without it: "FORMAT-value must be set".
 */
export function featureInfoUrl(
  svc: { service: string; layers: string },
  lat: number,
  lon: number,
): string {
  const bbox = [lat - SPAN_DEG, lon - SPAN_DEG, lat + SPAN_DEG, lon + SPAN_DEG].join(",");
  return (
    `${OWS}/${svc.service}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetFeatureInfo` +
    `&LAYERS=${svc.layers}&QUERY_LAYERS=${svc.layers}` +
    `&CRS=EPSG:4326&BBOX=${bbox}&WIDTH=101&HEIGHT=101&I=50&J=50` +
    `&FORMAT=image/png&INFO_FORMAT=application/json&FEATURE_COUNT=10`
  );
}

/** Every monument record whose polygon contains this coordinate, from both services. */
async function queryHeritage(
  db: Db,
  lat: number,
  lon: number,
  force: boolean,
): Promise<Feature[]> {
  const out: Feature[] = [];

  for (const svc of SERVICES) {
    const url = featureInfoUrl(svc, lat, lon);

    const res = await cachedFetch(db, url, {
      timeoutMs: 30_000,
      retries: 1,
      headers: { "user-agent": BROWSER_UA },
      ...(force ? { force } : {}),
    });
    // Only a real request is paced; a re-run reads the cache at full speed.
    if (!res.cached) await sleep(POLITE_GAP_MS);
    if (res.status !== 200) continue;

    let body: { features?: Array<{ properties?: Record<string, unknown>; geometry?: unknown }> };
    try {
      body = JSON.parse(res.body) as typeof body;
    } catch {
      // The service answers a malformed request with an XML ServiceException rather than an
      // error status. One outing's worth of nothing is the right cost for that.
      continue;
    }

    for (const f of body.features ?? []) {
      const info = typeof f.properties?.["info"] === "string" ? f.properties["info"] : "";
      const objektid = String(f.properties?.["objektid"] ?? "");
      if (!info || !objektid) continue;
      const areaHa = polygonAreaHa(f.geometry);
      // A record with no polygon cannot be sized, and an unsizeable record is exactly the
      // one the area gate exists to judge. Declining it is the same answer as declining a
      // large one.
      if (areaHa === null) continue;
      out.push({ service: svc.name, url: `${OWS}/${svc.service}`, objektid, info, areaHa });
    }
  }

  return out;
}

/**
 * The record as a sentence, from the source's own two-part shape.
 *
 * `info` is a designation, a carriage return, then the description: "Mittelalterliche Burg
 * Wildenau\rAuf einem Bergsporn zwischen Neckar- und Reichenbachtal liegen im Wald…". Joining
 * the halves with a colon keeps both and reads as one sentence; folding the newline into a
 * space would run the designation into the first word of the description.
 */
export function readableInfo(info: string): string {
  const parts = info
    .split(/[\r\n]+/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return "";
  const [heading, ...body] = parts;
  if (body.length === 0) return heading!.replace(REGISTER_BOILERPLATE, "");
  return `${heading!.replace(/[:.]$/, "")}: ${body.join(" ")}`.replace(REGISTER_BOILERPLATE, "");
}

/**
 * Polygon area in hectares, by shoelace on a local equirectangular projection.
 *
 * Good to a fraction of a percent over a few kilometres at this latitude, and the decision it
 * feeds — district or place — is being made across a gap between 11.6 ha and 15.1 ha, so
 * nothing here needs a real projection. Only the outer rings are counted: a hole in a
 * monument polygon does not make the record more specific.
 */
export function polygonAreaHa(geometry: unknown): number | null {
  const geom = geometry as { type?: string; coordinates?: unknown } | null;
  if (!geom || typeof geom.type !== "string") return null;

  const polys: number[][][][] =
    geom.type === "MultiPolygon"
      ? (geom.coordinates as number[][][][])
      : geom.type === "Polygon"
        ? [geom.coordinates as number[][][]]
        : [];
  if (polys.length === 0) return null;

  let m2 = 0;
  // Whether anything was actually measured. Without this a record whose geometry is present
  // but unusable — no ring, or a ring of two points — comes back as 0 ha, which is the most
  // specific area there is and sails straight through the gate that exists to stop it.
  let measured = false;
  for (const poly of polys) {
    const ring = poly?.[0];
    if (!ring || ring.length < 4) continue;
    const latRad = (ring[0]![1]! * Math.PI) / 180;
    const mx = 111_320 * Math.cos(latRad);
    const my = 110_540;
    let twice = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      const a = ring[i]!;
      const b = ring[i + 1]!;
      twice += a[0]! * mx * (b[1]! * my) - b[0]! * mx * (a[1]! * my);
    }
    m2 += Math.abs(twice / 2);
    measured = true;
  }
  return measured ? Math.round((m2 / 10_000) * 10) / 10 : null;
}

/** Whether the family has answered this field by hand, in which case nothing may touch it. */
function hasHumanField(fieldLayers: string, field: string): boolean {
  try {
    return (JSON.parse(fieldLayers) as Record<string, string>)[field] === "human";
  } catch {
    // An unparseable layer map is treated as "nothing is human" everywhere else in the
    // pipeline; being inconsistent about it here would be worse than the risk.
    return false;
  }
}


// --------------------------------------------------------------------------------------
// The one exception to "the register is the fallback behind Wikipedia"
// --------------------------------------------------------------------------------------

/**
 * Replace a Wikipedia stub that says only that a castle is GONE with the register's
 * description of what is still on the ground.
 *
 * The comment on the candidate query above — Wikipedia's paragraph is written for a reader,
 * the register's for a conservation officer — is right about almost everything and backwards
 * about one class, and the class is measurable. German Wikipedia opens an article on a
 * vanished castle with a sentence that locates an absence:
 *
 *   "Die Burg Wildenau ist eine abgegangene Niederungsburg im Ortsteil Rübgarten der Gemeinde
 *    Pliezhausen im Landkreis Reutlingen in Baden-Württemberg."
 *
 * while the register, asked the SAME coordinate, describes what a family would walk to:
 *
 *   "Auf einem Bergsporn zwischen Neckar- und Reichenbachtal liegen im Wald die Überreste der
 *    mittelalterlichen Burg Wildenau. Die trapezförmige, ca. 45 x 20 m große Anlage ist nach
 *    Westen und Osten durch zwei noch etwa 5 m breite und tiefe Gräben von der Umgebung
 *    abgeschnitten."
 *
 * NOTHING ELSE IS WIDENED. `harvestHeritageText` still writes only into a NULL summary and
 * `--force` there still means refetch. This is a separate, opt-in pass with its own dry run,
 * and it can only ever touch a published outing whose summary declares the place gone AND
 * says nothing about what is there.
 *
 * WHY REPLACE RATHER THAN DELETE. The stub is accurate and it does one useful thing: it warns
 * a parent not to drive out expecting a castle. A blank card headed `Burg Göffingen` does not.
 * So a stub is only ever swapped for a register record that describes remains — never cleared,
 * and never swapped for a second stub. `SAYS_NOTHING_SURVIVES` is what enforces that half.
 */

/** The declaration that marks the class: the place itself is gone. */
export const VANISHED = /abgegangen/i;

/**
 * Something physically on the ground, as STEMS rather than whole words.
 *
 * No leading word boundary, and that is the point: German puts the noun at the END of a
 * compound, so `Quadermauerwerkreste`, `Wallresten`, `Grabenreste` and `Halsgraben` all have
 * to match, and every one of them would be missed by `\bMauer`. `\b` is also unusable at the
 * front of `Überreste` and `Wälle` — it is an ASCII word boundary and `Ü` is not an ASCII word
 * character, so `\bÜberrest` never matches after a space. That is not hypothetical: it is how
 * `Burg Gaisburg` ("hat oberirdisch keine Überreste") was silently missed on the first pass of
 * this predicate.
 *
 * `rest` excludes `restaur…`, the one common German word that contains it and means something
 * else.
 *
 * The list is deliberately wide, and on the stub side it is only ever read in the CONSERVATIVE
 * direction: one hit anywhere means the card is left alone. A false positive there costs one
 * card that keeps the text it already had.
 */
const REMAINS_ON_THE_GROUND =
  /mauer|rest(?!aur)|graben|gräben|wall|wäll|fundament|gewölbe|bergfried|turmhügel|ruine|schutt|quader|erdwerk|steinhaufen/giu;

/**
 * `Ruine Randeck` is a title, not a wall.
 *
 * Eleven of the 121 stubs open by naming the place with the word `Ruine` and then say nothing
 * else — "Die Ruine Ehestetten ist eine abgegangene Spornburg auf dem Taubenfels" — and
 * reading that as a claim that a ruin is standing would leave the emptiest cards in the class
 * untouched.
 *
 * The test is mechanical rather than interpretive: `Ruine` immediately followed by a
 * capitalised word is a proper name. The capital is load-bearing, which is why the pattern
 * spells the first letter out as `[Rr]` rather than carrying an `i` flag — an `i` would
 * lower-case `[A-ZÄÖÜ]` too and swallow "die Ruine der Burg".
 *
 * The line is drawn deliberately narrow. `Wallburg` and `Turmhügelburg` are castle TYPOLOGY and
 * no more a claim about the ground than `Ruine Randeck` is — but deciding that needs German
 * castle vocabulary rather than the shape of the sentence, so those four rows are treated as
 * ambiguous and kept. Ambiguous is do-not-touch, not replace.
 */
const NAMED_RUIN = /[Rr]uine[nrz]?\s+[A-ZÄÖÜ]\p{L}*/gu;

/**
 * The register saying the site is empty, in the register's own idiom.
 *
 * Only ever applied to the FETCHED record and to a compression of one, never to the stub, and
 * it is the half of the rule that stops a stub being replaced by a worse stub. A record that
 * mentions `Reste` only to say there are none must not displace a sentence that at least warns
 * the parent.
 *
 * `fehlend…` was added after a compression of `Burg Hochbiedeck` came back reading "Aufgrund
 * fehlender Überreste … wird von einer Holzbauweise ausgegangen" — an absence stated in a
 * phrasing none of the other alternatives covered, and one that would have read on a card as
 * though something were there. It applies to the fetched record too, which is where it should
 * have been all along.
 *
 * `verschw…` was added for `Burg Möhringen`, whose record lists a Burggraben, a Burghügel,
 * Wälle and Grabenreste and then ends "heute sind diese Geländespuren verschwunden" — every
 * remains word in the record is in the past tense, and without this the row read as the best
 * candidate in the pass. It is deliberately NOT a bare `verschwunden`: of the six sentences in
 * 1468 cached records that use the word, five are a family disappearing from the CHARTERS
 * ("verschwindet die Burg aus der Überlieferung"), which says nothing about the ground.
 * Requiring a remains noun in front of it flips exactly the one record that meant it.
 */
const SAYS_NOTHING_SURVIVES =
  /nicht(s)?\s+(mehr\s+)?(erhalten|sichtbar|erkennbar|vorhanden)|kein(e|er|en)?\s+(\p{L}+\s+){0,2}(Reste|Überreste|Spuren|Relikte|Baureste)|(erhalten|sichtbar|erkennbar|vorhanden)\s+(hat sich |haben sich )?nicht|obert[äa]gig\s+nicht|fehlend\w*\s+(\p{L}+\s+){0,2}(Reste|Überreste|Spuren|Relikte)|(Reste|Überreste|Spuren|Relikte)\s+(\p{L}+\s+){0,2}fehlen|(Reste|Überreste|Spuren|Relikte|Baureste)\s+(\p{L}+\s+){0,2}verschw|(vollst[äa]ndig|v[öo]llig|restlos|g[äa]nzlich)\s+(zerst[öo]rt|abgetragen|eingeebnet|[üu]berbaut|beseitigt|abgebrochen)/iu;

/**
 * Every mention of physical remains in `text`, with the ones that are only a NAME removed.
 *
 * The outing's own name goes first, so `Ruine Lichteneck` cannot vouch for itself; what is
 * left of that row — "sind nur geringe Quadermauerwerkreste vorhanden" — is a real statement
 * and still counts.
 */
export function remainsMentions(name: string, text: string): string[] {
  const named = name.trim();
  const scrubbed = (named ? text.replaceAll(named, " ") : text).replace(NAMED_RUIN, " ");
  return [...scrubbed.matchAll(REMAINS_ON_THE_GROUND)].map((m) => m[0]);
}

/**
 * A stub that declares the place gone and then says nothing about what is there.
 *
 * The only summary this pass may replace. Everything else — a stub that names surviving
 * remains, a stub that says the remains were removed, a stub whose only remains word sits
 * inside a typology compound — is left exactly as it is.
 */
export function isContentlessVanishedStub(name: string, summary: string): boolean {
  return VANISHED.test(summary) && remainsMentions(name, summary).length === 0;
}

/**
 * Why a fetched record cannot stand in for a stub, or `null` if it can.
 *
 * Deliberately NOT the mirror of `isContentlessVanishedStub`. On the stub side any mention at
 * all is enough to leave the card alone; here the record has to make a positive statement,
 * because it is the thing about to be written onto a published card.
 *
 * The two refusals are counted apart because they are different mistakes to have made. "The
 * record says the remains are gone" is the rule that stops a stub being traded for a worse
 * stub; "describes no remains" is the register talking about charters, owners and Keramikfunde
 * and never about the ground.
 */
export function noRemainsReason(
  text: string,
): "the record says the remains are gone" | "the record describes no remains" | null {
  if (SAYS_NOTHING_SURVIVES.test(text)) return "the record says the remains are gone";
  if (remainsMentions("", text).length === 0) return "the record describes no remains";
  return null;
}

/** Whether a fetched record describes remains that are still there. */
export function describesSurvivingRemains(text: string): boolean {
  return noRemainsReason(text) === null;
}

/** One card this pass would rewrite: every text involved, so a reader can judge the trade. */
export type VanishedReplacement = {
  outingId: number;
  outing: string;
  /** The Wikipedia sentence being replaced. */
  before: string;
  /** The register's record in full, before any shortening. */
  record: string;
  /** What will actually go on the card: `record`, or a cached compression of it. */
  after: string;
  /** The model whose stored compression this is, or null when `after` IS the record. */
  compressedBy: string | null;
  objektid: string;
  service: string;
  /** The service endpoint the record came from, carried through rather than re-derived. */
  url: string;
  areaHa: number;
};

/**
 * Why a contentless stub was asked and then kept anyway.
 *
 * Carried out of the stage rather than only counted, because on a curation pass the REFUSALS
 * are the half worth reading: "the record says the remains are gone" is the rule that stops a
 * stub being swapped for a worse one, and a rule nobody can see firing is a rule nobody can
 * check.
 */
export type VanishedRefusal =
  | "no record on the spot"
  | "polygon is a district"
  | "a name or an inventory"
  | "the record says the remains are gone"
  | "the record describes no remains"
  | "too long, and no compression is cached"
  | "too long, and no model was reachable"
  | "too long, and the model could not shorten it"
  | "too long, and the compression added words"
  | "too long, and the compression dropped the remains"
  | "too long, and the compression was rejected by hand"
  | "a human answered the field first"
  | "the request failed";

export type VanishedKept = {
  outingId: number;
  outing: string;
  reason: VanishedRefusal;
  /** The record that was declined, where there was one to decline. */
  record: string | null;
};

export type VanishedStats = {
  /** Published outings whose harvested summary declares the place gone. */
  stubs: number;
  /** Left alone: the stub already says something about the ground, or a human wrote it. */
  substantive: number;
  /** Eligible, and therefore asked. */
  contentless: number;
  queried: number;
  noRecord: number;
  rejectedArea: number;
  rejectedLength: number;
  tooLongToStore: number;
  /** ...of which had no cached compression to write (`--apply` without a dry run first). */
  notCached: number;
  /** ...of which the model paraphrased instead of shortening. */
  compressionUngrounded: number;
  /** ...of which the model shortened away the very thing worth putting on a card. */
  compressionDroppedRemains: number;
  /** ...of which a person read in a dry run and struck out. */
  compressionRejected: number;
  /** Records that fitted a card only because a stored compression was used. */
  compressed: number;
  /** ...of those, ones already in `model_cache` rather than computed on this run. */
  compressionsFromCache: number;
  /** The register's own record says the remains have gone, so the stub is kept. */
  saysRemainsAreGone: number;
  /** The record never mentions the ground at all — charters, owners, finds. */
  describesNoRemains: number;
  /** Rows that would be replaced; on `--apply`, rows actually written. */
  replaced: number;
  failed: number;
  applied: boolean;
};

// --------------------------------------------------------------------------------------
// Compression that a dry run can promise
// --------------------------------------------------------------------------------------

/**
 * Shortening a register record to card length, CACHED BY CONTENT so `--apply` writes exactly
 * the sentence the dry run printed.
 *
 * This is the whole reason compression is allowed here at all. `compressExtract` asks the
 * model afresh every time and the model is sampled, so a pass that compressed on the fly
 * would show one sentence in its dry run and write a different one on `--apply` — which is
 * not a review, it is an estimate. Caching on the exact (prompt, source) pair turns it back
 * into a promise: the dry run computes and stores, `--apply` reads and writes, and a row with
 * nothing stored is SKIPPED with a reason rather than quietly recompressed.
 *
 * Measured cost of not having this: 26 of the 98 contentless stubs have a register record
 * that describes the ground and is longer than `MAX_STORED_CHARS`, `Burg Wildenau` among
 * them. They are the largest refusal bucket in the pass.
 *
 * FOUR THINGS THE MODEL IS NOT TRUSTED WITH, all checked in code afterwards:
 *
 *  - it may not introduce a word the record does not contain (`ungroundedWords`),
 *  - it may not introduce or alter a number,
 *  - it may not come back longer, or still over the ceiling,
 *  - it may not drop the description of what is on the ground — `noRemainsReason` is re-run
 *    on the compressed text, because a compression that keeps the charter history and throws
 *    away the ditch has produced exactly the empty card this pass exists to remove.
 *
 * Any of those fails and the row keeps its Wikipedia stub. The model finds nothing and
 * asserts nothing; it selects among sentences the register already wrote.
 */

/**
 * The cloud model asked first, with the local server behind it.
 *
 * `generate` handles the fallback and the key; naming a cloud model here is the whole of the
 * opt-in. Measured on this class of German text work: ~0.7 s on the free cloud tier against
 * tens of seconds locally, and 26 items at the local rate is a shared Ollama held for twenty
 * minutes for no reason. With no `OLLAMA_CLOUD_KEY` in the environment this is inert and the
 * local server does the work.
 */
const COMPRESS_CLOUD_MODEL = "gemma4:31b";

const COMPRESS_PURPOSE = "denkmal-vanished/compress";
const COMPRESS_LABEL = "summarise.compressPrompt + COMPRESS_SYSTEM";

/**
 * The cache key: the purpose, the FULL prompt text, and the source.
 *
 * The model is deliberately NOT in it. The promise being kept is "`--apply` writes what the
 * dry run showed", and the dry run may have been answered by the cloud while `--apply` runs
 * with no key at all — a key that varied by host could not be looked up. Which model answered
 * is recorded in the row instead, where it is evidence rather than part of the address.
 *
 * The prompt text IS in it, so editing `COMPRESS_SYSTEM` or `compressPrompt` invalidates
 * everything they produced rather than silently reusing an answer to a different question.
 */
export function compressionKey(source: string): string {
  // The source goes in LAST and everything before it is a constant, so no separator can be
  // ambiguous here however much punctuation the prompt contains.
  return createHash("sha256")
    .update(COMPRESS_PURPOSE)
    .update("\n")
    .update(COMPRESS_SYSTEM)
    .update("\n")
    .update(compressPrompt(""))
    .update("\n")
    .update(source)
    .digest("hex");
}

/** German plural and case endings move the vowel; folding them makes one word one token. */
const FOLD: Record<string, string> = { ä: "a", ö: "o", ü: "u", ß: "ss" };

const fold = (text: string): string =>
  text.toLowerCase().replace(/[äöüß]/g, (c) => FOLD[c] ?? c);

/** Letters only, folded. Punctuation and digits are handled separately. */
const wordsOf = (text: string): string[] =>
  fold(text)
    .split(/[^a-z]+/)
    .filter((w) => w.length > 0);

/**
 * Words in `output` that `source` does not support, and the whole of the anti-paraphrase rule.
 *
 * WHAT IS BEING PREVENTED is a card that names a ditch the register never mentioned. So the
 * rule is scoped to the parts of a German sentence that can do that, and German makes those
 * unusually easy to find:
 *
 *  - **Every noun must be grounded.** German capitalises every noun, so a capitalised word
 *    that is not sentence-initial is one — which covers every physical feature (`Halsgraben`,
 *    `Mauerreste`, `Burghügel`) and every proper name (`Talheim`, `Steußlingen`) a compression
 *    could invent. No exceptions and no stoplist: a noun is exactly the thing that has to come
 *    from the register.
 *  - **Every number must be grounded**, verbatim. "ca. 45 x 20 m" and "1392" are what a family
 *    plans around, and a model that rounds one has asserted something.
 *  - **Nothing else is word-checked**, and that is a decision rather than an oversight. A rule
 *    over verbs and adjectives cannot separate grammar from content without a German lexicon:
 *    measured over 16 real compressions, requiring lower-case words to share a stem with the
 *    record refused `einer` for `eine`, `wurde` for `wurden`, `sowie` for `und` and `befinden
 *    sich` for `liegen` — sixteen refusals, none of which was a fabrication. Tuning a stoplist
 *    until those passed would have been fitting a rule to one sample, so the mechanical rule
 *    stops where German stops marking word class unambiguously.
 *
 * A word counts as present if it appears anywhere in the folded record — which is what lets
 * `Graben` be grounded by `Halsgraben`, since German buries the noun at the end of a compound
 * — or if it shares a four-letter stem with a record word, since German inflects endings and
 * not stems.
 *
 * SO THERE ARE THREE DEFENCES, not one, and this is the first. The second is that
 * `noRemainsReason` is re-run on the compressed text, which is what closes the only verb-level
 * change that could matter — turning "nothing survives" into "remains survive". The third is
 * that the dry run prints every compression beside the record in full, because a human reading
 * the pair is the only thing that catches a substituted adjective, and no rule here pretends
 * to.
 */
export function ungroundedWords(source: string, output: string): string[] {
  const haystack = fold(source);
  const sourceWords = [...new Set(wordsOf(source))];
  const bad = new Set<string>();

  /** Present in the record as a word, inside a compound, or as the same stem inflected. */
  const grounded = (word: string, stem: number): boolean =>
    haystack.includes(word) ||
    sourceWords.some(
      (u) => u.length >= stem && word.length >= stem && u.slice(0, stem) === word.slice(0, stem),
    );

  for (const m of output.matchAll(/\p{L}+/gu)) {
    const raw = m[0];
    const word = fold(raw);
    // Sentence-initial capitals are grammar, not nouns, so they are judged as the lower-case
    // words they would otherwise be. Anything else with a capital is a German noun.
    const before = output.slice(0, m.index).replace(/[\s"'„»«(]+$/u, "");
    const opensSentence = before === "" || /[.!?:;]$/.test(before);
    if (/^\p{Lu}/u.test(raw) && !opensSentence && !grounded(word, 4)) bad.add(word);
  }

  const sourceNumbers = new Set(source.match(/\d+/g) ?? []);
  for (const n of output.match(/\d+/g) ?? []) {
    if (!sourceNumbers.has(n)) bad.add(n);
  }

  return [...bad];
}

/** A compression that may be written, or the reason there is none. */
type Compression =
  | { kind: "ok"; text: string; model: string; cached: boolean }
  | { kind: "no"; reason: VanishedRefusal };

/** A cached compression, with whether a person has struck it out. */
type CachedCompression = { output: string; model: string; rejectedWhy: string | null };

/** What the cache holds for this source text, if anything. */
function cachedCompression(db: Db, source: string): CachedCompression | null {
  const row = db
    .prepare("SELECT output, model, rejected_why FROM model_cache WHERE key = ?")
    .get(compressionKey(source)) as
    | { output: string; model: string; rejected_why: string | null }
    | undefined;
  return row === undefined
    ? null
    : { output: row.output, model: row.model, rejectedWhy: row.rejected_why };
}

/**
 * Strike out one cached compression, by the source text it was made from.
 *
 * The row is kept, not deleted, and that is the point. A deleted row is recomputed by the
 * next dry run and may come back word for word; a rejected one is still a cache hit, so the
 * model is never asked about that record again and the outing keeps its Wikipedia stub.
 *
 * Returns what was struck out, or null if there was nothing cached for that record.
 */
export function rejectCompression(db: Db, source: string, why: string): CachedCompression | null {
  const before = cachedCompression(db, source);
  if (before === null) return null;
  db.prepare("UPDATE model_cache SET rejected_at = ?, rejected_why = ? WHERE key = ?").run(
    nowIso(),
    why,
    compressionKey(source),
  );
  return before;
}

/**
 * Shorten one register record to card length.
 *
 * In `--apply` this NEVER asks a model: it reads what the dry run approved, or refuses. That
 * asymmetry is the feature — running `--apply` without a dry run first refuses every
 * compression and says so, which is the right way round for a pass that overwrites published
 * text.
 */
async function compressRecord(
  db: Db,
  source: string,
  opts: { apply: boolean; canCompress: () => Promise<boolean> },
): Promise<Compression> {
  const hit = cachedCompression(db, source);
  if (hit?.rejectedWhy != null) {
    return { kind: "no", reason: "too long, and the compression was rejected by hand" };
  }
  if (hit) return { kind: "ok", text: hit.output, model: hit.model, cached: true };
  if (opts.apply) return { kind: "no", reason: "too long, and no compression is cached" };
  // Asked here and nowhere earlier: a run where every record already fits, or is already
  // cached, must not probe a model server at all.
  if (!(await opts.canCompress())) {
    return { kind: "no", reason: "too long, and no model was reachable" };
  }

  // `generate` does not say which host answered, and recording a model that did not answer
  // would be asserting something. `cloudStats().ok` rises only on a cloud success, and only
  // one call is in flight here, so the difference across it is the answer.
  const cloudOkBefore = cloudStats().ok;
  const shortened = await generate(compressPrompt(source), {
    system: COMPRESS_SYSTEM,
    maxTokens: 300,
    cloudModel: COMPRESS_CLOUD_MODEL,
  });
  const model =
    cloudStats().ok > cloudOkBefore ? `${COMPRESS_CLOUD_MODEL} (ollama.com)` : `${TEXT_MODEL} (local)`;
  if (!shortened || shortened.length >= source.length || shortened.length > MAX_STORED_CHARS) {
    return { kind: "no", reason: "too long, and the model could not shorten it" };
  }
  if (ungroundedWords(source, shortened).length > 0) {
    return { kind: "no", reason: "too long, and the compression added words" };
  }
  // The compression has to still be about the ground. A model that keeps the charters and
  // drops the ditch has written the empty card this whole pass exists to replace.
  if (noRemainsReason(shortened) !== null) {
    return { kind: "no", reason: "too long, and the compression dropped the remains" };
  }

  // First write wins: the sentence the dry run showed is the one that stands, and a second
  // dry run cannot quietly replace it before `--apply` runs.
  db.prepare(
    `INSERT INTO model_cache (key, purpose, label, model, source, output, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO NOTHING`,
  ).run(
    compressionKey(source),
    COMPRESS_PURPOSE,
    COMPRESS_LABEL,
    model,
    source,
    shortened,
    nowIso(),
  );

  // Re-read rather than trust the insert: if a concurrent run got there first, the stored
  // text is the one `--apply` will write, so it is the one to report — and if that run's text
  // has since been struck out, this row is refused like any other rejection.
  const stored = cachedCompression(db, source);
  if (stored?.rejectedWhy != null) {
    return { kind: "no", reason: "too long, and the compression was rejected by hand" };
  }
  return stored
    ? { kind: "ok", text: stored.output, model: stored.model, cached: false }
    : { kind: "ok", text: shortened, model, cached: false };
}

/**
 * Ask the register by coordinate for every contentless vanished-place stub, and offer the
 * swap. Writes nothing without `apply`.
 *
 * The gates are `harvestHeritageText`'s, reused rather than restated — same area cap, same
 * length bounds, same `readableInfo`, same ceiling on what may reach a card. Two are added,
 * because this pass REPLACES rather than fills:
 *
 *  - the record must describe surviving remains (`noRemainsReason`), and
 *  - nothing is compressed. `compressExtract` returns a different sentence on every run when
 *    the local model is free and the original when it is not, so a dry run could not promise
 *    what `--apply` would write. Filling a NULL can afford that; replacing a card's text
 *    cannot, because there is no way to review a swap whose second half is not yet decided. A
 *    record too long to store as it stands keeps its Wikipedia stub, which is a real sentence
 *    rather than the blank the harvest pass would leave.
 */
export async function replaceVanishedStubs(
  db: Db,
  opts: { apply?: boolean; limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<{
  stats: VanishedStats;
  replacements: VanishedReplacement[];
  kept: VanishedKept[];
}> {
  const stats: VanishedStats = {
    stubs: 0,
    substantive: 0,
    contentless: 0,
    queried: 0,
    noRecord: 0,
    rejectedArea: 0,
    rejectedLength: 0,
    tooLongToStore: 0,
    notCached: 0,
    compressionUngrounded: 0,
    compressionDroppedRemains: 0,
    compressionRejected: 0,
    compressed: 0,
    compressionsFromCache: 0,
    saysRemainsAreGone: 0,
    describesNoRemains: 0,
    replaced: 0,
    failed: 0,
    applied: opts.apply === true,
  };

  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;
  // Cloud first, local behind it — and neither is required. With no key and no local server
  // every over-long record simply keeps its stub, which is the behaviour this pass had before
  // compression existed at all. Never consulted on `--apply`, which reads the cache and
  // nothing else, and evaluated lazily so a run with nothing to shorten touches no model
  // server.
  let reachable: boolean | null = null;
  const canCompress = async (): Promise<boolean> => {
    if (opts.apply === true) return false;
    reachable ??= cloudUsable(COMPRESS_CLOUD_MODEL) || (await ollamaAvailable());
    return reachable;
  };

  // 'harvested' exactly. A summary the family typed is layered 'human' and nothing in the
  // pipeline may touch it; the layer is re-checked per row below and once more inside the
  // UPDATE, because this query is the only thing standing between a published card and an
  // overwrite.
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.lat, o.lon, o.summary, o.field_layers
         FROM outing o
        WHERE o.status = 'published'
          AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
          AND o.summary IS NOT NULL
          AND json_extract(o.field_layers, '$.summary') = 'harvested'
          AND o.summary LIKE '%abgegangen%'
        ORDER BY o.id`,
    )
    .all(maxDrive) as Array<{
    id: number;
    name: string;
    lat: number;
    lon: number;
    summary: string;
    field_layers: string;
  }>;

  stats.stubs = rows.length;

  const eligible: typeof rows = [];
  for (const outing of rows) {
    if (hasHumanField(outing.field_layers, "summary")) {
      stats.substantive++;
      continue;
    }
    if (!isContentlessVanishedStub(outing.name, outing.summary)) {
      stats.substantive++;
      continue;
    }
    eligible.push(outing);
  }
  stats.contentless = eligible.length;

  const replacements: VanishedReplacement[] = [];
  const kept: VanishedKept[] = [];
  const asked = opts.limit ? eligible.slice(0, Number(opts.limit)) : eligible;
  const keep = (o: { id: number; name: string }, reason: VanishedRefusal, record: string | null) =>
    kept.push({ outingId: o.id, outing: o.name, reason, record });

  for (const outing of asked) {
    let features: Feature[];
    try {
      features = await queryHeritage(db, outing.lat, outing.lon, force);
    } catch {
      stats.failed++;
      keep(outing, "the request failed", null);
      continue;
    }
    stats.queried++;

    if (features.length === 0) {
      stats.noRecord++;
      keep(outing, "no record on the spot", null);
      continue;
    }

    // Smallest polygon first, as in the harvest pass: of several records covering one point
    // the tightest is the one making the most specific statement about it.
    const ranked = [...features].sort((a, b) => a.areaHa - b.areaHa);
    const inArea = ranked.filter((f) => f.areaHa <= MAX_AREA_HA);
    if (inArea.length === 0) {
      stats.rejectedArea++;
      keep(outing, "polygon is a district", `${ranked[0]!.areaHa} ha`);
      continue;
    }

    const chosen = inArea.find((f) => {
      const text = readableInfo(f.info);
      return text.length >= MIN_SOURCE_CHARS && text.length <= MAX_SOURCE_CHARS;
    });
    if (!chosen) {
      stats.rejectedLength++;
      keep(outing, "a name or an inventory", readableInfo(inArea[0]!.info));
      continue;
    }

    const record = readableInfo(chosen.info);
    const refusal = noRemainsReason(record);
    if (refusal !== null) {
      if (refusal === "the record says the remains are gone") stats.saysRemainsAreGone++;
      else stats.describesNoRemains++;
      keep(outing, refusal, record);
      continue;
    }

    // Under the ceiling the register's own sentences go on the card untouched, which is the
    // ordinary case and involves no model at all.
    let after = record;
    let compressedBy: string | null = null;
    if (record.length > MAX_STORED_CHARS) {
      const shorter = await compressRecord(db, record, {
        apply: opts.apply === true,
        canCompress,
      });
      if (shorter.kind === "no") {
        stats.tooLongToStore++;
        if (shorter.reason === "too long, and no compression is cached") stats.notCached++;
        else if (shorter.reason === "too long, and the compression added words") {
          stats.compressionUngrounded++;
        } else if (shorter.reason === "too long, and the compression dropped the remains") {
          stats.compressionDroppedRemains++;
        } else if (shorter.reason === "too long, and the compression was rejected by hand") {
          stats.compressionRejected++;
        }
        keep(outing, shorter.reason, record);
        continue;
      }
      after = shorter.text;
      compressedBy = shorter.model;
      stats.compressed++;
      if (shorter.cached) stats.compressionsFromCache++;
    }

    replacements.push({
      outingId: outing.id,
      outing: outing.name,
      before: outing.summary,
      record,
      after,
      compressedBy,
      objektid: chosen.objektid,
      service: chosen.service,
      url: chosen.url,
      areaHa: chosen.areaHa,
    });
  }
  stats.replaced = replacements.length;

  if (opts.apply === true && replacements.length > 0) {
    const runId = startRun(db, "denkmal-vanished");
    let written = 0;
    try {
      for (const r of replacements) {
        tx(db, () => {
          // The layer guard is repeated inside the UPDATE itself. Between the read above and
          // this write — and the read is separated from it by one WMS request per row — a
          // person can have answered the field by hand, and the oldest rule in the project is
          // that the pipeline never overwrites them.
          const done = db
            .prepare(
              `UPDATE outing
                  SET summary = ?,
                      field_layers = json_set(field_layers, '$.summary', 'harvested'),
                      updated_at = ?
                WHERE id = ?
                  AND json_extract(field_layers, '$.summary') = 'harvested'`,
            )
            .run(r.after, nowIso(), r.outingId);
          // Only reachable if the layer changed under us between the read and here. Reported
          // rather than swallowed: a silent zero-row UPDATE is how a promise like "nothing
          // overwrites a human field" stops being checkable.
          if (done.changes === 0) {
            keep({ id: r.outingId, name: r.outing }, "a human answered the field first", null);
            return;
          }
          written++;

          addSourceRef(db, {
            subjectKind: "outing",
            subjectId: r.outingId,
            sourceKind: DENKMAL_SOURCE_KIND,
            externalId: r.objektid,
            url: r.url,
            title: r.outing,
            licence: DENKMAL_LICENCE,
            attribution: DENKMAL_ATTRIBUTION,
            // The Wikipedia sentence this replaced is kept verbatim, so the swap is undoable
            // from the row itself and a reader can see both halves of the trade. The card's
            // own source list gains the register's attribution, which is how a reader tells
            // LAD text from Wikipedia text.
            raw: {
              layerGroup: r.service,
              objektid: r.objektid,
              areaHa: r.areaHa,
              // The register's record in full, as the harvest pass stores it. When the card
              // carries a shortening of it, both halves are here so the compression can be
              // checked without going back to the WMS.
              info: r.record,
              ...(r.compressedBy === null
                ? {}
                : { stored: r.after, compressedBy: r.compressedBy }),
              replacedSummary: r.before,
            },
          });
        });
      }
      stats.replaced = written;
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      stats.replaced = written;
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, replacements, kept };
}

