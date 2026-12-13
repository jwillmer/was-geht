import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  codeVerdict,
  modelPrompt,
  modelSaysDescription,
  novelWords,
  pickDescription,
  proseGate,
  proseSignals,
  emptyStats,
} from "./stages/prose-gate.ts";
import type { EventContext } from "./stages/prose-gate.ts";

/**
 * Every string below is text that came off a real municipal detail page, copied out of the
 * labelled set the gate was measured on — 133 pages, 55 municipalities, 248 distinct blocks,
 * 44 of them a real description. Nothing here was invented, and that is not decoration:
 * `docs/findings.md` records two separate occasions where invented fixtures proved only that
 * the author was consistent with themselves, and the parser they were testing was refusing
 * thirty real events on a branch nobody had thought of.
 *
 * The labels in the test names are the HAND labels, and the reason is the rule that has to
 * catch them. A test that changes its expected label because the code changed is a test
 * measuring nothing.
 */

const ctx = (over: Partial<EventContext> & { title: string; municipality: string }): EventContext => ({
  venueText: null,
  organizer: null,
  ...over,
});

// ───────────────────────────────────────────────── FURNITURE the template prints

test("FURNITURE / template_token: Gärtringen leaks its own field keys as icon.date, icon.phone", () => {
  const text =
    "icon.date 05.09.2026\nicon.time 12:00 Uhr\nicon.organiser Obst- und Gartenbauverein Gärtringen e.V.\n" +
    "icon.phone 07034-0000000\nicon.place.event Vereinsgaragen neben der Schwarzwaldhalle\nE-Mail schreiben E-Mail";
  const v = codeVerdict(
    text,
    ctx({
      title: "Vereinshocketse",
      municipality: "Gärtringen",
      venueText: "Vereinsgaragen neben der Schwarzwaldhalle",
      organizer: "Obst- und Gartenbauverein Gärtringen e.V.",
    }),
  );
  assert.deepEqual(v, { accept: false, reason: "template_token", by: "code" });
});

test("FURNITURE / template_token: one icon.map line is enough, even beside real field labels (Ammerbuch)", () => {
  const text =
    "Datum 02.09.2026\nUhrzeit 14:30 Uhr\nVeranstalter Seniorenkreis Altingen, Ortschaftsrat Altingen, " +
    "evang. und kath. Kirchengemeinden Altingen\nicon.place.event Sporthalle Altingen, Schulstraße 14\n" +
    "Schulstraße 14\n72119 Ammerbuch\nicon.map Auf Karte anzeigen Karte icon.map Auf Karte anzeigen Karte";
  const v = codeVerdict(
    text,
    ctx({
      title: "Altinger Seniorenevent",
      municipality: "Ammerbuch",
      venueText: "Sporthalle Altingen, Schulstraße 14",
      organizer: "Seniorenkreis Altingen, Ortschaftsrat Altingen, evang. und kath. Kirchengemeinden Altingen",
    }),
  );
  assert.equal(v?.accept, false);
  assert.equal(v?.reason, "template_token");
});

test("FURNITURE / field_echo: the hw_ detail block that prints the calendar row back (Weissach)", () => {
  const text =
    "Datum 11.10.2025 bis 10.10.2026\nUhrzeit 10:00 Uhr\nVeranstalter Ski- und Freizeitclub Flacht 1987 e.V.\n" +
    "Veranstaltungsort Treffpunkt wird bei der Ausschreibung bekannt gegeben\n" +
    "E-Mail schreiben E-Mail Zur Website Website";
  const v = codeVerdict(
    text,
    ctx({
      title: "Oktoberwanderung",
      municipality: "Weissach",
      venueText: "Treffpunkt wird bei der Ausschreibung bekannt gegeben",
      organizer: "Ski- und Freizeitclub Flacht 1987 e.V.",
    }),
  );
  assert.deepEqual(v, { accept: false, reason: "field_echo", by: "code" });
});

