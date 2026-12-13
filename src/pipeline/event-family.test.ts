import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeEvent, minAudienceAge } from "./event-family.ts";

/**
 * Every title here is a real row from the 2 493 harvested events, and most of them are here
 * because they were once judged WRONGLY. The measurement that produced them: 150 events read
 * and hand-labelled (26 suitable), then 70 of the rule's own acceptances audited one by one.
 */

test("a stated age decides the question in both directions", () => {
  assert.deepEqual(judgeEvent({ title: "Dornröschen", summary: "ab 5 Jahren" }), {
    ok: true,
    reason: "source states from age 5",
  });
  assert.deepEqual(
    judgeEvent({ title: "Workshop: Ein Hirschkopf aus Ton für Kinder ab 8 Jahren in Ludwigsburg" }),
    { ok: false, reason: "stated minimum age 8" },
  );
});

test("the stated age is read from the DESCRIPTION, not only the title", () => {
  // Both of these are children's plays whose entire description is the words "ab 5 Jahren".
  // Reading titles alone refused them, and two free cloud models refused them as well.
  assert.equal(judgeEvent({ title: "Pettersson kriegt Weihnachtsbesuch", summary: "ab 5 Jahren" }).ok, true);
  // And an age that only the description states, this one at the end of a long blurb.
  const zorbas = judgeEvent({
    title: "Wie Kater Zorbas der kleinen Möwe das Fliegen beibrachte",
    summary: "Eine poetische Fabel von Luis Sepúlveda. Empfohlen ab 8 Jahren.",
  });
  assert.deepEqual(zorbas, { ok: false, reason: "stated minimum age 8" });
});

test("minAudienceAge reads the forms these calendars actually use", () => {
  assert.equal(minAudienceAge("Workshop für Kinder ab 6 Jahren"), 6);
  assert.equal(minAudienceAge("Zirkuswerkstatt für Kinder von 5-7 Jahren"), 5);
  assert.equal(minAudienceAge("Luftakrobatik für Fortgeschrittene von 9-16 Jahren"), 9);
  assert.equal(minAudienceAge("Angst oder Hase (10+)"), 10);
  assert.equal(minAudienceAge("Kinder zwischen 8 und 16 Jahren können Spiele testen"), 8);
  assert.equal(minAudienceAge("Raku in der Tonwerkstatt ab 18 Jahren"), 18);
});

test("an anniversary is not an audience", () => {
  // "20 Jahre Kultur im Narrenstall" is a birthday. Reading it as an age would refuse it for
  // the right answer by the wrong reason, and would accept nonsense elsewhere.
  assert.equal(minAudienceAge('20 Jahre Kultur im Narrenstall: "6 Schwaben"'), null);
  assert.equal(minAudienceAge("Das Alte Rathaus mit seiner Fachwerkkonstruktion von 1424"), null);
});

test("the source naming children or families is an acceptance", () => {
  assert.deepEqual(judgeEvent({ title: "Kinderkleiderbörse" }), {
    ok: true,
    reason: "source names children or families as the audience",
  });
  assert.equal(judgeEvent({ title: "Kinderbibelwoche" }).ok, true);
  assert.equal(judgeEvent({ title: "Familientag der Gesamtkirchengemeinde" }).ok, true);
});

test("a child word overrides a service, and nothing else", () => {
  // Wanted: the one morning a six-year-old is the point.
  assert.equal(
    judgeEvent({ title: "Familien-Gottesdienst zum Abschluss der Kinderbibelwoche" }).ok,
    true,
  );
  // Not wanted: a staff outing that happens to list the kindergartens that came along.
  assert.deepEqual(
    judgeEvent({
      title: "Betriebsausflug der Gesamtgemeindeverwaltung mit Hausmeisterdiensten, Bauhof, Kindergärten",
    }),
    { ok: false, reason: "association business" },
  );
});

test("school enrolment is refused, however much it looks like a children's event", () => {
  // The most expensive correction in this file: an Einschulungsfeier is not an outing anyone
  // can choose. You attend the one school your child was enrolled at.
  for (const title of [
    "Schulanfangsgottesdienst und Schulanfang",
    "Ökumenischer Gottesdienst zur Einschulung",
    "Einschulungsfeier der Grundschule",
    "Elternabend für Eltern der neuen Erstklässler",
  ]) {
    assert.equal(judgeEvent({ title }).ok, false, title);
  }
});

