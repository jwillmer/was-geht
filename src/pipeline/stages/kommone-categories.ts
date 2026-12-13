import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { KOMMONE_PORTALS } from "../sources/kommone-portal.ts";
import { portalIdOf } from "./kommone-detail.ts";

/**
 * The town's own category, read as evidence about who a Termin is for.
 *
 * `kommone-detail` fetches the same four portal JSON files and deliberately leaves `kat`
 * alone, because turning a municipality's filing category into a verdict about a one-, three-
 * and six-year-old is a judgement and needed its own measurement. This is that measurement,
 * and most of what it found was that the obvious rule is wrong.
 *
 * THE VOCABULARY. Ludwigsburg publishes 65 distinct `kat` values over its 1 008 upcoming
 * rows, Esslingen 37 over 578. `kat` (an array of label strings) and `kategorie` (the same
 * labels carrying an internal id) are ONE taxonomy, not two: `set(kat) === set(kategorie.name)`
 * on all 1 573 joined rows, and the ids are not stable — ten labels carry more than one id
 * (`Kinder` is both 908111 and 4476154), so the labels are what can be read and the ids are
 * not an interlingua. The two towns do NOT share a vocabulary. Ludwigsburg mixes topic
 * (`Theater`), venue (`Kunstzentrum Karlskaserne`, `MHPArena`), CMS plumbing
 * (`Workshops_Karlskaserne`, `KK_Startseite`) and audience (`Familie & Kinder`,
 * `Seniorinnen und Senioren`); Esslingen publishes topic plus a price flag (`Kostenlos`) and
 * exactly one audience word, `Kinder`. Values arrive HTML-escaped and inconsistently so — the
 * same town ships both `Tanz &amp; Ballett` (40 rows) and `Tanz & Ballett` (13) — hence
 * `decodeCategory`.
 *
 * ── KILLED: `für Kinder ab N Jahren` is a filter facet, not a stated age ────────────────────
 *
 * Ludwigsburg publishes five of these (`ab 4`, `6`, `8`, `10`, `12`) and they look like the
 * best signal in the corpus. They are not a statement, they are the buckets a searcher can
 * tick, and an event is filed under every bucket that OVERLAPS its real range: `Ein Feldhase
 * aus Ton für Kinder ab 7 Jahren` carries `ab 6` AND `ab 8`; `Luftakrobatik von 9-16 Jahren`
 * carries `ab 8`, `ab 10` and `ab 12`. Measured over the 126 upcoming rows that carry one:
 *
 *   - the lowest facet is ≤ the age the TEXT states on 122 of 122 rows and EQUAL on only 56,
 *     so reading it as the minimum age would accept 15 rows the shipped rule correctly refuses
 *     at `ab 7` or `ab 9`;
 *   - taking the highest facet as a refusal would refuse 5 rows the text accepts;
 *   - and none of it matters, because 122 of the 126 state the age in their own TITLE, which
 *     `minAudienceAge` already reads, and the remaining 4 are `Bilderbuchkino am Nachmittag`,
 *     already accepted. **The facet decides 0 rows that are not already decided, and the
 *     naive version of it ships 15 duds.**
 *
 * So there is no age rule in this file. The facets are read only as proof that the town names
 * children somewhere, which BLOCKS a refusal — see `namesChildren`.
 *
 * ── KILLED: `Familie & Kinder` does not justify `family_ok = 1` ─────────────────────────────
 *
 * 339 upcoming Ludwigsburg rows carry it and 92 of those were undecided; with Esslingen's
 * `Kinder` the naive acceptance decides 103 rows. All 103 were hand-read on 2026-09-02:
 * **24 are events I would take a 1-, 3- and 6-year-old to, 25 are a bookable course or a
 * weekly drop-in group in roughly the right age band, and 54 are duds. 23% strict, 48%
 * lenient, against a bar of about 90%.**
 *
 * The reason is structural rather than fixable by tuning. `Familie & Kinder` is inherited from
 * the PUBLISHING DEPARTMENT, not stated per Termin: 67 of the 103 come from one organiser, the
 * Evangelische FamilienBildung Ludwigsburg, which files its entire adult catalogue under it —
 * `Mental Load`, `Autogenes Coaching`, `Aquafitness`, `Augen entspannen, Sehkraft stärken`,
 * `Stillvorbereitungskurs`, `LEICHTER LEBEN! - Übergewicht und der Weg da raus`, and a
 * `Zwillingstreff` for parents of twins that alone is 21 rows. Its precision inside that
 * organiser is **1 good of 67**. Dropping the organiser lifts the rest only to 66%, still not
 * shippable, because the Stadtbibliothek's `Fridays for Coding`, `Gaming Friday` and
 * `Ich bin online und du?` carry the same category and are for eight-year-olds and up.
 *
 * ── WHAT IS LEFT, and it is small ──────────────────────────────────────────────────────────
 *
 * ACCEPT only on the CONJUNCTION of a child audience and a public-festival topic. The topic
 * half is doing real work: of the 58 upcoming rows carrying a festival category, the 50
 * WITHOUT a child audience are `Diesel-Disco` (×4), `FrauenDisco Revival`, `Ü50-TANZPARTY`,
 * `Beer.Kultur`, `Venezianischer Maskenball`, `Hochzeitsmesse`, `Automesse` and the
 * Antiquariatsmesse — so "a festival" alone is a terrible acceptance and only the pair is
 * evidence. All **8** rows the conjunction reaches were hand-read and all 8 are right
 * (`Erdbeerfest`, `Kastanienbeutelfest`, `Kidical Mass`, `Schlößlesfeldfest` ×3,
 * `Kinderflohmarkt Feuerwehr Wäldenbronn`, `Kinderfest auf dem Platz der Kinderrechte`);
 * two were already accepted by the shipped rule, so this adds **6**. Eight is a small
 * denominator and it is quoted as one — 8/8 is consistent with anything above about 60% — but
 * the failure this rule exists to avoid is the 54-dud one above, and a street festival the
 * town itself labels for families is a turn-up-and-wander thing rather than a booked course,
 * which is exactly the class the naive rule could not exclude.
 *
 * REFUSE on a category that states an audience this household is not, or files the Termin as
 * an adult service. Refusals are cheap and nearly weightless: the deck reads `family_ok = 1`
 * (`core/events.ts`), so a 0 and a NULL are equally invisible and a wrong refusal costs recall
 * rather than a dud. They are written anyway because "undecided" and "the town says this is a
 * Bürgersprechstunde" are different states and the next audit should not re-read 111 rows to
 * learn that. All 35 distinct titles behind the topic refusals were read: 33 are an adult
 * talk, advice session, course or Bürgersprechstunde. The two misses are named in
 * `ADULT_TOPIC`.
 *
 * ── WHY THIS DOES NOT WRITE `audience` FOR THE CHILD CATEGORIES ─────────────────────────────
 *
 * `event.audience` is the column for "a category naming an audience", and `Familie & Kinder`
 * is literally that, so filling it is the obvious next step and it must not be taken.
 * `judgeEvent` accepts on `CHILD_MARKERS.test(audience)` BEFORE it runs any refusal, so a
 * populated `Familie & Kinder` would accept all 92 undecided rows at 18% precision AND
 * overturn 21 rows the shipped rule refuses for a stated age, a talk or an adult audience. The
 * column is left NULL there and the evidence is quoted in `family_verdict` instead. The one
 * thing that IS written to `audience` is an EXCLUDING category, because there the existing
 * rule already knows what to do with it — see `applyKommoneCategories`.
 *
 * ── ORDERING ───────────────────────────────────────────────────────────────────────────────
 *
 * Run AFTER `events-family`, and re-run it after any `events-family` run: that stage re-judges
 * every row by default and will set these verdicts back to NULL. This stage only ever writes
 * where `family_ok IS NULL`, so it can never fight the 97%-audited keyword rule, and it costs
 * no network beyond the four portal GETs `kommone-detail` has usually already cached.
 */

