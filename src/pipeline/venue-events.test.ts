import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyBeurenDetail,
  parseBeurenListing,
  resolveYear,
} from "./sources/venue-events.ts";

/**
 * Every fixture below is REAL markup, copied out of the cached
 * `freilichtmuseum-beuren.de/veranstaltungen/` page and one of its detail pages rather than
 * written from memory. That rule is in this repo because the municipal parser's first test
 * suite was written from memory: it asserted `&ndash;` and `&auml;` where the live sites
 * publish the characters themselves, so it passed against markup that does not exist.
 *
 * Most of these blocks are here because they are the awkward ones — a title with no link, an
 * event with no time, a sold-out notice, and the one date on the page that is missing its
 * trailing dot.
 */

const BASE = "https://www.freilichtmuseum-beuren.de/veranstaltungen/";
/** The date the measurements in `venue-events.ts` were taken on. */
const TODAY = new Date(2026, 8, 1);

const DATED = `<div class='row'>
<div class='wochentag'>FR</div><!--
--><div class='datum'>04.09.</div><!--
--><div class='uhrzeit'>14:00–17:00 Uhr</div><!--
--><div class='inhalt'><p class='oberzeile'>FAMILIEN-FERIEN-PROGRAMM</p>
<p class='titel'><strong><a href='/veranstaltungen/040926-wir-toepfern-baumgesichter/'>Wir töpfern Baumgesichter</a></strong></p>
<p class='unterzeile'>mit Elke Adamek-Schrievers, Töpferin</p>
</div>
</div>`;

const NO_LINK = `<div class='row'>
<div class='wochentag'>SO</div><!--
--><div class='datum'>12.04.</div><!--
--><div class='uhrzeit'>15:00 Uhr</div><!--
--><div class='inhalt'><p class='oberzeile'>MITMACHEN</p>
<p class='titel'><strong>Scheunencafé – Gemeinschaftseinrichtungen in der Landwirtschaft</strong></p>
<p class='unterzeile'>offene Gesprächsrunde mit Prof. Reiner Doluschitz, Agrarwissenschaftler</p>
</div>
</div>`;

const NO_TIME = `<div class='row'>
<div class='wochentag'>FR</div><!--
--><div class='datum'>21.08.</div><!--
--><div class='uhrzeit'></div><!--
--><div class='inhalt'><p class='oberzeile'>ERLEBEN</p>
<p class='titel'><strong><a href='/veranstaltungen/210826-wir-helfen-dem-koehler-beim-bau-des-kohlenmeilers/'>Wir helfen dem Köhler beim Bau des Kohlenmeilers</a></strong></p>
<p class='unterzeile'>mit Herbert Haag, Köhler, und Team</p>
</div>
</div>`;

const KOSTEN = `<div class='row'>
<div class='wochentag'>MI</div><!--
--><div class='datum'>01.04.</div><!--
--><div class='uhrzeit'>14:00–17:00 Uhr</div><!--
--><div class='inhalt'><p class='oberzeile'>FAMILIEN-FERIEN-PROGRAMM</p>
<p class='titel'><strong><a href='/veranstaltungen/010426-wir-filzen-ostereier-und-basteln-osternester-aus-heu/'>Wir filzen Ostereier und basteln Osternester aus Heu</a></strong></p>
<p class='unterzeile'>mit dem Team Museumspädagogik mit Elke Doster, Annemarie Geist-Schmid</p>
<p class='kosten'>Kosten: 2,00 € pro Filzei, 3,00 € pro Nest, jeweils zuzüglich Museumseintritt</p>
</div>
</div>`;

const AUSGEBUCHT = `<div class='row'>
<div class='wochentag'>MI</div><!--
--><div class='datum'>09.09.</div><!--
--><div class='uhrzeit'>14:00–17:00 Uhr</div><!--
--><div class='inhalt'><p class='oberzeile'>FAMILIEN-FERIEN-PROGRAMM</p>
<p class='titel'><strong><a href='/veranstaltungen/090926-wir-flechten-einen-kleinen-korb/'>Wir flechten einen kleinen Korb</a></strong></p>
<p class='unterzeile'>mit Monika Frischknecht, Korbflechtmeisterin</p>
<p class='anmeldepflichtig'><strong>Die Veranstaltung ist leider ausgebucht!</strong></p>
</div>
</div>`;

const RECURRING_DATES = `<div class='row regevent'>
<div class='zeit'><p><strong>jeweils ab 11:00 Uhr:</strong><br />
SO 29.03. | SO 19.04. | FR 01.05. | <br />
SO 17.05 | MO 25.05. | SO 28.06. |<br />
SO 02.08. | SO 13.09. | SO 27.09. | <br />
SO 04.10. | SO 25.10.</p></div><!--
--><div class='inhalt'>
<p class='oberzeile'>ERLEBEN</p>
<p class='titel'><strong>Wir backen für Sie im Backhaus</strong></p>
<p class='unterzeile'>mit dem Backteam Freilichtmuseum Beuren bzw. dem Backteam
Förderverein Freilichtmuseum	</p>
</div>
</div>`;

