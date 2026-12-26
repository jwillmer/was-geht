import { test } from "node:test";
import assert from "node:assert/strict";

import {
  costOf, creditText, eventOff, factRows, licenceDeed, mapillaryAt, mapsSearch, MEDIA_WIDTHS, photoCredit, pictures, reminderPhrase, rowMeta, thumb,
  withinBudget,
} from "./format.js";

/**
 * The rendition-or-remote decision, which is the one that decides whether a phone shows a
 * photograph or a generated field.
 */

test("a stored rendition is asked for at a width the store actually wrote", () => {
  assert.equal(thumb("https://example.invalid/a.jpg", 96, "ab12cd"), "/media/ab12cd-480.webp");
  assert.equal(thumb("https://example.invalid/a.jpg", 900, "ab12cd"), "/media/ab12cd-1080.webp");
  // Past the largest rendition, the largest is still the right answer.
  assert.equal(
    thumb("https://example.invalid/a.jpg", 4000, "ab12cd"),
    `/media/ab12cd-${MEDIA_WIDTHS[MEDIA_WIDTHS.length - 1]}.webp`,
  );
});

test("with no rendition the remote URL is used, over https, sized where it can be", () => {
  assert.equal(thumb("http://example.invalid/a.jpg", 900), "https://example.invalid/a.jpg");
  assert.equal(
    thumb("https://commons.example/Special:FilePath/X.jpg", 480),
    "https://commons.example/Special:FilePath/X.jpg?width=480",
  );
  assert.equal(thumb(null, 900), null);
});

test("a row with a rendition still carries the remote URL as a fallback", () => {
  // `local_path` says the store wrote a file; it does not say the file is on THIS machine. A
  // fresh container has every stem from the seed and no `data/media` at all, so without this
  // every card on every phone drops to the generated field while holding the address of a real
  // photograph.
  const [shot] = pictures(
    { images: [{ url: "https://example.invalid/a.jpg", local_path: "ab12cd", tier: "press" }] },
    1080,
  );
  assert.equal(shot.url, "/media/ab12cd-1080.webp", "ours first — it is smaller and local");
  assert.equal(shot.fallback, "https://example.invalid/a.jpg", "and the source is kept");
});

test("a row with no rendition has nothing to fall back TO, and says so", () => {
  // `url` is already the remote one here. A fallback equal to it would retry the same request.
  const [shot] = pictures(
    { images: [{ url: "https://example.invalid/a.jpg", local_path: null, tier: "press" }] },
    1080,
  );
  assert.equal(shot.url, "https://example.invalid/a.jpg");
  assert.equal(shot.fallback, null);
});

test("with no photograph at all, the generated card is the only entry", () => {
  const list = pictures({ images: [] }, 1080);
  assert.equal(list.length, 1);
  assert.equal(list[0].url, null);
  assert.equal(list[0].fallback, null);
  assert.equal(list[0].kind, "Kein Foto");
});

test("a card that HAS a photograph does not get a blank one after it", () => {
  // The hero counts entries to decide whether to show dots and invite a tap. An unconditional
  // generated card made every illustrated card advertise a second picture that was the empty
  // field — 744 published cards, one wasted tap each.
  const list = pictures(
    { images: [{ url: "https://example.invalid/a.jpg", local_path: null, tier: "press" }] },
    1080,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].url, "https://example.invalid/a.jpg");
});

test("two photographs are two entries, still with nothing appended", () => {
  const list = pictures(
    {
      images: [
        { url: "https://example.invalid/a.jpg", tier: "wikimedia" },
        { url: "https://example.invalid/b.jpg", tier: "web" },
      ],
    },
    1080,
  );
  assert.equal(list.length, 2);
});

test("the Google Maps link searches by name and town, and never repeats the town", () => {
  const q = (o) => new URL(mapsSearch(o)).searchParams.get("query");
  assert.equal(q({ name: "Grillplatz", municipality: "Mössingen" }), "Grillplatz, Mössingen");
  assert.equal(q({ name: "Freibad (Tübingen)", municipality: "Tübingen" }), "Freibad (Tübingen)");
  assert.equal(q({ name: "Burg Hölnstein", municipality: null }), "Burg Hölnstein");
  assert.ok(mapsSearch({ name: "A & B", municipality: "X" }).startsWith("https://www.google.com/maps/search/?api=1&query="));
});