test("Einschulung is refused as enrolment, not as a Schulung", () => {
  // German compounds: `Schulung` without its word boundary matches inside `Einschulung`, and
  // the reason a row carries is what a human reads when auditing the rule.
  assert.equal(
    judgeEvent({ title: "Ökumenischer Gottesdienst zur Einschulung" }).reason,
    "school enrolment, not an open event",
  );
});

test("who published an event says nothing about what it is", () => {
  // The council publishes every calendar in this corpus; it also organises the village walk.
  assert.equal(
    judgeEvent({
      title: "Bürgerwanderung in Bergfelden",
      organizer: "Ortschaftsrat und Bürger für Bergfelden",
    }).ok,
    null,
  );
  assert.deepEqual(judgeEvent({ title: "Gemeinderatssitzung (ö/nö)" }), {
    ok: false,
    reason: "council business",
  });
});

test("but the organiser is the only evidence the hw_ rows carry", () => {
  // 479 harvested rows have no description at all. `Spielenachmittag` and `Modenschau` say
  // nothing; `Seniorentreff` says everything.
  assert.equal(judgeEvent({ title: "Spielenachmittag", organizer: "Seniorentreff" }).ok, false);
  assert.equal(judgeEvent({ title: "Wanderung", organizer: "Eschenbacher Seniorenrat" }).ok, false);
  assert.equal(judgeEvent({ title: "Wanderung" }).ok, null, "the same title alone is undecidable");
});

test("a description that states its audience outright is read", () => {
  assert.equal(
    judgeEvent({
      title: "Schläft es schon durch? – oder wie Familien gut durch die Nacht kommen",
      summary: "Dieser Vortrag soll wertvolle Informationen geben, um Familien zu unterstützen.",
    }).ok,
    false,
  );
  assert.equal(
    judgeEvent({
      title: "Die kleine Märchenstube für Genießer*innen",
      summary: "Xenia Busam erzählt uralte Märchen für Erwachsene.",
    }).ok,
    false,
  );
});

test("a description merely mentioning adults does not refuse the event", () => {
  // The narrowness is the point: this blurb says the story moves adults AND children.
  assert.notEqual(
    judgeEvent({
      title: "Der Grüffelo",
      summary: "Weltliteratur, die Erwachsene und Kinder berührt.",
    }).ok,
    false,
  );
});

test("undecidable is the common and honest answer", () => {
  for (const title of ["Offener Treff", "BücherEcke", "Maltreff im Forum", "Wochenmarkt", "Herbstmarkt"]) {
    assert.deepEqual(judgeEvent({ title }), { ok: null, reason: null }, title);
  }
});

test("the categories that make up most of a municipal calendar are refused", () => {
  const refused: Array<[string, string]> = [
    ["Altpapiersammlung", "civic collection"],
    ["Blutspende in Heimsheim", "civic collection"],
    ["Sprechtage der Deutschen Rentenversicherung", "consultation"],
    ["Mitgliederversammlung - NaturGÄU", "association business"],
    ["Seniorenausflug Gemeinde Weissach", "for seniors"],
    ["Vereins- und Betriebsschießen", "shooting"],
    ["Vortrag zum Reformationsfest", "talk or course"],
    ["After Work im Heilbad Hoheneck", "for adults"],
  ];
  for (const [title, reason] of refused) assert.deepEqual(judgeEvent({ title }), { ok: false, reason });
});

test("a talk aimed at the parent is refused, however many children it names", () => {
  for (const title of [
    "Hochsensible oder neurodivergente Kinder verstehen und begleiten",
    "Resilienz bei Kindern - wie Eltern innere Stärke fördern können",
    "Fit für die Schule: Wie Kinder sicher und entspannt starten",
    "Mehr Gelassenheit im Familienalltag",
    "Wie kann ich mein Kind begleiten, mehr Selbstvertrauen zu entwickeln",
    "Kostenlose Infoveranstaltung: Familienleistungen im Überblick",
  ]) {
    assert.equal(judgeEvent({ title }).ok, false, title);
  }
});