/**
 * The portal's labels, as strings a rule can compare.
 *
 * HTML entities and runs of whitespace only. No case folding and no separator rewriting: the
 * middle dot in `Info · Beratung` is U+00B7 and is part of Esslingen's label, not punctuation
 * this file gets to normalise away.
 */
export function decodeCategory(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&szlig;/g, "ß")
    .replace(/&auml;/g, "ä")
    .replace(/&ouml;/g, "ö")
    .replace(/&uuml;/g, "ü")
    .replace(/&Auml;/g, "Ä")
    .replace(/&Ouml;/g, "Ö")
    .replace(/&Uuml;/g, "Ü")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The town naming children or families as the audience.
 *
 * A GUARD, never an acceptance — see the `Familie & Kinder` measurement above. Its whole job
 * is to stop a refusal firing on a Termin the town has also filed for children, and it earns
 * that: `Workshop: Keramikstudio für Erwachsene und Eltern mit Kindern` carries BOTH
 * `für Erwachsene` and `für Kinder und Erwachsene`, and refusing it on the first while
 * ignoring the second would hide a parent-and-child workshop.
 */
const CHILD_AUDIENCE = new Set([
  "Familie & Kinder",
  "Kinder und Jugendliche",
  "Kinder",
  "Vorlesen",
  "für Kinder und Erwachsene",
  "Werkstatt für Kinder",
]);