test("the Mapillary link opens the place's coordinates, and is absent without them", () => {
  assert.equal(mapillaryAt({ lat: 48.4269728, lon: 9.248521 }),
    "https://www.mapillary.com/app/?lat=48.426973&lng=9.248521&z=17");
  assert.equal(mapillaryAt({ lat: null, lon: 9.2 }), null);
  assert.equal(mapillaryAt({}), null);
});

// ── the credit line ───────────────────────────────────────────────────────────────

test("a Commons photograph is credited with author, licence deed and file page", () => {
  const c = photoCredit({
    tier: "wikimedia", rights: "free", licence: "CC BY-SA 4.0", author: "Harke",
    attribution: "Harke / Wikimedia Commons (CC BY-SA 4.0)",
    source_url: "https://commons.wikimedia.org/wiki/File:Burg_Waldenstein.jpg",
  });
  assert.deepEqual(c.parts, [
    { text: "© Harke" },
    { text: "CC BY-SA 4.0", href: "https://creativecommons.org/licenses/by-sa/4.0/" },
    { text: "Wikimedia Commons", href: "https://commons.wikimedia.org/wiki/File:Burg_Waldenstein.jpg" },
  ]);
  assert.equal(c.free, true);
});

test("a Special:FilePath source is linked to the file page, which states the licence", () => {
  const c = photoCredit({
    tier: "wikimedia", rights: "free", licence: "CC BY 3.0", author: "A",
    source_url: "http://commons.wikimedia.org/wiki/Special:FilePath/Ruine%20Hornstein%202.jpg",
  });
  assert.equal(c.parts[2].href, "https://commons.wikimedia.org/wiki/File:Ruine_Hornstein_2.jpg");
  const bad = photoCredit({
    tier: "wikimedia", rights: "free", licence: "CC BY 3.0", author: "A",
    source_url: "https://commons.wikimedia.org/wiki/Special:FilePath/100%_Natur.jpg",
  });
  assert.equal(bad.parts[2].href, "https://commons.wikimedia.org/wiki/Special:FilePath/100%_Natur.jpg", "a bad escape keeps the stored link");
});

test("with no author the attribution stands in, but never the archive's own name", () => {
  const c = photoCredit({
    tier: "destination_one", rights: "free", licence: "CC BY 4.0", author: null,
    attribution: "Remstal Tourismus e.V.", source_url: "https://meta.et4.de/rest.ashx/detail/x",
  });
  assert.equal(creditText(c), "© Remstal Tourismus e.V. · CC BY 4.0 · Tourismus-Open-Data");
  assert.equal(c.parts[2].href, "https://meta.et4.de/rest.ashx/detail/x");

  // 14 Commons rows know neither: "© Wikimedia Commons" would credit the shelf.
  const bare = photoCredit({
    tier: "wikimedia", rights: "free", licence: null, author: null, attribution: "Wikimedia Commons",
    source_url: "http://commons.wikimedia.org/wiki/Special:FilePath/X.jpg",
  });
  assert.equal(creditText(bare), "Lizenz unbekannt · Wikimedia Commons");
  assert.equal(bare.free, false, "a credit that cannot name author and licence is not publishable");
});

test("an unknown licence string is shown as it is, without a link", () => {
  const c = photoCredit({
    tier: "destination_one", rights: "free", licence: "CC-BY-SA", author: "Jana R.",
    source_url: "https://meta.et4.de/x",
  });
  assert.deepEqual(c.parts[1], { text: "CC-BY-SA" });
  assert.equal(c.free, true);
});

test("Panoramax and Mapillary are named and linked as the source", () => {
  const pano = photoCredit({
    tier: "mapillary", rights: "free", licence: "CC BY-SA 4.0", author: "Kim",
    source_url: "https://api.panoramax.xyz/api/pictures/abc",
  });
  assert.deepEqual(pano.parts[2], { text: "Panoramax", href: "https://api.panoramax.xyz/api/pictures/abc" });
  const mly = photoCredit({
    tier: "mapillary", rights: "free", licence: "CC BY-SA 4.0", author: "Lou",
    source_url: "https://www.mapillary.com/app/?pKey=123",
  });
  assert.equal(creditText(mly), "© Lou · CC BY-SA 4.0 · Mapillary");
  assert.equal(mly.parts[2].href, "https://www.mapillary.com/app/?pKey=123");
});