test("FURNITURE / field_echo: the English keys Neckartenzlingen leaks — Date, Time of day", () => {
  const v = codeVerdict(
    "Date 06.09.2026\nTime of day 14:00 Uhr bis 16:30 Uhr",
    ctx({
      title: "Streuobstwiesenwanderung",
      municipality: "Neckartenzlingen",
      venueText: "Parkplatz vorm Schützenhaus Aichtal-Grötzingen",
      organizer: "NABU OG Aichtal-Neckartenzlingen",
    }),
  );
  assert.equal(v?.reason, "field_echo");
});

test("FURNITURE / field_echo: a block that is the event's own title and nothing else (Neckartailfingen)", () => {
  const v = codeVerdict(
    "Ponykurs Sommerferien II",
    ctx({
      title: "Ponykurs Sommerferien II",
      municipality: "Neckartailfingen",
      venueText: 'Reitanlage "Pfarrboschen"',
      organizer: "Reit- und Fahrverein Neckartailfingen e.V.",
    }),
  );
  assert.equal(v?.accept, false);
  assert.equal(v?.reason, "field_echo");
});

// ───────────────────────────────────────────────── FURNITURE the town hall prints

test("FURNITURE / contact_block: the exact Dornstadt address findings.md names as worse than a blank", () => {
  const text =
    "Gemeinde Dornstadt\nKirchplatz 2\n89160 Dornstadt\nTelefonnummer: 07348 0000-0\n" +
    "Faxnummer: 07348 0000-00\nE-Mail schreiben";
  const v = codeVerdict(
    text,
    ctx({
      title: "Kindertriathlon",
      municipality: "Dornstadt",
      venueText: "Hallenbad Dornstadt, Tomerdinger Straße 17, 89160 Dornstadt",
      organizer: "Sportfreunde Dornstadt e. V.",
    }),
  );
  assert.deepEqual(v, { accept: false, reason: "contact_block", by: "code" });
});

test("FURNITURE / contact_block: Unlingen's version carries a named officer as well", () => {
  const text =
    "Gemeinde Unlingen\nFrau Heike Löscher\nKirchgasse 11\n88527 Unlingen\n" +
    "Telefonnummer: 07371 0000-00\nFaxnummer: 07371 0000-000\nE-Mail schreiben";
  const v = codeVerdict(
    text,
    ctx({
      title: "Worldjumping Sommerkurs",
      municipality: "Unlingen",
      venueText: "Alte Turnhalle, Daugendorfer Straße 39, 88527 Unlingen",
      organizer: "SV Unlingen Abt. Turnen",
    }),
  );
  assert.equal(v?.reason, "contact_block");
});

test("FURNITURE / disclaimer: Walddorfhäslach's whole description is `alle Angaben ohne Gewähr`", () => {
  const v = codeVerdict(
    "alle Angaben ohne Gewähr",
    ctx({ title: "Krämermarkt in der Hauptstraße", municipality: "Walddorfhäslach" }),
  );
  assert.deepEqual(v, { accept: false, reason: "disclaimer", by: "code" });
});

test("FURNITURE / disclaimer: Gingen's `ist bemüht, alle Veranstaltungen aufzuführen`", () => {
  const text =
    "Die Gemeinde Gingen an der Fils ist bemüht, alle Veranstaltungen aufzuführen. " +
    "Sofern jedoch eine Veranstaltung nicht aufgeführt sein sollte, bitten wir Sie, uns dies mitzuteilen.";
  const v = codeVerdict(
    text,
    ctx({
      title: "Oldtimerfest",
      municipality: "Gingen an der Fils",
      venueText: "Im Immenreich",
      organizer: "Oldtimerfreunde",
    }),
  );
  assert.equal(v?.reason, "disclaimer");
});

test("FURNITURE / submission_instructions: Sindelfingen tells you how to submit YOUR event", () => {
  const text =
    "Sie möchten Ihre Veranstaltung im Veranstaltungskalender der Stadt Sindelfingen eintragen lassen?\n" +
    "Zum Veranstaltungsformular";
  const v = codeVerdict(
    text,
    ctx({
      title: "Vorlesen und Basteln to go: Paul bekommt kein Kätzchen",
      municipality: "Sindelfingen",
      venueText: "Stadtbibliothek Sindelfingen",
      organizer: "Stadtbibliothek Sindelfingen",
    }),
  );
  assert.equal(v?.reason, "submission_instructions");
});

