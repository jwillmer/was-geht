import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeCategory,
  excludingAudience,
  judgeCategories,
  namesChildren,
} from "./stages/kommone-categories.ts";

/**
 * Every `kat` array below is copied verbatim from the two portal JSON files, and most of them
 * are here because a plausible version of this rule got them wrong. The measurement behind
 * them: 1 573 upcoming rows joined to their portal record, the 103 that a naive
 * `Familie & Kinder` acceptance would have flipped read one by one, and all 35 distinct titles
 * behind the topic refusals read as well.
 *
 * Written from the real corpus rather than from imagination, for the reason `venueAddress`
 * learned the hard way: invented cases are the cases a person thinks of, and the portal's
 * doubled spaces, `&amp;` and U+00B7 separators are none of them.
 */

test("the portal escapes its own labels, and inconsistently", () => {
  // Ludwigsburg ships BOTH spellings of the same category: 40 rows say `Tanz &amp; Ballett`
  // and 13 say `Tanz & Ballett`. Comparing the raw strings makes those two categories.
  assert.equal(decodeCategory("Familie &amp; Kinder"), "Familie & Kinder");
  assert.equal(decodeCategory("Tanz & Ballett"), "Tanz & Ballett");
  // Whitespace runs only. The middle dot is Esslingen's separator, not ours to remove.
  assert.equal(decodeCategory("  Info · Beratung "), "Info · Beratung");
  assert.equal(decodeCategory("Vorträge ·  Diskussion"), "Vorträge · Diskussion");
});

test("a family category alone decides nothing", () => {
  // 92 undecided rows carry this and 51 of them are duds — the Evangelische FamilienBildung
  // files `Mental Load`, `Aquafitness` and a Zwillingstreff under it. 23% is not a rule.
  assert.equal(judgeCategories(["Familie &amp; Kinder"]), null);
  assert.equal(judgeCategories(["Kinder", "Kostenlos", "Kultur"]), null);
  assert.equal(judgeCategories(["Familie &amp; Kinder", "Stadtbibliothek", "Digitale Medien"]), null);
});

test("a family category AND a public festival is the one acceptance", () => {
  // Ludwigsburg's Schlößlesfeldfest, and Esslingen's Erdbeerfest under its own vocabulary.
  assert.deepEqual(judgeCategories(["Familie &amp; Kinder", "Feste & Märkte"]), {
    ok: true,
    reason: "source states the audience: Familie & Kinder, and files it under: Feste & Märkte",
  });
  assert.equal(
    judgeCategories(["Feste · Fasnet · Party", "Kinder", "Konzerte · Musik", "Leben · Lernen"])?.ok,
    true,
  );
  // Kinderflohmarkt Feuerwehr Wäldenbronn.
  assert.equal(judgeCategories(["Flohmarkt", "Kinder"])?.ok, true);
});

test("a festival with no child audience is refused the acceptance", () => {
  // The 50 rows this covers are four Diesel-Discos, a Ü50 dance party, Beer.Kultur, the
  // Venezianischer Maskenball and the Hochzeitsmesse. The conjunction is the whole rule.
  assert.equal(judgeCategories(["Feste · Fasnet · Party"]), null);
  assert.equal(judgeCategories(["Feste & Märkte", "Kulinarik &amp; Wein", "Musik &amp; Konzerte"]), null);
  assert.equal(judgeCategories(["Flohmarkt", "Leben · Lernen", "Märkte · Messen"]), null);
});

test("an audience category this household is not refuses, and quotes itself", () => {
  assert.deepEqual(judgeCategories(["Seniorinnen und Senioren"]), {
    ok: false,
    reason: "source states the audience: Seniorinnen und Senioren",
  });
  // `Recherche für Referate und GFS` — Jugendliche as the SOLE audience.
  assert.equal(
    judgeCategories(["Jugendliche", "Lesung & Vortrag", "Medienwerkstatt", "Stadtbibliothek", "Vortrag"])?.ok,
    false,
  );
  assert.equal(judgeCategories(["für Erwachsene", "Stadtbibliothek"])?.ok, false);
});

test("a child category blocks every refusal", () => {
  // `Workshop: Keramikstudio für Erwachsene und Eltern mit Kindern` states both audiences,
  // and refusing it on the first while ignoring the second hides a parent-and-child workshop.
  assert.equal(
    judgeCategories([
      "Familie &amp; Kinder",
      "für Erwachsene",
      "für Kinder und Erwachsene",
      "Keramikworkshops",
      "Kinder und Jugendliche",
    ]),
    null,
  );
  // The DJK-Lauf and the SportBox carry `Jugendliche` beside `Familie & Kinder`, where it
  // means "teenagers too" rather than "teenagers only".
  assert.equal(judgeCategories(["Familie &amp; Kinder", "Jugendliche", "Sport"]), null);
});