const RECURRING_PROSE = `<div class='row regevent'>
<div class='zeit'><p><strong>erster Dienstag im Monat</strong><br />
14:00–17:00 Uhr</p></div><!--
--><div class='inhalt'>
<p class='oberzeile'>MITMACHEN</p>
<p class='titel'><a href='/veranstaltungen/wiederkehrende-veranstaltungen/nadel-faden-fingerhut/'><strong>Nadel, Faden, Fingerhut</strong></a></p>
<p class='unterzeile'>mit dem Handarbeitsteam des Fördervereins Freilichtmuseum Beuren	</p>
</div>
</div>`;

const SPEAKERS = `<div class='row regevent'>
<div class='zeit'><p><strong>jeweils 13:30 Uhr:</strong><br />
SO 10.05. Prof. Dr. Hans-Karl Hauffe<br />
SA 20.06. Dagmar Matter<br />
SO 26.07. Jörg Schneider<br />
SO 20.09. Dr. Bernd Murschel<br />
SA 17.10. Ralf Ewald<br />
Treffpunkt Parkplatz P1, Freilichtmuseum Beuren</p></div><!--
--><div class='inhalt'>
<p class='oberzeile'>ERLEBEN</p>
<p class='titel'><strong>Verborgene Horizonte – Böden am Albtrauf. Unterwegs auf dem Bodenlehrpfad</strong></p>
<p class='unterzeile'>Wanderung mit Fachleuten für Bodenkunde	</p>
</div>
</div>
</div>
</div>

<!-- +++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++ -->

<h2 class='trigger kalender collapsable' id='trigger-3'><a href='/veranstaltungen/#'>März</a></h2>

<div class='acc-child' id='child-3'>

<div class='c-veranstaltungen'>`;

const DETAIL = `<div class='c-text float'>
<p>Wie man eine Sense durch Dengeln richtig scharf bekommt, erfahren Sie in diesem Kurs.<br />
Drei verschiedene Dengelmethoden werden vorgestellt und danach kann geübt werden. So können Sie mit einer scharfen Sense in die Mahd starten. Auch auf das Reparieren von Sensen wird eingegangen. Dengelmaterial wird zur Verfügung gestellt.</p>

<p><strong>Anmeldung:</strong> mit Voranmeldung<br />
<strong>Treffpunkt:</strong> Öschelbronner Platz<br />
<strong>Zielgruppe:</strong> Erwachsene<br />
<strong>Gruppengröße:</strong> Maximal 7 Personen<br />
<strong>Kosten:</strong> 70,- € zzgl. Museumseintritt<br />
<strong>Dauer:</strong> 3 Stunden<br />
<strong>Bitte mitbringen:</strong> Gehörschutz, Handschuhe und Schutzbrille</p>
</div>`;


test("a day-month resolves to the one year whose weekday the source itself printed", () => {
  // 29 March is a Sunday in 2026, a Saturday in 2025 and a Monday in 2027.
  assert.equal(resolveYear(29, 3, "SO", TODAY), 2026);
  assert.equal(resolveYear(29, 3, "SA", TODAY), 2025);
  assert.equal(resolveYear(29, 3, "MO", TODAY), 2027);
});

test("a weekday that fits no year in the window is refused rather than guessed", () => {
  // 29 March 2024–2027 is never a Wednesday, so there is nothing to resolve to.
  assert.equal(resolveYear(29, 3, "MI", TODAY), null);
  // A day that does not exist drops out on its own, in every candidate year.
  assert.equal(resolveYear(31, 2, "SO", TODAY), null);
  // An abbreviation this page does not use is not a date either.
  assert.equal(resolveYear(29, 3, "XX", TODAY), null);
});

test("a dated row carries its date, its time span and its own URL", () => {
  const [ev] = parseBeurenListing(DATED, BASE, TODAY);
  assert.ok(ev);
  assert.equal(ev.title, "Wir töpfern Baumgesichter");
  assert.equal(ev.startsAt, "2026-09-04T14:00:00");
  assert.equal(ev.endsAt, "2026-09-04T17:00:00");
  assert.equal(ev.allDay, false);
  // The sub-line is description, not an organiser. Over the harvested rows it is a credit
  // 20 times and free prose the rest, up to a 480-character paragraph, so putting it in
  // `organizer` made that column unbrowsable and fed the family rule prose to read child
  // words out of. The museum is the organiser and `sources/venue-calendars.json` names it.
  assert.equal(ev.organizer, null);
  assert.equal(ev.summary, "FAMILIEN-FERIEN-PROGRAMM mit Elke Adamek-Schrievers, Töpferin");
  assert.equal(
    ev.url,
    "https://www.freilichtmuseum-beuren.de/veranstaltungen/040926-wir-toepfern-baumgesichter/",
  );
  // The slug repeats the date the weekday resolution deduced — 132 of the page's 150 rows
  // carry that second copy, and all 132 agree.
  assert.equal(ev.externalId, "2026-09-04#040926-wir-toepfern-baumgesichter");
  // The museum files this one under a category that names its audience; MITMACHEN and
  // ERLEBEN name an activity and are not read as one.
  assert.equal(ev.audience, "FAMILIEN-FERIEN-PROGRAMM");
});