test("FURNITURE / calendar_furniture: an attachment listing, not a description (Eschenbach)", () => {
  const v = codeVerdict(
    "3. Krautbauchturnier ( PDF-Dokument ) 239,36 KB",
    ctx({
      title: "3. Krautbauchturnier",
      municipality: "Eschenbach",
      venueText: "Bogenschießplatz des BSC Eschenbach, Schlater Straße 65, 73107 Eschenbach",
      organizer: "Bogensportclub Eschenbach e. V.",
    }),
  );
  assert.equal(v?.reason, "calendar_furniture");
});

test("FURNITURE / link_stub: Rangendingen's calendar intro is fluent German about no event at all", () => {
  const text =
    "Hier finden Sie alle aktuellen Termine, Feste, Märkte und Veranstaltungen in und um Rangendingen " +
    "auf einen Blick. Bleiben Sie auf dem Laufenden und verpassen Sie kein Ereignis mehr!";
  const v = codeVerdict(
    text,
    ctx({
      title:
        "Tag des offenen Denkmals in Rangendingen - Erleben Sie den sanierten Gebäudekomplex rund um Klosterkirche und Rathaus",
      municipality: "Rangendingen",
      organizer: "Gemeindeverwaltung Rangendingen",
    }),
  );
  assert.equal(v?.reason, "link_stub");
});

// ───────────────────────────────────────────────── DESCRIPTIONS code may accept

test("DESCRIPTION / prose: a sentence that contains the event's own title is still a description", () => {
  // The regression this exists for: `isEchoLine` used to call any line containing the title
  // an echo, which refused this and ten other real descriptions in one go.
  const text =
    "Unsere traditionelle Oktoberwanderung, voraussichtlich am 10.10.2026, bitte beachtet die " +
    "Ankündigung im Mitteilungsblatt und auf unserer Homepage.";
  const v = codeVerdict(
    text,
    ctx({
      title: "Oktoberwanderung",
      municipality: "Weissach",
      venueText: "Treffpunkt wird bei der Ausschreibung bekannt gegeben",
      organizer: "Ski- und Freizeitclub Flacht 1987 e.V.",
    }),
  );
  assert.deepEqual(v, { accept: true, reason: "prose", by: "code" });
});

test("DESCRIPTION / prose: the Sindelfingen picture-book blurb, which is what the gate exists to keep", () => {
  const text =
    "Heute bekommt Paul ein Kätzchen und sitzt schon ganz aufgeregt am Frühstückstisch. Nein, er liegt " +
    "im Bett! Offensichtlich hat Paul eigene Vorstellungen von der Geschichte. Wie das wohl weitergeht?\n" +
    "Nach dem Vorlesen darf sich jedes Kind ein Bastelset passend zur Geschicht nach Hause mitnehmen.\n" +
    "Ab 4 Jahren. Ohne Anmeldung.";
  const v = codeVerdict(
    text,
    ctx({
      title: "Vorlesen und Basteln to go: Paul bekommt kein Kätzchen",
      municipality: "Sindelfingen",
      venueText: "Stadtbibliothek Sindelfingen",
      organizer: "Stadtbibliothek Sindelfingen",
    }),
  );
  assert.equal(v?.accept, true);
});