test("an adult-service topic refuses, and the two Esslingen bundles that do not", () => {
  // `AG Beruf und Arbeit`, ×15 upcoming. The verdict quotes the categories in the order the
  // PORTAL published them, so a reader can find the line in the record it came from.
  assert.deepEqual(
    judgeCategories(["Bildung · Beruf", "Engagement", "Info · Beratung", "Kostenlos"]),
    { ok: false, reason: "source files it under: Bildung · Beruf, Info · Beratung" },
  );
  // `Im Gespräch mit Oberbürgermeister Matthias Klopfer` — a Bürgersprechstunde.
  assert.equal(judgeCategories(["Info · Beratung", "Politik · Beteiligung"])?.ok, false);
  // `Maltreff im Forum Esslingen`, ×21.
  assert.equal(judgeCategories(["Begegnung", "Engagement", "Kostenlos", "Seminar · Workshop"])?.ok, false);

  // MEASURED AND EXCLUDED. `Lesung & Vortrag` is Ludwigsburg bundling a reading with a
  // lecture, and all three rows where a topic list disagreed with the shipped keyword rule
  // came from it: `Escape-Tour: Willkommen zur Dämmerstunde` (×2) and `Der kleine
  // Märchengarten - Märchen zwischen Blumen und Honigbienen`.
  assert.equal(judgeCategories(["Lesung & Vortrag", "Theater"]), null);
  assert.equal(judgeCategories(["Lesung & Vortrag"]), null);
  assert.equal(judgeCategories(["Buchvorstellung", "Literatur", "Stadtbibliothek"]), null);
});

test("the `für Kinder ab N Jahren` facet is not an age, and is not read as one", () => {
  // It is a filter bucket. `Ein Feldhase aus Ton für Kinder ab 7 Jahren` is filed under BOTH
  // `ab 6` and `ab 8`; reading the lowest as a minimum age accepts 15 rows the shipped rule
  // refuses at 7 or 9, and reading the highest as a refusal refuses 5 it accepts.
  assert.equal(judgeCategories(["für Kinder ab 6 Jahren", "für Kinder ab 8 Jahren"]), null);
  assert.equal(judgeCategories(["für Kinder ab 4 Jahren"]), null);
  // `Luftakrobatik von 9-16 Jahren`: three facets, none of them the stated age.
  assert.equal(
    judgeCategories(["für Kinder ab 8 Jahren", "für Kinder ab 10 Jahren", "für Kinder ab 12 Jahren"]),
    null,
  );
  // It IS read as the town naming children, which is what blocks a refusal.
  assert.equal(namesChildren(["für Kinder ab 12 Jahren"]), true);
  assert.equal(namesChildren(["Führungen", "Kunstzentrum Karlskaserne"]), false);
  assert.equal(judgeCategories(["für Kinder ab 8 Jahren", "Seminar · Workshop"]), null);
});

test("only an excluding category ever reaches `event.audience`", () => {
  // Writing `Familie & Kinder` here would make judgeEvent accept 92 rows at 18% precision and
  // overturn 21 correct refusals, because it tests `audience` before it runs any refusal.
  assert.equal(excludingAudience(["Familie &amp; Kinder"]), null);
  assert.equal(excludingAudience(["Kinder", "Kostenlos"]), null);
  assert.equal(excludingAudience(["für Erwachsene", "Keramikworkshops"]), "für Erwachsene");
  assert.equal(excludingAudience(["Seniorinnen und Senioren"]), "Seniorinnen und Senioren");
  // Both audiences stated: the town said children too, so nothing is written.
  assert.equal(excludingAudience(["für Erwachsene", "für Kinder und Erwachsene"]), null);
});

test("no categories at all is undecided, not a refusal", () => {
  // 112 of the undecided upcoming rows carry an empty `kat`. Silence is not a statement.
  assert.equal(judgeCategories([]), null);
  assert.equal(judgeCategories([""]), null);
  assert.equal(excludingAudience([]), null);
});

// ── against the database: the stronger verdict ends up stored ────────────────────

test("a category refusal overrides 'open to everyone', and events:family does not put it back", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdirSync, readFileSync } = await import("node:fs");
  const { applyKommoneCategories } = await import("./stages/kommone-categories.ts");
  const { judgeEventFamily } = await import("./stages/events-family.ts");
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at,
                        first_seen_at, last_seen_at)
     VALUES ('kommone_ics', 'Ludwigsburg#523255676511-1', 'Ludwigsburg', 'Sommerfest', 'sommerfest',
             '2099-07-01T15:00:00', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  ).run();
  const familyOk = (): number | null =>
    (db.prepare("SELECT family_ok FROM event").get() as { family_ok: number | null }).family_ok;

  judgeEventFamily(db);
  assert.equal(familyOk(), 2, "precondition: the fest word alone makes it open to everyone");

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([{ id: "523255676511", titel: "Sommerfest", kat: ["Seniorinnen und Senioren"] }]), {
      status: 200,
    })) as typeof fetch;
  try {
    await applyKommoneCategories(db);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(familyOk(), 0, "the town's own audience category is the stronger statement");

  judgeEventFamily(db);
  assert.equal(familyOk(), 0, "a re-run of events:family keeps the refusal");
});