test("the same words in a DESCRIPTION mean the opposite", () => {
  // `Werkstatt für Kinder` sells itself to parents as `Freie Zeit für Eltern`. It is still a
  // children's workshop, which is why the parent-audience patterns read the title only.
  assert.equal(
    judgeEvent({ title: "Werkstatt für Kinder", summary: "Werkstatt für Kinder – Freie Zeit für Eltern" }).ok,
    true,
  );
});

test("a stated age settles it before the parent-audience patterns run", () => {
  // "Leo stark! Resilienz und Selbstbehauptung" is a course FOR five- to seven-year-olds, and
  // shares its subject with the Elternbildung evening two lines above.
  assert.equal(
    judgeEvent({
      title: "Leo stark! Resilienz und Selbstbehauptung",
      summary: "Leo stark! Resilienz und Selbstbehauptung für Kinder von 5-7 Jahren",
    }).ok,
    true,
  );
});

test("a child word does not carry an adult tasting", () => {
  // `Märchen` is a child marker; `Genussführung: MärchenZauber & WeinGenuss` is a wine walk.
  assert.deepEqual(judgeEvent({ title: "Genussführung: MärchenZauber & WeinGenuss" }), {
    ok: false,
    reason: "for adults",
  });
  // The village wine festival is somewhere a family goes, and stays undecided.
  assert.equal(judgeEvent({ title: "Weinfest" }).ok, null);
});

test("childcare and programme admin are refused, and they were the front of the deck", () => {
  // Every one of these runs for WEEKS, so `nextOccurrence` clamps it to today and it showed
  // as `heute` in the most prominent slot in the app. All four were wrong.
  for (const title of [
    "Sommerferien alle Kitas und Kernzeit",
    "Ferienprogramm",
    "Schülerferienprogramm",
    "Kinderferienbetreuung Sommerferien",
  ]) {
    assert.equal(judgeEvent({ title }).ok, false, title);
  }
});

test("a real afternoon inside a holiday programme survives", () => {
  // The programme pattern is anchored to the whole title, so a row that names an actual
  // activity is not swept up with the listing that contains it.
  assert.equal(
    judgeEvent({ title: "Ferienspaß für Kinder im Rahmen des Ferienprogrammes der Gemeinde Gäufelden" }).ok,
    true,
  );
});

test("an anchored pattern still anchors when an organiser is appended", () => {
  // The refusal loop matches against `title + "\n" + organizer`; `$` without the `m` flag
  // would then never match, and the rule would silently do nothing on exactly the rows that
  // carry an organiser.
  assert.equal(judgeEvent({ title: "Ferienprogramm", organizer: "Gemeinde Neufra" }).ok, false);
});

test("a stated audience decides in both directions, the way a stated age does", () => {
  // The Freilichtmuseum files this under its own FAMILIEN-FERIEN-PROGRAMM category, which
  // nothing in the title or the organiser says. Without reading it the row is undecided.
  const potter = { title: "Wir töpfern Baumgesichter", organizer: "mit Elke Adamek-Schrievers, Töpferin" };
  assert.equal(judgeEvent(potter).ok, null);
  assert.equal(judgeEvent({ ...potter, audience: "FAMILIEN-FERIEN-PROGRAMM" }).ok, true);

  // And the other way: `Sensen dengeln` says `Zielgruppe: Erwachsene`.
  assert.equal(judgeEvent({ title: "Sensen dengeln", audience: "Erwachsene" }).ok, false);
});

test("a mixed audience is not an adult audience", () => {
  // Real Zielgruppe line from the museum's Apfelernteaktion. Children are named, so the
  // `Erwachsene` in the same sentence must not refuse it.
  assert.equal(
    judgeEvent({
      title: "Apfelernteaktion",
      audience: "Erwachsene, Kinder, Familien, die die Streuobstwiesenpflege unterstützen möchten",
    }).ok,
    true,
  );
});