test("DESCRIPTION / prose: a liability sentence INSIDE a real description is not a disclaimer block", () => {
  // Denkendorf's Pedelec course ends with `Es wird keine Haftung für Schäden und Unfälle
  // übernommen.` An unbounded disclaimer match refused all 540 characters of it.
  const text =
    "Vermittlung von Sicherheit durch Grundwissen rund ums Pedelec und Praktisches Training und Üben von " +
    "speziellen Fahrsituationen. Eine verbindliche Anmeldung ist per Mail an kontaktko@xxxxx.example und " +
    "0711/000000000 notwendig. Es fallen Kosten in Höhe von 30€ pro Teilnehmer an, welche vor Ort in Bar " +
    "bezahlt werden müssen. Für Mitglieder des Vereins Füreinander in Denkendorf gibt es eine Vergünstigung " +
    "von 10€. Es wird keine Haftung für Schäden und Unfälle übernommen. Ein betriebssicheres Pedelc und " +
    "Fahrradhelm müssen mitgebracht werden.";
  const v = codeVerdict(
    text,
    ctx({
      title: "Sicherheit und Fahrspaß mit dem Pedelec",
      municipality: "Denkendorf",
      venueText: "Schulhof der Albert Schweitzer Schule, Goethestraße 58, 73770 Denkendorf",
      organizer:
        "Gemeinde Denkendorf mit dem Kreisseniorenrat Esslingen e.V und Füreinander in Denkendorf e.V",
    }),
  );
  assert.deepEqual(v, { accept: true, reason: "prose", by: "code" });
});

// ───────────────────────────────────────────────── the residue code refuses to judge

test("RESIDUE / undecided: `Dartturnier` is a real description eleven characters long", () => {
  const v = codeVerdict(
    "Dartturnier",
    ctx({
      title: "Egelfinger Sommercup 2.0",
      municipality: "Langenenslingen",
      venueText: "Gemeindehalle Egelfingen, Kurz-Geländ-Weg 9, 88515 Egelfingen",
      organizer: "Sportfreunde Egelfingen e.V.",
    }),
  );
  assert.equal(v, null, "code must not pretend to know; this is the model tier's job");
});

test("RESIDUE / undecided: `Infos, Aktionen, Diskussion` — thin, real, and shaped like furniture", () => {
  const v = codeVerdict(
    "Infos, Aktionen, Diskussion",
    ctx({
      title: "NABU-Monatsrunde",
      municipality: "Markgröningen",
      venueText: "Gasthaus Hermes",
      organizer: "NABU Markgröningen",
    }),
  );
  assert.equal(v, null);
});

test("RESIDUE / undecided: Neufra's town hall block, where the header is not the town's name", () => {
  // `Gemeindeverwaltung` with no municipality after it, so the authority line matches but the
  // whole block does not reach the contact ratio. It is furniture, and the DEFAULT behind the
  // residue — refuse — is what makes leaving it undecided safe.
  const v = codeVerdict(
    "Gemeindeverwaltung\nIm Oberdorf 41\n72419 Neufra\nTelefonnummer: 07574 0000-0\n" +
      "Faxnummer: 07574 0000-00\nE-Mail schreiben",
    ctx({ title: "Ferienprogramm", municipality: "Neufra" }),
  );
  assert.equal(v, null);
});

test("a block below the floor and an empty block are refused, not passed on", () => {
  const c = ctx({ title: "Hockete", municipality: "Neufra" });
  assert.deepEqual(codeVerdict("   ", c), { accept: false, reason: "empty", by: "code" });
  assert.deepEqual(codeVerdict("Hocke", c), { accept: false, reason: "too_short", by: "code" });
});

// ───────────────────────────────────────────────── the signals the thresholds sit on

test("novelWords ignores everything the calendar row already holds", () => {
  const c = ctx({
    title: "Picknick am Krebsbach",
    municipality: "Gärtringen",
    venueText: "Krebsbach in Rohrau Richtung Schönbuchhalle",
    organizer: "Gemeinde Gärtringen",
  });
  const novel = novelWords("Gemeinsames Familienpicknick am Krebsbach für alle Bürgerinnen", c);
  assert.ok(!novel.includes("krebsbach"), "the venue's own word is not news");
  assert.ok(novel.includes("familienpicknick"));
});

