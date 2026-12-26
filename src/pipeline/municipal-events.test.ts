import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  contaoLabelEnd,
  documentBase,
  hwMapsAddress,
  germanDate,
  icsInstant,
  parseContaoEpoch,
  parseContaoMicrodata,
  parseFamily,
  parseHwTypo3,
  parseIcs,
  parseJsonLd,
} from "./sources/municipal-events.ts";
import { effectiveEnd } from "../core/time.ts";
import { robotsAllows } from "./stages/harvest-events.ts";

/**
 * Every fixture below is markup copied from the real page it names, whitespace and all, not
 * markup the author imagined. That is not pedantry: the first draft of this file invented
 * `&ndash;` where Eningen writes a literal en dash and invented `&auml;` where
 * Walddorfhäslach writes a literal ä, and an invented fixture proves only that the author is
 * consistent with themselves. It did still find two real bugs — see `clean` and
 * `TEMPLATE_DATE_SUFFIX` — but it found them by accident.
 *
 * The one thing measured rather than copied is the entity coverage: the named references
 * asserted below were counted across the 66 cached calendar pages.
 */

const BASE = "https://www.example.de/veranstaltungen";

// ───────────────────────────────────────────────────────── Contao microdata (Eningen)

const ENINGEN = `
<td class="active">
  <div class="header" tabindex="0">2</div>
  <div>
    <div class="event cal_2 upcoming" itemscope itemtype="http://schema.org/Event">\r
      <a href="/aktuelles/veranstaltungskalender/veranstaltung/wochenmarkt-4.html" title="Wochenmarkt (Mittwoch, 02.09.2026, 07:00–13:00)" itemprop="url"><span itemprop="name">Wochenmarkt</span></a>\r
    </div>\r
  </div>
</td>
  \t<div class="event box_solid">\r
\t  <h4 itemprop="name"><a href="/aktuelles/veranstaltungskalender/veranstaltung/wochenmarkt-4.html">Wochenmarkt</a></h4>\r
\t  <p><time datetime="2026-09-02T07:00:00+02:00" itemprop="startDate">02.09.2026, 07:00–13:00</time></p>\r
\t  <div class="ce_text block" itemprop="description">\r
\t      <p>Klima- und Umweltforum Eningen</p>\t  </div>\r
\t   \t    <p class="location">Ort: zwischen den Rathäusern</p>\r
\t\t \r
\t</div>\t<div class="event box_solid">\r
\t  <h4 itemprop="name"><a href="/aktuelles/veranstaltungskalender/veranstaltung/gebirgstour-ammergebirge.html">Gebirgstour Ammergebirge</a></h4>\r
\t  <p><time datetime="2026-09-05" itemprop="startDate">05.09.2026–07.09.2026</time></p>\r
\t  <div class="ce_text block" itemprop="description">\r
\t      <p>SAV Mehrtägige Gebirgswanderung.</p>\t  </div>\r
\t</div>\t<div class="event box_solid">\r
\t  <h4 itemprop="name"><a href="/aktuelles/veranstaltungskalender/veranstaltung/clubabend.html">Clubabend Tennisverein</a></h4>\r
\t  <p><time datetime="2026-09-09T18:00:00+02:00" itemprop="startDate">09.09.2026, 18:00</time></p>\r
\t</div>`;

test("Contao microdata: title, start, venue and the description come off the block", () => {
  const events = parseContaoMicrodata(ENINGEN, BASE);
  // Three list blocks. The month-grid block at the top of the same page carries the SAME
  // event with no <time> element at all, and is not counted twice.
  assert.equal(events.length, 3);
  const markt = events[0]!;
  assert.equal(markt.title, "Wochenmarkt");
  assert.equal(markt.startsAt, "2026-09-02T07:00:00+02:00");
  assert.equal(markt.venueText, "zwischen den Rathäusern");
  assert.equal(markt.summary, "Klima- und Umweltforum Eningen");
  assert.equal(markt.allDay, false);
});

test("Contao microdata: the END lives in the label, not the datetime attribute", () => {
  const [markt, tour, clubabend] = parseContaoMicrodata(ENINGEN, BASE);
  // "07:00–13:00" — an end time on the start's own date.
  assert.equal(markt!.endsAt, "2026-09-02T13:00:00+02:00");
  // "05.09.2026–07.09.2026" — a multi-day, all-day range.
  assert.equal(tour!.endsAt, "2026-09-07");
  assert.equal(tour!.allDay, true);
  // "18:00" with no end. NULL is the correct value; 72 of Eningen's 134 look like this.
  assert.equal(clubabend!.endsAt, null);
});