test("child words in a DESCRIPTION are still not an audience", () => {
  // The measured reason `audience` is a separate field: scanning descriptions for the same
  // words accepted 193 more upcoming events, nearly all of them like these two.
  assert.equal(
    judgeEvent({
      title: "BücherEcke",
      summary: "Den Schwerpunkt bilden Krimis, Romane, Biographien und Kinderbücher.",
    }).ok,
    null,
  );
  assert.equal(
    judgeEvent({
      title: "Martin Auer Quintett",
      summary: 'Ein Blick in die Jazzgeschichte zu Miles Davis „Kind of Blue“.',
    }).ok,
    null,
  );
});

// ── open to everyone ──────────────────────────────────────────────────────────────

/**
 * The third answer: nothing says children, nothing rules it out, and the KIND of event is one a
 * family goes to by nature. Labelled `open`, never `true` — the card says "Für alle", not
 * "für Kinder", because nobody stated an audience.
 */
test("an outing that is for everyone by its very kind is open, not accepted", () => {
  for (const title of [
    "Eninger Weihnachtsmarkt",
    "Lichtensteiner Weihnachtsmarkt",
    "Weihnachtsmarkt Bädle Höfen",
    "Adventsmarkt am Rathaus",
    "Christkindlesmarkt",
    "Weihnachtliches Figurentheater",
    "Marionettentheater: Der gestiefelte Kater",
    "Martinsumzug",
    "Spielzeugbasar im Gemeindehaus",
    "Osterfeuer der Feuerwehr",
    "Dorffest Bronnweiler",
    "Stadtfest Reutlingen",
    "Straßenfest in der Altstadt",
    "Sommerfest des Musikvereins",
    "Herbstfest",
    "Sommerfest im Grünen",
    "Eine Reise um die Welt – Liedertheater zum Mitsingen und Mitmachen",
    "Mitmachkonzert",
    "Mitmachtheater „Meister Eckhardt“",
    "Tag der offenen Tür bei der Feuerwehr",
  ]) {
    const v = judgeEvent({ title });
    assert.equal(v.ok, "open", title);
    assert.match(v.reason ?? "", /^open to everyone: /, title);
  }
});

test("a child word still accepts first: open never replaces a stated audience", () => {
  assert.equal(judgeEvent({ title: "Weihnachtliches Kaspertheater" }).ok, "open");
  assert.equal(judgeEvent({ title: "Kasperletheater" }).ok, true);
  assert.equal(judgeEvent({ title: "Kinderflohmarkt" }).ok, true);
  assert.equal(judgeEvent({ title: "Laternenlauf" }).ok, true);
  assert.equal(judgeEvent({ title: "Weihnachtsmarkt", summary: "ab 5 Jahren" }).ok, true);
});

test("a refusal always wins over an open kind", () => {
  assert.deepEqual(judgeEvent({ title: "Seniorenweihnachtsmarkt" }), { ok: false, reason: "for seniors" });
  assert.equal(judgeEvent({ title: "Weihnachtsmarkt", summary: "Glühweinabend ab 18 Jahren" }).ok, false);
  assert.equal(judgeEvent({ title: "Sommerfest mit Weinprobe" }).ok, false);
  assert.equal(judgeEvent({ title: "Stammtisch auf dem Weihnachtsmarkt" }).ok, false);
  assert.equal(judgeEvent({ title: "Weihnachtsmarkt", audience: "Erwachsene" }).ok, false);
});

test("a description mentioning a market does not make the event open", () => {
  // Measured: a city calendar's blurbs name its Weihnachtsmarkt beside a jazz session.
  assert.equal(
    judgeEvent({ title: "Session – Test the Jazz 69", summary: "Parallel zum Weihnachtsmarkt in der Altstadt." }).ok,
    null,
  );
});

test("an adults' night, a party or a party's fest, a trip to a market is not open", () => {
  for (const title of [
    "Sommerfest Party mit DJ",
    "Ü30-Party beim Herbstfest",
    "Sommerfest der CDU Pfullingen",
    "Sommerfest des SPD-Ortsvereins",
    "Sommerfest der Grünen",
    "Betriebliches Sommerfest",
    "Besuch Weihnachtsmarkt in Ludwigsburg",
    "Ausflug zum Weihnachtsmarkt unter Tage",
    "Adventskonzert im Rahmen des Winterbacher Weihnachtsmarkts",
    "Mitmach-Fahrradwerkstatt",
    "Verschwörung in der Soldatenstadt - eine Mitmach-Tour zwischen Wirtshaus und Kaserne",
  ]) {
    assert.equal(judgeEvent({ title }).ok === "open", false, title);
  }
});