test("an unverified web picture says where it was found and that it is not licensed", () => {
  const c = photoCredit({
    tier: "web", rights: "unverified", licence: null, author: null, attribution: "© Peter P.",
    source_url: "https://www.ludwigsburg.de/site/x",
  });
  assert.deepEqual(c.parts, [
    { text: "© Peter P." }, // the publisher's own Bildnachweis, kept
    { text: "Foto: ludwigsburg.de" },
    { text: "nicht frei lizenziert" },
  ]);
  assert.equal(c.free, false);
  assert.ok(c.parts.every((p) => !p.href), "no link: half of these are Google Maps place URLs");
  const maps = photoCredit({ tier: "web", rights: "unverified", source_url: "https://www.google.com/maps/place/x" });
  assert.equal(creditText(maps), "Foto: Google Maps · nicht frei lizenziert");
});

test("a generated picture is labelled as one, and pictures() puts that over it, not under", () => {
  const c = photoCredit({ tier: "generated", rights: "free" });
  assert.equal(creditText(c), "KI-generiert · kein echtes Foto");
  const [shot] = pictures({ images: [{ url: "https://x/g.webp", tier: "generated", rights: "free" }] });
  assert.equal(shot.notice, "KI-generiert · kein echtes Foto");
  assert.equal(shot.credit, null);
});

test("public-domain work carries no ©", () => {
  const c = photoCredit({
    tier: "wikimedia", rights: "free", licence: "CC0", author: "Hans",
    source_url: "https://commons.wikimedia.org/wiki/File:H.jpg",
  });
  assert.equal(creditText(c), "Hans · CC0 · Wikimedia Commons");
});

test("licence strings map to their deeds, and only exact ones", () => {
  assert.equal(licenceDeed("CC BY-SA 3.0 de"), "https://creativecommons.org/licenses/by-sa/3.0/de/");
  assert.equal(licenceDeed("CC BY 2.5"), "https://creativecommons.org/licenses/by/2.5/");
  assert.equal(licenceDeed("CC0"), "https://creativecommons.org/publicdomain/zero/1.0/");
  assert.equal(licenceDeed("Public domain"), "https://creativecommons.org/publicdomain/mark/1.0/");
  assert.equal(licenceDeed("CC-BY-SA"), null, "no version, no deed");
  assert.equal(licenceDeed("CC BY-NC 4.0"), null);
  assert.equal(licenceDeed("CC BY-SA 4.0 de"), null, "4.0 has no ports");
  assert.equal(licenceDeed(null), null);
});

test("the deck's flat card shape carries its credit through pictures()", () => {
  const [shot] = pictures({
    image: "https://upload.wikimedia.org/a.jpg", image_tier: "wikimedia", image_rights: "free",
    image_licence: "CC BY 4.0", image_author: "Ana",
    image_source_url: "https://commons.wikimedia.org/wiki/File:A.jpg",
  });
  assert.equal(creditText(shot.credit), "© Ana · CC BY 4.0 · Wikimedia Commons");
});

test("an organiser's stand-in picture is not labelled as a photo BY the organiser", () => {
  const [shot] = pictures(
    { images: [{ url: "https://example.invalid/a.jpg", tier: "commons", subject: "host" }] },
    1080,
  );
  assert.equal(shot.kind, "Foto aus der Gegend");
  assert.equal(shot.borrowed, true);
});

test("a bell promises a reminder only where this phone will ring, and only while it still can", () => {
  const morning = new Date(2026, 11, 10, 9);
  const evening = new Date(2026, 11, 10, 19);
  for (const [day, rings, now, want] of [
    ["2026-12-14", true, morning, "Erinnerung am Vortag um 18 Uhr"],
    ["2026-12-11", true, morning, "Erinnerung heute um 18 Uhr"],
    ["2026-12-11", true, evening, null],
    ["2026-12-14", false, morning, null],
    ["2026-12-10", true, morning, "läuft heute"],
  ]) assert.equal(reminderPhrase({ next_occurrence: day }, rings, now), want, `${day} ${rings}`);
});