test("a Contao label that states no end yields null rather than a guessed duration", () => {
  assert.equal(contaoLabelEnd("2026-09-09T18:00:00+02:00", "09.09.2026, 18:00"), null);
  assert.equal(contaoLabelEnd("2026-09-09", "09.09.2026"), null);
});

// ─────────────────────────────────────────────── Contao epoch pair (Walddorfhäslach)

const WALDDORF = `
<a href="unsere-gemeinde/kulturkalender-terminplan/event/kraemermarkt-in-der-hauptstrasse-1749.html?day=20260910&amp;times=1788991200,1789077599" title="Krämermarkt in der Hauptstraße (Donnerstag, 10.09.2026)">Krämermarkt</a>
<a href="unsere-gemeinde/kulturkalender-terminplan/event/bilderbuchkino-das-apfelgeheimnis-von-haus-nr-8anmeldung-erforderlich.html?day=20260911&amp;times=1789131600,1789131600" title="Bilderbuchkino „Das Apfelgeheimnis von Haus Nr. 8“AUSGEBUCHT (Freitag, 11.09.2026, 15:00)">Bilderbuchkino</a>
<a href="unsere-gemeinde/kulturkalender-terminplan/event/gemeinderatssitzung-oe-noe-1766.html?day=20260924&amp;times=1790265600,1790265600" title="Gemeinderatssitzung (ö/nö) (Donnerstag, 24.09.2026, 18:00)">Gemeinderatssitzung</a>`;

test("Contao epoch: both instants come from the times pair", () => {
  const events = parseContaoEpoch(WALDDORF, "https://www.walddorfhaeslach.com/");
  assert.equal(events.length, 3);
  const markt = events[0]!;
  assert.equal(markt.title, "Krämermarkt in der Hauptstraße");
  assert.equal(markt.startsAt, new Date(1788991200 * 1000).toISOString());
  assert.equal(markt.endsAt, new Date(1789077599 * 1000).toISOString());
  // 1788991200 -> 1789077599 is 86 399 s: this template's way of saying "all day".
  assert.equal(markt.allDay, true);
  assert.equal(events[1]!.allDay, false);
});

test("the template's own date suffix is stripped even when a clock time follows it", () => {
  // A timed event writes "(Freitag, 11.09.2026, 15:00)", so a pattern anchoring the date to
  // the closing bracket strips none of them: 89 of Walddorfhäslach's 152 titles came out of
  // the first draft still carrying a parenthesised date.
  const events = parseContaoEpoch(WALDDORF, "https://www.walddorfhaeslach.com/");
  assert.equal(events[1]!.title, "Bilderbuchkino „Das Apfelgeheimnis von Haus Nr. 8“AUSGEBUCHT");
});

test("a bracket the municipality wrote is not mistaken for the template's date suffix", () => {
  const events = parseContaoEpoch(WALDDORF, "https://www.walddorfhaeslach.com/");
  assert.equal(events[2]!.title, "Gemeinderatssitzung (ö/nö)");
});

// ─────────────────────────────────────────────── where a relative link actually points

/**
 * The page as the harvest really sees it: a `<base>` tag, and an address that is NOT the site
 * root. Every test above passes the root as the base and so could never have caught this —
 * the fixture was real markup but the second argument was a convenience the harvest never
 * passes. **A real fixture with an invented caller is still an invented test.**
 */
const WALDDORF_PAGE = "https://www.walddorfhaeslach.com/unsere-gemeinde/kulturkalender-terminplan.html";
const WALDDORF_DOC = `<html><head><base href="https://www.walddorfhaeslach.com/" /></head><body>${WALDDORF}</body></html>`;

test("documentBase prefers the page's own <base href> over its address", () => {
  assert.equal(documentBase(WALDDORF_DOC, WALDDORF_PAGE), "https://www.walddorfhaeslach.com/");
  // No tag is not an error; the page's address is the fallback the standard specifies.
  assert.equal(documentBase("<html><head></head></html>", WALDDORF_PAGE), WALDDORF_PAGE);
});

test("a relative event link resolves against <base>, not against the calendar page", () => {
  // Resolved against the page, `unsere-gemeinde/...` doubles the first segment and the result
  // 301s to the town's front page. That was the state of all 152 stored Walddorfhäslach links.
  const events = parseFamily("contao_epoch", WALDDORF_DOC, WALDDORF_PAGE);
  const url = events[0]!.url!;
  assert.equal(
    url.split("?")[0],
    "https://www.walddorfhaeslach.com/unsere-gemeinde/kulturkalender-terminplan/event/kraemermarkt-in-der-hauptstrasse-1749.html",
  );
  assert.ok(!url.includes("unsere-gemeinde/unsere-gemeinde"), "first segment must not double");
});