/** The dead facet, read only as another way of naming children. See the header. */
const AGE_FACET = /^für\s+Kinder\s+ab\s+\d{1,2}\s+Jahren?$/i;

export function namesChildren(kats: readonly string[]): boolean {
  return kats.some((k) => CHILD_AUDIENCE.has(k) || AGE_FACET.test(k));
}

/**
 * A category that states an audience this household is not.
 *
 * `Jugendliche` is here only as the SOLE audience — Ludwigsburg puts it beside
 * `Familie & Kinder` on the DJK-Lauf and the SportBox, where it means "teenagers too", and the
 * child guard is what tells the two apart. Over all 22 upcoming rows carrying one of these
 * with no child category, the shipped keyword rule already refuses 18 and accepts 1; that one
 * is `Offener Elterntreff`, which it accepts only because `kommone-detail` filled its
 * organiser in as `Kinder- und Familienzentrum Poppenweiler`. That row is why these three
 * values are also written to `event.audience`.
 */
const EXCLUDING_AUDIENCE = new Set(["Seniorinnen und Senioren", "für Erwachsene", "Jugendliche"]);

/**
 * A category that files the Termin as an adult service rather than something to turn up to.
 *
 * Read over the 238 upcoming rows carrying one with no child category: the shipped rule
 * already refuses 124 and accepts 3, and all 111 it leaves undecided were read as 35 distinct
 * titles — `Maltreff im Forum Esslingen` (×21), `Balance-Gruppe: Literatur` (×15),
 * `AG Beruf und Arbeit` (×15), `BücherEcke` (×15), four Bürgersprechstunden with named
 * Bürgermeister, `Richtig schenken und klug vererben`, `Sanierungssprint`, three vhs
 * `Kursberatung` slots, `Wein & Käse`. **33 of the 35 are correct refusals.** The two that are
 * not: `Aktionstag Kultur Esslingen`, a city-wide free culture day filed under
 * `Vorträge · Diskussion`, and `vivit`, a health-and-leisure fair. One row each, and they are
 * the price of the other 109.
 *
 * `Lesung & Vortrag` and `Buchvorstellung` were MEASURED AND REMOVED. Ludwigsburg bundles a
 * reading and a lecture into one label, and all three rows where this list disagrees with the
 * shipped rule come from it: `Escape-Tour: Willkommen zur Dämmerstunde` (×2) and
 * `Der kleine Märchengarten - Märchen zwischen Blumen und Honigbienen`, which the keyword rule
 * accepts and is right to. A label that cannot separate a Märchen from a Podiumsdiskussion
 * decides neither.
 */
const ADULT_TOPIC = new Set([
  "Info · Beratung",
  "Bildung · Beruf",
  "Vorträge · Diskussion",
  "Seminar · Workshop",
  "Politik · Beteiligung",
  "Wohnen · Bauen",
  "Vortrag",
]);