test("a late start keeps an open kind undecided", () => {
  // A Stadtfest band at 21:00 is a night out; the same fest at 11:00 is a family afternoon.
  assert.equal(judgeEvent({ title: "Stadtfest", starts_at: "2026-07-04T21:00:00+02:00" }).ok, null);
  assert.equal(judgeEvent({ title: "Stadtfest", starts_at: "2026-07-04T11:00:00+02:00" }).ok, "open");
  assert.equal(judgeEvent({ title: "Stadtfest", starts_at: "2026-07-04", all_day: true }).ok, "open");
});

test("a market or open day for adults by its name is not open", () => {
  for (const title of [
    "Weinmarkt", "Antikmarkt", "Wochenmarkt", "Bauernmarkt", "Kunsthandwerkermarkt",
    "Tag der offenen Tür am Gymnasium", "Tag der offenen Tür im Pflegeheim",
    "Weinfest", "Oktoberfest", "Feuerwehrfest",
  ]) {
    assert.equal(judgeEvent({ title }).ok, null, title);
  }
});

test("a festival, a stage programme or a care home's fest is not 'open to everyone'", () => {
  for (const title of [
    "Sommerfestival Open Air Konzert",
    "Herbstfestival Jazz",
    "Stadtfest-Rockbühne: Metal Night",
    "Stadtfest Bühnenprogramm am Samstag",
    "Sommerfest des Pflegeheims",
    "Sommerfest Hospiz",
    "Weihnachtsmarkt im Pflegeheim",
    "Herbstfest Rocknacht",
  ]) {
    assert.equal(judgeEvent({ title }).ok, null, title);
  }
  for (const title of ["Sommerfest", "Stadtfest Metzingen", "Herbstfest der Feuerwehr", "Weihnachtsmarkt", "Rocky Horror am Stadtfest"]) {
    assert.equal(judgeEvent({ title }).ok, "open", title);
  }
});

test("a Kinder- compound that is not about children is not an acceptance", () => {
  // Pfullingen, 2026-12-04: an adult culture trip to the childhood homes of famous Swabians.
  assert.notEqual(judgeEvent({ title: "Kulturfahrt: Kinderstuben berühmter Schwaben: Trossingen" }).ok, true);
  for (const title of [
    "Gute Kinderstube im Berufsleben",
    "Sprechzeit der Kinderärztin",
    "Kinderwunsch - Informationen zur Behandlung",
    "Kindergeld und Elterngeld richtig beantragen",
    "Neues aus der Kinderheilkunde",
    "Kindergarten-Anmeldung 2027/28",
  ]) {
    assert.notEqual(judgeEvent({ title }).ok, true, title);
  }
});

test("the Kinderschutzbund organises children's events, and a Kinderstube can be a Wildpark's", () => {
  for (const title of [
    "Kinderschutzbund Flohmarkt",
    "Kinderschutzbund: Spielenachmittag",
    "Kinderstube im Wildpark",
  ]) {
    assert.equal(judgeEvent({ title }).ok, true, title);
  }
  assert.notEqual(judgeEvent({ title: "Kulturfahrt: Kinderstuben berühmter Schwaben: Trossingen" }).ok, true);
});

test("an adult trip is refused unless it names children in its own right", () => {
  assert.equal(judgeEvent({ title: "Studienreise nach Burgund" }).ok, false);
  assert.equal(judgeEvent({ title: "Kulturfahrt nach Ulm" }).ok, false);
  assert.equal(judgeEvent({ title: "Kulturfahrt für Familien zum Bauernhofmuseum" }).ok, true);
});

test("real children's events stay accepted", () => {
  for (const title of ["Kindertheater: Der Grüffelo", "Kinderflohmarkt", "Basteln für Kinder"]) {
    assert.equal(judgeEvent({ title }).ok, true, title);
  }
});