test("the query string is HTML, so &amp; is decoded before it becomes a URL", () => {
  // Otherwise the link carries a parameter literally named `amp;times`.
  const url = parseFamily("contao_epoch", WALDDORF_DOC, WALDDORF_PAGE)[0]!.url!;
  assert.ok(url.includes("&times=1788991200,1789077599"), url);
  assert.ok(!url.includes("amp;"), url);
});


// ────────────────────────────────────────────────────────── hw_ TYPO3 (54 towns)

const HW = `
<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__3455" data-has-outside-image="false">
  <div class="hw_record__header"><h3 class="hw_record__title"><span>Altpapiersammlung</span></h3></div>
  <div class="hw_record__value hw_record__date hw_iconlist"><i class="fa-calendar-days"></i><span class="sr-only">Datum</span><span class="hw_record__value__text hw_iconlist__text">18.09.2026 bis 19.09.2026</span></div>
  <div class="hw_record__value hw_record__time hw_record__time--allDay hw_iconlist"><span class="sr-only">Uhrzeit</span><span class="hw_record__value__text hw_iconlist__text">Ganztägig</span></div>
  <div class="hw_record__value hw_record__organizer hw_iconlist"><span class="sr-only">Veranstalter</span><span class="hw_record__value__text hw_iconlist__text">Liederkranz Unterlenningen</span></div>
  <div class="hw_record__value hw_record__simpleLocation hw_iconlist"><span class="sr-only">Ort</span><span class="hw_record__value__text hw_iconlist__text">Ev. Gemeindehaus Brucken</span></div>
</div>
<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__1808">
  <div class="hw_record__header"><h3 class="hw_record__title"><span>Blutspende</span></h3></div>
  <div class="hw_record__value hw_record__date hw_iconlist"><span class="sr-only">Datum</span><span class="hw_record__value__text hw_iconlist__text">02.09.2026</span></div>
  <div class="hw_record__value hw_record__time hw_iconlist"><span class="sr-only">Uhrzeit</span><span class="hw_record__value__text hw_iconlist__text">14:30 Uhr bis 19:30 Uhr</span></div>
  <div class="hw_record__value hw_record__simpleLocation hw_iconlist"><span class="sr-only">Ort</span><span class="hw_record__value__text hw_iconlist__text">Gemeindehalle</span></div>
</div>
<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__698" data-has-outside-image="false"><div class="hw_record__content"><div class="hw_record__header"><h3 class="hw_record__title"><span>Feierabendhock mit den Polkafreunden Hörschag</span></h3><div class="hw_record__categories__wrap"><span class="hw_tag hw_tag--active hw_tag--rounded hw_record__categories--26">Feiern, Feste &amp; Geselligkeit</span></div></div><div class="hw_record__details"><div class="hw_record__details__content"><div class="hw_record__value hw_record__date hw_iconlist"><i class="fa-calendar-days hw_iconlist__icon hw_record__value__icon far" title="Datum" aria-hidden="true"></i><span class="sr-only">Datum</span><span class="hw_record__value__text hw_iconlist__text">02.09.2026</span></div><div class="hw_record__value hw_record__time hw_iconlist"><i class="fa-clock hw_iconlist__icon hw_record__value__icon far" title="Uhrzeit" aria-hidden="true"></i><span class="sr-only">Uhrzeit</span><span class="hw_record__value__text hw_iconlist__text">18:00 Uhr</span></div></div></div></div></div>`;

test("the record's Apple Maps link yields a street address the geocoder can use", () => {
  // The template squeezes the spaces out: `Tomerdinger Straße17,89160Dornstadt`.
  const q = (v: string) => `<a href="https://maps.apple.com/?q=${v}">Karte</a>`;
  assert.equal(
    hwMapsAddress(q("Kindertriathlon,Tomerdinger Stra%C3%9Fe17,89160Dornstadt")),
    "Tomerdinger Straße 17, 89160 Dornstadt",
  );
  assert.equal(
    hwMapsAddress(q("Gottesdienst mit Kirchencaf%C3%A9,Scheffelstra%C3%9Fe10,72805Lichtenstein")),
    "Scheffelstraße 10, 72805 Lichtenstein",
  );
});

test("a title carrying its own comma does not shift the address fields", () => {
  // Read from the END, because 40-odd titles look like this one.
  assert.equal(
    hwMapsAddress('<a href="https://maps.apple.com/?q=Radrennen: Peter Sch%C3%A4fer Neckar Cup, ALB GOLD,Heiliger Brunnen,72654Neckartenzlingen">x</a>'),
    "Heiliger Brunnen, 72654 Neckartenzlingen",
  );
});