test("proseSignals counts only the informative lines, not Contao's recurrence sentence", () => {
  // Eningen prints `Dieser Termin wiederholt sich jede Woche …` inside the description block.
  // Counted as content it is eight novel words of nothing, and it accepted three blocks whose
  // only real line was the organiser's name.
  const text =
    "Wochenmarkt\n09.09.2026 07:00–13:00\nIm Kalender eintragen\n" +
    "Dieser Termin wiederholt sich jede Woche bis zum 23.12.2026 und findet das nächste Mal am " +
    "09.09.2026 07:00–13:00 statt. bis zum 23.12.2026.\nKlima- und Umweltforum Eningen\n" +
    "Ort: zwischen den Rathäusern";
  const c = ctx({
    title: "Wochenmarkt",
    municipality: "Eningen unter Achalm",
    venueText: "zwischen den Rathäusern",
  });
  const s = proseSignals(text, c);
  assert.deepEqual(s.informative, ["Klima- und Umweltforum Eningen"]);
  assert.ok(s.novel.length < 6, `expected too little to accept, got ${s.novel.join(",")}`);
  assert.equal(codeVerdict(text, c)?.accept ?? false, false);
});

// ───────────────────────────────────────────────── the model's answer is read strictly

test("only the word `beschreibung` is a yes; beiwerk, unklar and a broken answer are all no", () => {
  assert.equal(modelSaysDescription('{"urteil":"beschreibung","grund":"x"}'), true);
  assert.equal(modelSaysDescription('{"urteil":"beiwerk","grund":"Anschrift der Gemeinde"}'), false);
  assert.equal(modelSaysDescription('{"urteil":"unklar"}'), false);
  assert.equal(modelSaysDescription('{"urteil":'), false, "a truncated answer is a refusal");
  assert.equal(modelSaysDescription("beschreibung"), false, "bare prose is not an answer");
  assert.equal(modelSaysDescription('{"verdict":"description"}'), false);
});

test("the prompt carries the fetched text and the row's own fields, and asks for a verdict only", () => {
  const p = modelPrompt("Dartturnier", ctx({
    title: "Egelfinger Sommercup 2.0",
    municipality: "Langenenslingen",
    organizer: "Sportfreunde Egelfingen e.V.",
  }));
  assert.ok(p.includes("Dartturnier"));
  assert.ok(p.includes("Egelfinger Sommercup 2.0"));
  assert.ok(p.includes("Langenenslingen"));
  assert.ok(p.includes('"urteil"'));
  // Nothing in the prompt may invite the model to produce text of its own (ADR 0002).
  assert.ok(!/\bschreibe\b|\bformuliere\b|\bverfasse\b|\bfasse\b|zusammenfass/i.test(p));
});

// ───────────────────────────────────────────────── what the caller gets

test("proseGate answers from code alone where code decided, and never asks a model", async () => {
  const v = await proseGate(
    "Gemeinde Dornstadt\nKirchplatz 2\n89160 Dornstadt\nTelefonnummer: 07348 0000-0",
    ctx({ title: "Kindertriathlon", municipality: "Dornstadt" }),
  );
  assert.deepEqual(v, { accept: false, reason: "contact_block", by: "code" });
});

test("pickDescription returns the accepted block's own text, and the longest where two pass", async () => {
  const c = ctx({
    title: "Oktoberwanderung",
    municipality: "Weissach",
    venueText: "Treffpunkt wird bei der Ausschreibung bekannt gegeben",
    organizer: "Ski- und Freizeitclub Flacht 1987 e.V.",
  });
  const echo =
    "Datum 11.10.2025 bis 10.10.2026\nUhrzeit 10:00 Uhr\nVeranstalter Ski- und Freizeitclub Flacht 1987 e.V.";
  const real =
    "Unsere traditionelle Oktoberwanderung, voraussichtlich am 10.10.2026, bitte beachtet die " +
    "Ankündigung im Mitteilungsblatt und auf unserer Homepage.";
  const stats = emptyStats();
  const picked = await pickDescription([echo, real], c, { stats });
  assert.equal(picked, real, "the text must come back exactly as it came off the page");
  assert.equal(stats.field_echo, 1);
  assert.equal(stats.prose, 1);
});

// ── the whole labelled set, so the report's numbers are reproducible from `npm test` ──