/**
 * A public festival or market: somewhere a family walks into off the street.
 *
 * Never an acceptance on its own — the 50 rows carrying one with no child audience are four
 * Diesel-Discos, a Ü50 dance party, a beer festival, a masked ball and three trade fairs.
 * `Messen` and `Märkte · Messen` are deliberately absent: `Automesse`, `Hochzeitsmesse` and
 * the `Antiquariatsmesse` are what those labels hold, and none of them reaches this rule
 * anyway because none carries a child audience.
 */
const FESTIVAL = new Set(["Feste & Märkte", "Feste · Fasnet · Party", "Flohmarkt", "Weihnachtsmarkt"]);

const matching = (kats: readonly string[], set: ReadonlySet<string>): string[] =>
  kats.filter((k) => set.has(k));

export type CategoryVerdict = {
  ok: boolean;
  /** Quotes the categories that decided it, in the style already in `family_verdict`. */
  reason: string;
};

/**
 * What the town's own categories say about this Termin, or null where they say nothing.
 *
 * The order is the argument. A child audience blocks every refusal first, because a Termin
 * filed under both is filed under both and the generous reading is the one that does not hide
 * a parent-and-child workshop. Then the two refusals, audience before topic, because
 * `Seniorinnen und Senioren` is a stronger statement than `Info · Beratung`. The acceptance
 * runs last and is the narrowest thing in the file.
 */
export function judgeCategories(raw: readonly string[]): CategoryVerdict | null {
  const kats = [...new Set(raw.map(decodeCategory))].filter((k) => k !== "");
  const child = namesChildren(kats);

  if (!child) {
    const audience = matching(kats, EXCLUDING_AUDIENCE);
    if (audience.length > 0) {
      return { ok: false, reason: `source states the audience: ${audience.join(", ")}` };
    }
    const topic = matching(kats, ADULT_TOPIC);
    if (topic.length > 0) {
      return { ok: false, reason: `source files it under: ${topic.join(", ")}` };
    }
    return null;
  }

  const festival = matching(kats, FESTIVAL);
  if (festival.length > 0) {
    const named = kats.filter((k) => CHILD_AUDIENCE.has(k) || AGE_FACET.test(k));
    return {
      ok: true,
      reason: `source states the audience: ${named.join(", ")}, and files it under: ${festival.join(", ")}`,
    };
  }
  return null;
}

/**
 * The excluding categories, for `event.audience`.
 *
 * Only these. A child category must never reach that column: `judgeEvent` reads `audience`
 * with `CHILD_MARKERS` before it runs any refusal, so writing `Familie & Kinder` there would
 * arm an 18%-precision acceptance that also overturns 21 correct refusals. `für Erwachsene`
 * is the one value the existing `ADULT_AUDIENCE` regex already matches, which is how
 * `Offener Elterntreff` gets refused by the audited rule rather than by this one.
 */
export function excludingAudience(raw: readonly string[]): string | null {
  const kats = [...new Set(raw.map(decodeCategory))];
  if (namesChildren(kats)) return null;
  const audience = matching(kats, EXCLUDING_AUDIENCE);
  return audience.length > 0 ? audience.join(", ") : null;
}

/** The portal fields this stage reads. Everything else is `kommone-detail`'s business. */
type PortalRecord = {
  id?: string | number;
  titel?: string;
  kat?: unknown;
};

/**
 * The title gate, identical to `kommone-detail`'s and identical on purpose.
 *
 * Two stages joining the same two tables by the same key must not disagree about which rows
 * joined, or one of them is deciding rows the other refused. It held 1 574 of 1 586 here; the
 * 12 refusals are all a doubled space inside the portal's title (`Feuerwehrfest  Pflugfelden`,
 * `STUTTGARTER  PHILHARMONIKER`) and every one of them is a Ludwigsburg workshop the shipped
 * rule has already decided on its stated age, so collapsing inner whitespace to recover them
 * would loosen a gate for no decision at all.
 */
const titleAgrees = (ours: string | null, theirs: string | undefined): boolean =>
  Boolean(ours && theirs && ours.trim() === theirs.trim());