test("a street with no house number is passed on, not invented", () => {
  // 24 of the 213 look like this. `venueAddress` is the one place that decides addressability,
  // so this returns the street and lets that refusal happen once, in one place.
  assert.equal(
    hwMapsAddress('<a href="https://maps.apple.com/?q=Feierabendhock,Rathausplatz,72805Lichtenstein">x</a>'),
    "Rathausplatz, 72805 Lichtenstein",
  );
});

test("an empty address field yields null rather than a postcode-shaped guess", () => {
  // 12 of the 213: `Kirche im Grünen auf dem Hohenneuffen,,`
  assert.equal(hwMapsAddress('<a href="https://maps.apple.com/?q=Kirche im Gr%C3%BCnen,,">x</a>'), null);
  assert.equal(hwMapsAddress('<a href="https://maps.apple.com/?q=Jahreskonzert,,Hundersingen">x</a>'), null);
  assert.equal(hwMapsAddress("<div>no link at all</div>"), null);
});

test("the venue keeps its name and gains the address, and never says the street twice", () => {
  const block = `<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__506">
    <h3 class="hw_record__title"><span>Kindertriathlon</span></h3>
    <div class="hw_record__date"><span>04.09.2026</span></div>
    <div class="hw_record__simpleLocation"><span>Hallenbad Dornstadt</span></div>
    <a href="https://maps.apple.com/?q=Kindertriathlon,Tomerdinger Stra%C3%9Fe17,89160Dornstadt">Karte</a>
    <a href="https://www.openstreetmap.org/?mlat=48.46775305&amp;mlon=9.94111998">Karte</a>
  </div>`;
  const [ev] = parseHwTypo3(block, "https://www.dornstadt.de/x/seite-1/suche-none");
  assert.equal(ev!.venueText, "Hallenbad Dornstadt, Tomerdinger Straße 17, 89160 Dornstadt");
  // And the point the town itself published, not a geocode of the string above it.
  assert.equal(ev!.lat, 48.46775305);
  assert.equal(ev!.lon, 9.94111998);
});

test("a record with no OSM link carries no coordinate at all", () => {
  // 381 of the 529 blocks. Absent is the honest answer; the writer leaves them on the centroid.
  const block = `<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__77">
    <h3 class="hw_record__title"><span>Ferienspa&szlig;</span></h3>
    <div class="hw_record__date"><span>04.09.2026</span></div>
  </div>`;
  const [ev] = parseHwTypo3(block, "https://www.dornstadt.de/x/seite-1/suche-none");
  assert.equal(ev!.lat, undefined);
  assert.equal(ev!.lon, undefined);
});

test("an hw_ record links to its own page, picked by the id the block carries", () => {
  // The block also holds the organiser's website, an Apple Maps link and an OSM link. Taking
  // "the first href that looks like a page" would hand the family the Verein, not the Termin.
  const block = `<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__506">
    <h3 class="hw_record__title"><span>Kindertriathlon</span></h3>
    <div class="hw_record__date"><span>04.09.2026</span></div>
    <div class="hw_record__time"><span>13:00 Uhr</span></div>
    <a href="https://sfd-dornstadt.de/">Zur Website</a>
    <a href="https://maps.apple.com/?q=Kindertriathlon,Tomerdinger Stra&szlig;e17,89160Dornstadt">Karte</a>
    <a href="https://www.openstreetmap.org/?mlat=48.46775&amp;mlon=9.94112">Karte</a>
    <a href="/freizeit-erlebnis/veranstaltungskalender/506/kindertriathlon"><span>Mehr erfahren</span></a>
  </div>`;
  const page = "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender/seite-1/suche-none";
  const [ev] = parseHwTypo3(block, page);
  assert.equal(
    ev!.url,
    "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender/506/kindertriathlon",
  );
});

test("a record with no link of its own falls back to the calendar page, not to nothing", () => {
  const block = `<div class="hw_fe__record hwveranstaltung__record " id="hwveranstaltung__record__77">
    <h3 class="hw_record__title"><span>Ferienspa&szlig;</span></h3>
    <div class="hw_record__date"><span>04.09.2026</span></div>
  </div>`;
  const page = "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender/seite-1/suche-none";
  assert.equal(parseHwTypo3(block, page)[0]!.url, page);
});

test("hw_typo3 keeps the PAGE address as its fallback url, base tag or not", () => {
  // This family publishes no per-event link, so its second argument is stored AS the url.
  // Every one of these calendars carries `<base href="https://www.town.de/">`, and handing
  // that to the parser would point all 33 events at a town's front page.
  const page = "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender/seite-1/suche-none";
  const doc = `<html><head><base href="https://www.dornstadt.de/"></head><body>${HW}</body></html>`;
  for (const ev of parseFamily("hw_typo3", doc, page)) assert.equal(ev.url, page);
});