test("a Termin that is off says so, the certain word before the vague one", () => {
  for (const [flags, title] of [
    [{}, undefined],
    [{ cancelled: false, postponed: false, withdrawn: false }, undefined],
    [{ cancelled: true }, "Fällt aus"],
    [{ cancelled: true, withdrawn: true, postponed: true }, "Fällt aus"],
    [{ postponed: true }, "Verschoben"],
    [{ postponed: true, withdrawn: true }, "Steht nicht mehr im Kalender des Veranstalters"],
  ]) assert.equal(eventOff(flags)?.title, title, JSON.stringify(flags));
});

test("a place is called kostenlos only where that is recorded, and „Nur kostenlos“ leaves out what may charge", () => {
  // admission and what is recorded; the card, the place's own page, „Nur kostenlos“, „bis 10 €“
  for (const [item, card, page, free, under10] of [
    [{ admission: "free", cost_adult_cents: 0 }, "kostenlos", "kostenlos", true, true],
    [{ admission: "price", cost_adult_cents: 600, cost_child_cents: 350 }, "Eintritt 6 €", "6 € · Kind 3,50 €", false, true],
    [{ admission: "price", cost_adult_cents: 1200, cost_child_cents: 0 }, "Eintritt 12 €", "12 € · Kind kostenlos", false, false],
    [{ admission: "price", cost_note: "Erwachsene 4,50 €, Kinder 2 €" }, "Eintritt 4,50 €", "Erwachsene 4,50 €, Kinder 2 €", false, true],
    [{ admission: "price", cost_adult_cents: 450, cost_note: "4.50 EUR/person;3.50 EUR/child" }, "Eintritt 4,50 €", "4,50 €", false, true],
    [{ admission: "price", cost_note: "kostenpflichtig, Betrag unbekannt" }, "Eintritt", "kostet etwas, den Betrag kennen wir nicht", false, false],
    [{ admission: "open_ground" }, "", "wissen wir nicht", true, true],
    [{ admission: "usually_charged" }, "Eintritt möglich", "wissen wir nicht. Solche Orte kosten oft etwas.", false, false],
    [{ admission: "unknown" }, "", "wissen wir nicht", false, false],
    [{ admission: "unknown", cost_note: "Spende" }, "", "Spende", false, false],
    // A card this phone stored before the server sent the field.
    [{}, "", "wissen wir nicht", false, false],
  ]) {
    const said = JSON.stringify(item);
    assert.equal(costOf(item).label, card, said);
    assert.equal(factRows({ ...item, facts: item }).known.find((k) => k.label === "Eintritt").value, page, said);
    assert.equal(withinBudget(item, 0), free, said);
    assert.equal(withinBudget(item, 10), under10, said);
    assert.doesNotMatch(rowMeta(item), /frei|undefined/, said);
  }
});

test("the page asks about admission only while nobody has recorded it", () => {
  const asks = (detail) => factRows(detail).open.some((q) => q.field === "cost_note");
  for (const [admission, facts, want] of [
    ["open_ground", {}, true], ["usually_charged", {}, true], ["unknown", {}, true],
    ["free", {}, false], ["price", {}, false], ["free", { cost_note: "kostenlos" }, false],
  ]) assert.equal(asks({ admission, facts }), want, admission);
  // An answer taken back on this phone, before the server heard of it.
  const back = factRows({ admission: "unknown", facts: { cost_note: null }, field_layers: { cost_note: "human" } });
  assert.ok(back.open.some((q) => q.field === "cost_note"));
  assert.equal(back.known.find((k) => k.label === "Eintritt").byUs, false);
});

test("a Termin is kostenlos only when its announcement says that and nothing else", () => {
  for (const [price, label, free] of [
    [null, "Preis nicht angegeben", false],
    ["Eintritt frei", "kostenlos", true],
    ["kostenlos", "kostenlos", true],
    ["5 € / Kind 3 €", "€", false],
    ["70,- € zzgl. Museumseintritt", "€€€", false],
    ["Museumseintritt", "Museumseintritt", false],
    ["Freier Eintritt für alle, die beim Ernten mithelfen!", "Preis: siehe Ankündigung", false],
  ]) {
    const ev = { kind: "event", price };
    assert.equal(costOf(ev).label, label, price);
    assert.equal(withinBudget(ev, 0), free, price);
  }
});