export type KommoneCategoryStats = {
  portals: number;
  records: number;
  /** Our rows that found their record by id and agreed on the title. */
  joined: number;
  refused_title: number;
  /** Rows carrying no `kat` at all — the portal publishes one, it is just empty. */
  no_categories: number;
  /** Already decided by `events-family`; this stage never touches them. */
  already_decided: number;
  accepted: number;
  refused: number;
  /** Joined, undecided, and the categories said nothing. The common and correct answer. */
  undecided: number;
  audiences: number;
};

/**
 * Read the four portal calendars and write what the categories decide.
 *
 * Never touches a row `events-family` has already settled, and never writes a child category
 * into `audience`. Both restraints are measured rather than cautious; the header says by how
 * much.
 */
export async function applyKommoneCategories(
  db: Db,
  opts: { force?: boolean; dryRun?: boolean } = {},
): Promise<KommoneCategoryStats> {
  const stats: KommoneCategoryStats = {
    portals: 0,
    records: 0,
    joined: 0,
    refused_title: 0,
    no_categories: 0,
    already_decided: 0,
    accepted: 0,
    refused: 0,
    undecided: 0,
    audiences: 0,
  };

  const runId = startRun(db, "kommone-categories");
  try {
    const rows = db
      .prepare(
        `SELECT id, external_id, title, family_ok, audience
           FROM event
          WHERE source_kind = 'kommone_ics'
          ORDER BY id`,
      )
      .all() as Array<{
      id: number;
      external_id: string | null;
      title: string | null;
      family_ok: number | null;
      audience: string | null;
    }>;

    const byPortalId = new Map<string, typeof rows>();
    for (const row of rows) {
      const pid = portalIdOf(row.external_id);
      if (!pid) continue;
      const bucket = byPortalId.get(pid);
      if (bucket) bucket.push(row);
      else byPortalId.set(pid, [row]);
    }

    const setVerdict = db.prepare(
      // 2 is `events:family`'s "open to everyone", read off the title alone: a category the town
      // itself filed the Termin under is the stronger statement and replaces it.
      "UPDATE event SET family_ok = ?, family_verdict = ? WHERE id = ? AND (family_ok IS NULL OR family_ok = 2)",
    );
    const setAudience = db.prepare(
      "UPDATE event SET audience = ? WHERE id = ? AND audience IS NULL",
    );

    for (const portal of KOMMONE_PORTALS) {
      const url = `${portal.origin}/site/${portal.siteName}/VXC/${portal.calendarNode}`
        + `/loadData/loadData.json?anz=2000`;
      const res = await cachedFetch(db, url, {
        force: Boolean(opts.force),
        headers: { accept: "application/json" },
        maxAgeMs: 24 * 60 * 60 * 1000,
      });

      // Winnenden and Schwieberdingen 404 here and render their lists server-side. A failed
      // fetch is never "this town publishes no categories": treating it as one would refuse
      // nothing and report a clean run, which is indistinguishable from a town with no
      // audience labels at all.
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

        const kats = Array.isArray(rec.kat) ? rec.kat.filter((k): k is string => typeof k === "string") : [];

        for (const row of ours) {
          if (!titleAgrees(row.title, rec.titel)) {
            stats.refused_title += 1;
            continue;
          }
          stats.joined += 1;
          if (kats.length === 0) {
            stats.no_categories += 1;
            continue;
          }

          const audience = excludingAudience(kats);
          const verdict = judgeCategories(kats);

          const open = row.family_ok === null || row.family_ok === 2;
          if (!open) {
            stats.already_decided += 1;
          } else if (verdict === null) {
            stats.undecided += 1;
          } else if (verdict.ok) {
            stats.accepted += 1;
          } else {
            stats.refused += 1;
          }
          if (audience !== null && row.audience === null) stats.audiences += 1;

          if (opts.dryRun) continue;
          tx(db, () => {
            // `audience` is written even where the row is already decided: it is the source's
            // own statement and `events-family` is the stage that gets to act on it.
            if (audience !== null && row.audience === null) setAudience.run(audience, row.id);
            if (verdict !== null && open) {
              setVerdict.run(verdict.ok ? 1 : 0, verdict.reason, row.id);
            }
          });
        }
      }
    }

    finishRun(db, runId, "ok", { ...stats, dryRun: Boolean(opts.dryRun), at: nowIso() });
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}