test("hw_ TYPO3: reads the value span, not the cell, so the sr-only label never reaches the date", () => {
  const events = parseHwTypo3(HW, BASE);
  assert.equal(events.length, 3);
  const altpapier = events[0]!;
  assert.equal(altpapier.title, "Altpapiersammlung");
  // The whole point: "Datum 18.09.2026" would parse to null and drop every event silently.
  assert.equal(altpapier.startsAt, "2026-09-18");
  assert.equal(altpapier.endsAt, "2026-09-19");
  assert.equal(altpapier.allDay, true);
  assert.equal(altpapier.organizer, "Liederkranz Unterlenningen");
  assert.equal(altpapier.venueText, "Ev. Gemeindehaus Brucken");
  assert.equal(altpapier.externalId, "3455");
});

test("hw_ TYPO3: a time range gives both clock times on the right dates", () => {
  const blut = parseHwTypo3(HW, BASE)[1]!;
  assert.equal(blut.startsAt, "2026-09-02T14:30:00");
  assert.equal(blut.endsAt, "2026-09-02T19:30:00");
  assert.equal(blut.allDay, false);
});

test("hw_ TYPO3: a start time with no end stays null", () => {
  // The three time shapes across the 56 cached hw_ pages: "NN:NN Uhr" 172, "NN:NN Uhr bis
  // NN:NN Uhr" 154, "Ganztägig" 50. The first is a third of them and states no end.
  const hock = parseHwTypo3(HW, BASE)[2]!;
  assert.equal(hock.title, "Feierabendhock mit den Polkafreunden Hörschag");
  assert.equal(hock.startsAt, "2026-09-02T18:00:00");
  assert.equal(hock.endsAt, null);
  assert.equal(hock.allDay, false);
});

test("a German date is converted or refused, never approximated", () => {
  assert.equal(germanDate("18.09.2026"), "2026-09-18");
  assert.equal(germanDate("2.1.2027"), "2027-01-02");
  assert.equal(germanDate("Datum 18.09.2026"), null);
  assert.equal(germanDate("32.09.2026"), null);
  assert.equal(germanDate(null), null);
});

// ───────────────────────────────────────────────────────── komm.ONE ICS (7 towns)