test("a row with no detail page still becomes an event, keyed by its title", () => {
  const [ev] = parseBeurenListing(NO_LINK, BASE, TODAY);
  assert.ok(ev);
  assert.equal(ev.title, "Scheunencafé – Gemeinschaftseinrichtungen in der Landwirtschaft");
  assert.equal(ev.url, null);
  assert.equal(ev.audience, null, "MITMACHEN says what you do, not who for");
  assert.equal(ev.externalId.startsWith("2026-04-12#"), true);
  assert.notEqual(ev.externalId, "2026-04-12#");
});

test("a row with an empty time is all-day, not midnight", () => {
  const [ev] = parseBeurenListing(NO_TIME, BASE, TODAY);
  assert.ok(ev);
  assert.equal(ev.startsAt, "2026-08-21");
  assert.equal(ev.endsAt, null);
  assert.equal(ev.allDay, true);
});

test("a price is taken in the museum's own words", () => {
  const [ev] = parseBeurenListing(KOSTEN, BASE, TODAY);
  assert.ok(ev);
  assert.equal(
    ev.price,
    // The label the listing prints in front of it is dropped; the figure is verbatim.
    "2,00 € pro Filzei, 3,00 € pro Nest, jeweils zuzüglich Museumseintritt",
  );
  assert.equal(ev.signup, null);
});

test("a sold-out notice is a signup sentence, not a boolean", () => {
  const [ev] = parseBeurenListing(AUSGEBUCHT, BASE, TODAY);
  assert.ok(ev);
  assert.equal(ev.signup, "Die Veranstaltung ist leider ausgebucht!");
  assert.equal(ev.price, null);
});

test("a recurring block that lists its dates yields one event per date", () => {
  const evs = parseBeurenListing(RECURRING_DATES, BASE, TODAY);
  // Eleven dates are printed and ten are readable: `SO 17.05` is missing its trailing dot.
  assert.equal(evs.length, 10);
  assert.equal(evs.every((e) => e.title === "Wir backen für Sie im Backhaus"), true);
  assert.equal(evs.every((e) => e.startsAt.endsWith("T11:00:00")), true);
  assert.deepEqual(
    evs.map((e) => e.startsAt.slice(0, 10)),
    [
      "2026-03-29", "2026-04-19", "2026-05-01", "2026-05-25", "2026-06-28",
      "2026-08-02", "2026-09-13", "2026-09-27", "2026-10-04", "2026-10-25",
    ],
  );
  assert.equal(evs.some((e) => e.startsAt.startsWith("2026-05-17")), false);
});

test("a recurring block with a prose rule yields nothing at all", () => {
  // `erster Dienstag im Monat` is a real recurring event with no date on the page. Computing
  // one would be inventing a fact the museum did not publish.
  assert.deepEqual(parseBeurenListing(RECURRING_PROSE, BASE, TODAY), []);
});

test("what the source wrote beside a date stays with that date", () => {
  const evs = parseBeurenListing(SPEAKERS, BASE, TODAY);
  assert.equal(evs.length, 5);
  // The block's sub-line describes the whole series and the speaker belongs to this date;
  // both are description, and neither is an organiser.
  assert.equal(evs[0]?.summary, "Wanderung mit Fachleuten für Bodenkunde Prof. Dr. Hans-Karl Hauffe");
  assert.equal(evs[0]?.startsAt, "2026-05-10T13:30:00");
  assert.equal(evs[4]?.summary, "Wanderung mit Fachleuten für Bodenkunde Ralf Ewald");
  assert.equal(evs.every((e) => e.organizer === null), true);
  // The line with no date belongs to the whole series, so every row keeps it.
  assert.equal(
    evs.every((e) => e.venueText === "Treffpunkt Parkplatz P1, Freilichtmuseum Beuren"),
    true,
  );
});

test("a detail page adds price, registration, meeting point and audience — and nothing else", () => {
  const [row] = parseBeurenListing(DATED, BASE, TODAY);
  assert.ok(row);
  const ev = applyBeurenDetail(row, DETAIL);
  assert.equal(ev.price, "70,- € zzgl. Museumseintritt");
  assert.equal(ev.signup, "mit Voranmeldung · Maximal 7 Personen");
  assert.equal(ev.venueText, "Öschelbronner Platz");
  assert.match(ev.summary ?? "", /Dengelmethoden/);
  // The stated audience gets its own field: the family rule is allowed to read that and is
  // deliberately not allowed to read the description.
  assert.equal(ev.audience, "Erwachsene");
  assert.doesNotMatch(ev.summary ?? "", /Zielgruppe/);
  // Untouched fields stay as the listing had them.
  assert.equal(ev.startsAt, row.startsAt);
  assert.equal(ev.title, row.title);
});

test("a detail page that carries no label block leaves every field alone", () => {
  const [row] = parseBeurenListing(KOSTEN, BASE, TODAY);
  assert.ok(row);
  assert.deepEqual(applyBeurenDetail(row, "<html><body>nothing here</body></html>"), row);
});