test("the code layer over all 185 labelled blocks: 100% precision, 70.5% recall, exactly", () => {
  // `src/pipeline/fixtures/prose-gate-labelled.json` IS the labelled set: 185 blocks from 133
  // detail pages across 55 municipalities, scoped as `descriptionCandidates` scopes them, hand
  // labelled before a single rule was written. These four numbers are the ones in the report,
  // and they are asserted exactly rather than as a floor: a rule change that trades two
  // refusals for one accept should have to say so here, in a diff, rather than pass quietly.
  //
  // The model layer is NOT measured here — it needs a network and a key. On this residue of 26
  // it scored 10 tp / 0 fp / 3 fn / 13 tn with gemma4:31b, lifting the whole gate to 41 of 44
  // descriptions — 93.2% recall at 100% precision. `no_model` keeps that case honest when the
  // key is absent: an unjudged block is counted apart from a block the model rejected.
  const labelled = JSON.parse(
    readFileSync(new URL("./fixtures/prose-gate-labelled.json", import.meta.url), "utf8"),
  ) as {
    blocks: Array<{
      key: string; kind: string; municipality: string; title: string;
      venueText: string | null; organizer: string | null; startsAt: string;
      label: "description" | "furniture"; text: string;
    }>;
  };

  assert.equal(labelled.blocks.length, 185);
  assert.equal(labelled.blocks.filter((b) => b.label === "description").length, 44);

  let accepted = 0, acceptedRight = 0, refusedDescriptions = 0, residue = 0, residueD = 0;
  for (const b of labelled.blocks) {
    const verdict = codeVerdict(b.text, {
      title: b.title, municipality: b.municipality, venueText: b.venueText,
      organizer: b.organizer, startsAt: b.startsAt,
    });
    const isDescription = b.label === "description";
    if (verdict === null) { residue += 1; if (isDescription) residueD += 1; continue; }
    if (verdict.accept) { accepted += 1; if (isDescription) acceptedRight += 1; }
    else if (isDescription) refusedDescriptions += 1;
  }

  assert.equal(accepted, 31);
  assert.equal(acceptedRight, 31, "a false accept is a phone book on a family's card");
  // The asymmetry, stated as an assertion: code refuses 128 blocks outright and not one of
  // them is a real description. Everything code is unsure about goes to the model instead.
  assert.equal(refusedDescriptions, 0);
  assert.equal(residue, 26);
  assert.equal(residueD, 13);
});

test("FURNITURE / residue: a Contao block that is only its fields is never accepted by code", () => {
  // The class the first live run exposed and the labelled set did not: on all 17 upcoming
  // contao_epoch events `venue_text` and `organizer` are NULL in the database, so the echo
  // rules have nothing to compare against and the template's trailing fields read as content.
  // Code must not accept this — the model refuses all four of the real cases.
  const text =
    "Sonntag, 15.11.2026\n16:00 Uhr\nKindertheater - Frau Holle - gespielt vom Martinshof 11\n" +
    "Gemeinde Walddorfhäslach - Bücherei\nSonstige Veranstalter\nAlte Turnhalle, Dettenhauser Straße 55";
  const verdict = codeVerdict(text, {
    title: "Kindertheater - Frau Holle - gespielt vom Martinshof 11",
    municipality: "Walddorfhäslach", venueText: null, organizer: null, startsAt: null,
  });
  assert.equal(verdict, null, "no line here is a sentence, so code must not decide it alone");
});

test("DESCRIPTION / residue: one short sentence also goes to the model rather than through", () => {
  // The price of the rule above, stated as a test. `Ein Spieleabend für die ganze Familie!` is
  // six words and a real description; code stops, and the model accepted it on the live run.
  const verdict = codeVerdict("Ein Spieleabend für die ganze Familie!", {
    title: "Zwiefalten spielt! Summer Edition", municipality: "Zwiefalten",
    venueText: null, organizer: null, startsAt: null,
  });
  assert.equal(verdict, null);
});

test("pickDescription returns null rather than the least-bad block when nothing passes", async () => {
  const c = ctx({ title: "Ferienprogramm", municipality: "Neufra" });
  const picked = await pickDescription(
    [
      "icon.date 30.07.2026 bis 12.09.2026",
      "Gemeindeverwaltung\nIm Oberdorf 41\n72419 Neufra\nTelefonnummer: 07574 0000-0",
    ],
    c,
  );
  assert.equal(picked, null);
});