const ICS = [
  "BEGIN:VCALENDAR",
  "PRODID:-//dvv-bw.de//dvv.Portalplattform//DE",
  "VERSION:2.0",
  "METHOD:PUBLISH",
  "BEGIN:VEVENT",
  "DTSTART:20260618T080000Z",
  "DTEND:20270228T160000Z",
  "DTSTAMP:20260618T080000Z",
  "RRULE;FREQ=DAILY;UNTIL=20270228T225959Z",
  "UID:523255676511-523255676404-1781733600000",
  "SUMMARY:Unboxing Wandschmuck. Vom Depot zur Ausstellung",
  "LOCATION:Museum der Alltagskultur Schloss Waldenbuch, Kirchgasse 3, 71111 Waldenbuch",
  "DESCRIPTION:Ob Reisesouvenir\\, Musikposter\\, Hirschgeweih – Wandschmuck erzählt Geschichten.\\nDie Sonderausstellung zeigt Sammlungsarbeit.",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20260912",
  "SUMMARY:Stadtfest",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("ICS: escaped commas and the two-character newline are unescaped", () => {
  const events = parseIcs(ICS);
  assert.equal(events.length, 2);
  const unboxing = events[0]!;
  assert.equal(unboxing.venueText, "Museum der Alltagskultur Schloss Waldenbuch, Kirchgasse 3, 71111 Waldenbuch");
  assert.equal(
    unboxing.summary,
    "Ob Reisesouvenir, Musikposter, Hirschgeweih – Wandschmuck erzählt Geschichten. Die Sonderausstellung zeigt Sammlungsarbeit.",
  );
  assert.equal(unboxing.startsAt, "2026-06-18T08:00:00Z");
  assert.equal(unboxing.endsAt, "2027-02-28T16:00:00Z");
  assert.equal(unboxing.externalId, "523255676511-523255676404-1781733600000");
});

test("a DAILY run is one event spanning its dates, not one row per day", () => {
  // 36 of the 37 RRULEs across the seven feeds are FREQ=DAILY with an UNTIL that
  // DTSTART..DTEND already spans. Expanding this exhibition would publish 255 identical rows.
  const events = parseIcs(ICS);
  assert.equal(events.length, 2);
  assert.equal(events[0]!.startsAt.slice(0, 10), "2026-06-18");
  assert.equal(events[0]!.endsAt?.slice(0, 10), "2027-02-28");
});

test("ICS: a VALUE=DATE start is all-day, and a missing DTEND stays null", () => {
  const stadtfest = parseIcs(ICS)[1]!;
  assert.equal(stadtfest.startsAt, "2026-09-12");
  assert.equal(stadtfest.allDay, true);
  assert.equal(stadtfest.endsAt, null);
});

test("ICS instants keep the zone marker the feed used", () => {
  assert.equal(icsInstant("20260910T160000Z"), "2026-09-10T16:00:00Z");
  assert.equal(icsInstant("20260910"), "2026-09-10");
});

// ──────────────────────────────────────────────────────── schema.org JSON-LD

const JSONLD = `
<script type="application/ld+json">
[{"@context":"http://schema.org","@type":"Event","name":"Jahreshauptversammlung VDK Ortsverband Allmendingen","description":"","url":"https://allmendingen.de/event/jahreshauptversammlung-vdk-ortsverband-allmendingen/","eventAttendanceMode":"https://schema.org/OfflineEventAttendanceMode","eventStatus":"https://schema.org/EventScheduled","startDate":"2026-09-03T18:00:00+02:00","endDate":"2026-09-03T22:00:00+02:00","location":{"@type":"Place","name":"Sportheim Allmendingen","description":"","url":"","address":{"@type":"PostalAddress","streetAddress":"Sportplatzweg 1","addressLocality":"Allmendingen","postalCode":"89604","addressCountry":"Deutschland"},"telephone":"","sameAs":""},"organizer":{"@type":"Organization","name":"VDK Ortsverband"}},
{"@context":"http://schema.org","@type":"Event","name":"E-08-29-2026 Einzelexerzitien f\u00fcr Erwachsene","description":"&lt;p&gt;\u201eHabt Vertrauen, ich bin es\u201c Matth\u00e4us 14,27 [&hellip;]&lt;/p&gt;\\\\n","startDate":"2026-08-29T18:00:00+02:00"},
{"@context":"http://schema.org","@type":"WebPage","name":"Veranstaltungen","startDate":"2026-09-04"}]
</script>`;

test("JSON-LD: a Place is flattened to one venue line, and a non-Event is ignored", () => {
  const events = parseJsonLd(JSONLD, BASE);
  assert.equal(events.length, 2, "the WebPage carries a startDate and is still not an event");
  const vdk = events[0]!;
  assert.equal(vdk.title, "Jahreshauptversammlung VDK Ortsverband Allmendingen");
  assert.equal(vdk.venueText, "Sportheim Allmendingen, Sportplatzweg 1 89604 Allmendingen");
  assert.equal(vdk.organizer, "VDK Ortsverband");
  assert.equal(vdk.endsAt, "2026-09-03T22:00:00+02:00");
  // description is "" in the source. An empty string is not a summary; NULL is.
  assert.equal(vdk.summary, null);
});

test("JSON-LD: a description published as escaped markup arrives as plain text", () => {
  const exerzitien = parseJsonLd(JSONLD, BASE)[1]!;
  assert.equal(exerzitien.summary, "\u201eHabt Vertrauen, ich bin es\u201c Matth\u00e4us 14,27 […]");
  assert.equal(exerzitien.endsAt, null);
});

test("JSON-LD: an Event with a date but no name is refused", () => {
  // This pairing is the whole gate. Accepting a bare date scored 16 towns as having a
  // calendar when what they had was one event detail page.
  const events = parseJsonLd(
    `<script type="application/ld+json">{"@type":"Event","startDate":"2026-09-05"}</script>`,
    BASE,
  );
  assert.equal(events.length, 0);
});

test("malformed JSON-LD does not fail the town", () => {
  const html = `<script type="application/ld+json">{ this is not json </script>${JSONLD}`;
  assert.equal(parseJsonLd(html, BASE).length, 2);
});

// ───────────────────────────────────────────────────────────────── expiry and robots

test("an event with no stated end is live until the end of its start day", () => {
  // NULL stays NULL in the row; this is the read rule, not a fabricated fact.
  assert.equal(effectiveEnd("2026-09-12T18:00:00", null), "2026-09-12T23:59:59");
  assert.equal(effectiveEnd("2026-09-12", null), "2026-09-12T23:59:59");
  assert.equal(effectiveEnd("2026-09-12T18:00:00", "2026-09-14"), "2026-09-14T23:59:59");
});

test("robots.txt: every User-agent:* group is merged, so a trailing catch-all still wins", () => {
  // reutlingen.de's actual shape: named crawlers allowed, then a second `*` group closing
  // everything. Reading only the first group reports this host as wide open.
  const reutlingen = [
    "User-agent: *", "Disallow: /dolmetscher/",
    "User-agent: Googlebot", "Disallow:",
    "User-agent: *", "Disallow: /",
  ].join("\n");
  assert.equal(robotsAllows(reutlingen, "/veranstaltungen"), false);
});

test("robots.txt: the longest matching rule decides, and Allow wins a tie", () => {
  const txt = ["User-agent: *", "Disallow: /", "Allow: /veranstaltungen"].join("\n");
  assert.equal(robotsAllows(txt, "/veranstaltungen/september"), true);
  assert.equal(robotsAllows(txt, "/intern"), false);
});

test("robots.txt: a file with no wildcard group, or none at all, permits us", () => {
  assert.equal(robotsAllows("User-agent: BadBot\nDisallow: /", "/veranstaltungen"), true);
  assert.equal(robotsAllows("", "/veranstaltungen"), true);
});

test("robots.txt: a group naming ClaudeBot refuses us even where the catch-all does not", () => {
  // www.stuttgart.de's actual shape, and the reason this rule exists: the wildcard group is
  // generous and the named one is not. Stuttgart holds 115 published outings, 53 of them
  // still without a summary, so this is the first host any text stage would reach for.
  const stuttgart = [
    "User-agent: *", "Allow: /",
    "User-agent: ClaudeBot", "Disallow: /",
  ].join("\n");
  assert.equal(robotsAllows(stuttgart, "/leben/freizeit"), false);
});

test("robots.txt: consecutive User-agent lines share one group", () => {
  // Attaching the rule only to the last token named reports CCBot's neighbours as free.
  const shared = ["User-agent: CCBot", "User-agent: ClaudeBot", "Disallow: /"].join("\n");
  assert.equal(robotsAllows(shared, "/entdecken"), false);
  // ...and the group ends at its first directive, so what follows is a group of its own.
  const separate = [
    "User-agent: CCBot", "Disallow: /",
    "User-agent: ClaudeBot", "Disallow: /intern",
  ].join("\n");
  assert.equal(robotsAllows(separate, "/entdecken"), true);
  assert.equal(robotsAllows(separate, "/intern"), false);
});

test("robots.txt: a generous named group cannot re-open what the catch-all closed", () => {
  // Stricter than RFC 9309 on purpose. Under the RFC the named group would win outright and
  // this host would read as open; both readings have to permit us instead.
  const txt = [
    "User-agent: ClaudeBot", "Allow: /",
    "User-agent: *", "Disallow: /",
  ].join("\n");
  assert.equal(robotsAllows(txt, "/entdecken"), false);
});

test("robots.txt: a rule addressed to the token we put on the wire binds us", () => {
  // lib/http.ts announces `was-geht/0.1 (...)`. A host that answers it by name is the most
  // binding refusal there is, and a reader that only knows `ClaudeBot` sails past it.
  assert.equal(robotsAllows("User-agent: was-geht\nDisallow: /", "/veranstaltungen"), false);
  assert.equal(robotsAllows("User-agent: anthropic-ai\nDisallow: /", "/veranstaltungen"), false);
});

test("robots.txt: a directive we do not act on still ends the header block", () => {
  // 6 of the 67 cached municipal files put Crawl-delay between two User-agent lines. Reading
  // past it keeps collecting header tokens, and the two groups merge.
  const harmless = ["User-agent: heritrix", "Crawl-delay: 2", "User-agent: *", "Disallow: /intern"].join("\n");
  assert.equal(robotsAllows(harmless, "/veranstaltungen"), true);
  assert.equal(robotsAllows(harmless, "/intern"), false);

  // The order that matters: a stranger's blanket refusal must not land in the catch-all.
  const merged = ["User-agent: *", "Crawl-delay: 10", "User-agent: SemrushBot", "Disallow: /"].join("\n");
  assert.equal(robotsAllows(merged, "/veranstaltungen"), true);

  // ...and a stranger's Allow must not re-open what a later catch-all closes.
  const reopened = [
    "User-agent: *", "Crawl-delay: 10",
    "User-agent: Googlebot", "Allow: /",
    "User-agent: *", "Disallow: /",
  ].join("\n");
  assert.equal(robotsAllows(reopened, "/veranstaltungen"), false);
});

test("robots.txt: a wildcard inside a pattern is honoured, not stripped", () => {
  // 542 rules across the cached files carry one. Dropping the rule grants us what it refuses.
  const txt = ["User-agent: *", "Disallow: /*?type=", "Disallow: /*.pdf$"].join("\n");
  assert.equal(robotsAllows(txt, "/veranstaltungen?type=json"), false);
  assert.equal(robotsAllows(txt, "/programm/heft.pdf"), false);
  assert.equal(robotsAllows(txt, "/veranstaltungen"), true);
  // `$` anchors the end, so a path that merely contains the suffix is still permitted.
  assert.equal(robotsAllows(txt, "/programm/heft.pdf.html"), true);
});

test("robots.txt: a dot in a pattern is a dot, not a wildcard of its own", () => {
  const txt = ["User-agent: *", "Disallow: /a.b"].join("\n");
  assert.equal(robotsAllows(txt, "/a.b"), false);
  assert.equal(robotsAllows(txt, "/axb"), true);
});

test("robots.txt: an empty Disallow is a host allowing everything, not a host saying nothing", () => {
  // www.pfullingen.de closes exactly this way, and it is the permissive case, so the group
  // has to be recorded and then found to hold no rule.
  assert.equal(robotsAllows("User-agent: *\nDisallow:", "/Entdecken"), true);
  assert.equal(robotsAllows("User-agent: ClaudeBot\nDisallow:", "/Entdecken"), true);
});

test("named entities are decoded, not folded into a space", () => {
  // Counted over the 66 cached calendar pages: &ndash; 431, &bdquo;/&ldquo; 608, the umlaut
  // references 66. Folding &ndash; into a space is not cosmetic — it is the separator
  // contaoLabelEnd reads an end time out of.
  const events = parseContaoMicrodata(
    ENINGEN.replace("07:00–13:00", "07:00&ndash;13:00").replace(
      "Klima- und Umweltforum Eningen",
      "&bdquo;Gr&ouml;&szlig;te&ldquo; Auswahl &amp; mehr",
    ),
    BASE,
  );
  assert.equal(events[0]!.endsAt, "2026-09-02T13:00:00+02:00");
  assert.equal(events[0]!.summary, "„Größte“ Auswahl & mehr");
});

test("an entity is decoded once, so published text that mentions one survives", () => {
  const events = parseContaoMicrodata(
    ENINGEN.replace("Klima- und Umweltforum Eningen", "Kurs: HTML &amp;amp; CSS"),
    BASE,
  );
  assert.equal(events[0]!.summary, "Kurs: HTML &amp; CSS");
});

test("double-encoded markup is stripped rather than shown as tags", () => {
  // Both JSON-LD towns publish their description as &lt;p&gt;...&lt;/p&gt; with a literal
  // two-character backslash-n at the end. Decoding correctly turns that escaped markup into
  // real tags the first strip never saw, which is why clean strips twice and decodes once.
  const events = parseContaoMicrodata(
    ENINGEN.replace("Klima- und Umweltforum Eningen", "&lt;p&gt;Umweltforum&lt;/p&gt;\\n"),
    BASE,
  );
  assert.equal(events[0]!.summary, "Umweltforum");
});

test("a Contao calendar only counts events once, however often a slug repeats", () => {
  // Contao pre-expands recurrence: the Wochenmarkt appears 16 times, once per occurrence,
  // and each occurrence is its own event rather than a duplicate to collapse.
  const twice = ENINGEN + ENINGEN;
  const events = parseContaoMicrodata(twice, BASE);
  assert.equal(events.length, 3, "the same slug at the same instant is one event");
});

test("the two calendars that moved are read from their new addresses", () => {
  // Aidlingen renamed its section and Dornstadt dropped the /seite-1/suche-none path style;
  // its bare page answers 303 to a query-parameter list, which fetch follows.
  const all = JSON.parse(
    readFileSync(new URL("./sources/municipal-calendars.json", import.meta.url), "utf8"),
  ) as Array<{ municipality: string; family: string; url: string }>;
  const url = (town: string) => all.find((t) => t.municipality === town)?.url;
  assert.equal(
    url("Aidlingen"),
    "https://www.aidlingen.de/freizeit-tourismus/veranstaltungskalender/seite-1/suche-none",
  );
  assert.equal(url("Dornstadt"), "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender");
});

test("robots.txt: a missing file permits us, a server that cannot answer does not", async () => {
  const { openDb } = await import("../db/index.ts");
  const { readRobots } = await import("./stages/harvest-events.ts");
  const db = openDb(":memory:");
  const real = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("", { status: 404 })) as typeof fetch;
    assert.equal(robotsAllows(await readRobots(db, "https://a.example", 1_000), "/termine"), true);
    globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
    assert.equal(robotsAllows(await readRobots(db, "https://b.example", 1_000), "/termine"), false);
  } finally {
    globalThis.fetch = real;
    db.close();
  }
});
