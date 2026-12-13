import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectHitcom,
  parseHitcomCards,
  HITCOM_MAX_PAGES,
  hitcomEndDate,
  hitcomListUrl,
  hitcomWidget,
  parseHitcomList,
} from "./sources/hitcom-events.ts";
import { judgeEvent } from "./event-family.ts";
import { effectiveEnd } from "./stages/harvest-events.ts";

/**
 * Metzingen and Pfullingen, the two hitcom "ceasy" towns.
 *
 * Fixtures fetched on 2026-11-26 with the app's user agent, robots.txt checked first: each
 * town's calendar page cut down to its list widget, and list pages 1 and 2 (`limit=24`) cut to
 * ten cards each with `meta` and `buckets` kept as served. No test here touches the network:
 * `fetchPage` is a map from address to body, and an address not in it fails like a dead page.
 */

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const town = (name: "metzingen" | "pfullingen") => {
  const calUrl = `https://www.${name}.de/veranstaltungen`;
  const calendar = fixture(`hitcom-${name}-calendar.html`);
  const w = hitcomWidget(calendar, calUrl)!;
  const list = (n: number) => hitcomListUrl(w.endpoint, w.document, n);
  return { calUrl, calendar, list, p1: fixture(`hitcom-${name}-1.json`), p2: fixture(`hitcom-${name}-2.json`) };
};
const MET = town("metzingen");
const PFU = town("pfullingen");

/** A fake site that records what was asked of it. */
function site(pages: Record<string, string | null>) {
  const asked: string[] = [];
  const fetchPage = async (url: string): Promise<string | null> => {
    asked.push(url);
    const body = pages[url];
    if (body === undefined) throw new Error(`HTTP 404 ${url}`);
    return body;
  };
  return { asked, fetchPage };
}

/** A list page with its total rewritten, so paging can be tested on two real pages. */
const withTotal = (body: string, total: number): string => {
  const d = JSON.parse(body) as { meta: { total: number } };
  d.meta.total = total;
  return JSON.stringify(d);
};

const FAR = "2027-12-31";

test("the list endpoint and its token are read off each town's calendar page", () => {
  for (const t of [MET, PFU]) {
    const w = hitcomWidget(t.calendar, t.calUrl);
    assert.ok(w, t.calUrl);
    assert.equal(w.endpoint, `${new URL(t.calUrl).origin}/api/event/list/event-appointment`);
    assert.match(w.document, /^def502/);
    assert.match(t.list(2), /[?&]page=2(&|$)/);
    assert.match(t.list(2), /[?&]limit=24(&|$)/);
  }
});

test("both towns' cards parse into Termine with title, local start, id and link", () => {
  const met = parseHitcomList(MET.p1, MET.list(1), MET.calUrl);
  const pfu = parseHitcomList(PFU.p1, PFU.list(1), PFU.calUrl);
  assert.equal(met.total, 126);
  assert.equal(pfu.total, 45);
  assert.equal(met.events.length, 10);
  assert.equal(pfu.events.length, 10);

  const sing = pfu.events.find((e) => e.externalId === "7770")!;
  assert.equal(sing.title, "Sing´n`Play");
  assert.equal(sing.startsAt, "2026-09-25T09:30:00");
  assert.equal(sing.allDay, false);
  assert.equal(sing.endsAt, null);
  assert.match(sing.url ?? "", /^https:\/\/www\.pfullingen\.de\/.*event-appointment7770$/);

  const peace = met.events.find((e) => e.externalId === "7416")!;
  assert.equal(peace.title, "Ökumenisches Friedensgebet");
  assert.equal(peace.startsAt, "2026-07-31T18:30:00");
});

test("a card with a stated end runs to that day, across the new year", () => {
  const show = parseHitcomList(PFU.p1, PFU.list(1), PFU.calUrl).events.find((e) => e.externalId === "7818")!;
  assert.equal(show.startsAt, "2026-10-30");
  assert.equal(show.allDay, true);
  assert.equal(show.endsAt, "2027-01-23T23:59:59");
  assert.equal(hitcomEndDate("2026-11-16", "bis 28. November"), "2026-11-28T23:59:59");
  assert.equal(hitcomEndDate("2026-11-16", "bis morgen"), null);
});

test("a card without a date is skipped rather than given one", () => {
  // Pfullingen's `Horizonte` prints `datetime=""` and the label "Heute": a running exhibition
  // with no date the card states. Its day would be the fetch day, which is a guess.
  const pfu2 = parseHitcomList(PFU.p2, PFU.list(2), PFU.calUrl).events;
  assert.equal(pfu2.length, 7);
  assert.ok(!pfu2.some((e) => e.title === "Horizonte"));
});

test("every occurrence of a series is its own card on its own date, not one card on the first", () => {
  const all = [
    ...parseHitcomList(PFU.p1, PFU.list(1), PFU.calUrl).events,
    ...parseHitcomList(PFU.p2, PFU.list(2), PFU.calUrl).events,
  ];
  const sing = all.filter((e) => e.title === "Sing´n`Play");
  assert.ok(sing.length >= 5);
  assert.equal(new Set(sing.map((e) => e.externalId)).size, sing.length);
  assert.equal(new Set(sing.map((e) => e.startsAt)).size, sing.length);
});

test("a two-page town yields both pages and stops at the API's total", async () => {
  // Pfullingen's real total is 45 over two pages of 24; the fixtures hold ten and eight cards,
  // so the total is set to what the two pages hold.
  const { asked, fetchPage } = site({
    [PFU.list(1)]: withTotal(PFU.p1, 18),
    [PFU.list(2)]: withTotal(PFU.p2, 18),
  });
  const got = await collectHitcom(PFU.calUrl, PFU.calendar, fetchPage, { horizonDay: FAR });
  assert.deepEqual(asked, [PFU.list(1), PFU.list(2)]);
  // 17, not 18: one card on page 2 carries no date at all (below).
  assert.equal(got.events.length, 17);
  assert.equal(got.pagesFetched, 3, "the calendar page and two list pages");
  assert.equal(got.pagesFailed, 0);
});

test("the crawl stops once a page reaches past the window", async () => {
  const { asked, fetchPage } = site({ [MET.list(1)]: MET.p1, [MET.list(2)]: MET.p2 });
  const got = await collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: "2026-08-31" });
  assert.deepEqual(asked, [MET.list(1)]);
  assert.equal(got.events.length, 10);
});

test("the crawl stops at the page cap however far the list goes", async () => {
  const { asked, fetchPage } = site({ [MET.list(1)]: MET.p1, [MET.list(2)]: MET.p2 });
  await collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: FAR, maxPages: 1 });
  assert.deepEqual(asked, [MET.list(1)]);
});

test("a page that brings nothing new ends the crawl", async () => {
  const { asked, fetchPage } = site({ [MET.list(1)]: MET.p1, [MET.list(2)]: MET.p1 });
  const got = await collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: FAR });
  assert.deepEqual(asked, [MET.list(1), MET.list(2)]);
  assert.equal(got.events.length, 10);
});

test("a later page that fails keeps the earlier page and is counted", async () => {
  const { fetchPage } = site({ [MET.list(1)]: MET.p1 });
  const got = await collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: FAR });
  assert.equal(got.events.length, 10);
  assert.equal(got.pagesFailed, 1);
});

test("a calendar page without the list widget is a failed town, not an empty one", async () => {
  const { fetchPage } = site({});
  const changed = MET.calendar.replace(/document="[^"]*"/, "");
  await assert.rejects(collectHitcom(MET.calUrl, changed, fetchPage, { horizonDay: FAR }));
  await assert.rejects(collectHitcom(MET.calUrl, "<html><body>Wartung</body></html>", fetchPage, { horizonDay: FAR }));
});

test("an error status, an HTML error page or a changed JSON shape on page 1 is a failed town", async () => {
  const cases: Record<string, string | null>[] = [
    {}, // the fake site answers 404
    { [MET.list(1)]: "<!DOCTYPE html><html><body><h1>500 Internal Server Error</h1></body></html>" },
    { [MET.list(1)]: JSON.stringify({ items: [] }) },
    { [MET.list(1)]: null }, // robots.txt refuses the list
  ];
  for (const pages of cases) {
    const { fetchPage } = site(pages);
    await assert.rejects(collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: FAR }));
  }
});

test("ids are the appointment ids, the same on a second run", async () => {
  const run = async () =>
    (await collectHitcom(PFU.calUrl, PFU.calendar, site({
      [PFU.list(1)]: withTotal(PFU.p1, 18),
      [PFU.list(2)]: withTotal(PFU.p2, 18),
    }).fetchPage, { horizonDay: FAR })).events.map((e) => `${e.externalId}@${e.startsAt}`);
  const first = await run();
  assert.deepEqual(await run(), first);
  assert.equal(new Set(first).size, first.length);
  assert.ok(first.every((k) => /^\d+@/.test(k)));
});

test("hitcom Termine reach the family rule like any other municipal row", () => {
  const all = [
    ...parseHitcomList(MET.p2, MET.list(2), MET.calUrl).events,
    ...parseHitcomList(PFU.p1, PFU.list(1), PFU.calUrl).events,
  ];
  const verdict = (title: string) => {
    const ev = all.find((e) => e.title === title)!;
    return judgeEvent({ title: ev.title, summary: null, audience: null, organizer: null, starts_at: ev.startsAt, all_day: ev.allDay ? 1 : 0 }).ok;
  };
  assert.equal(verdict("Ortschaftsrat Glems"), false);
  assert.equal(verdict("Weihnachtsmarkt 2026"), "open");
});

test("hitting the page cap before the total or the window is counted, not a clean ok", async () => {
  assert.equal(HITCOM_MAX_PAGES, 12);
  const { fetchPage } = site({ [MET.list(1)]: MET.p1, [MET.list(2)]: MET.p2 });
  const got = await collectHitcom(MET.calUrl, MET.calendar, fetchPage, { horizonDay: FAR, maxPages: 1 });
  assert.equal(got.pagesFailed, 1, "the cap cut the list short");
});

test("a multi-day Termin is still on during its last day", () => {
  const end = hitcomEndDate("2026-10-30", "bis 23. Januar");
  const lastDayAfternoon = "2027-01-23T15:00:00.000Z"; // the injected "now"
  assert.ok(effectiveEnd("2026-10-30T10:00:00", end) >= lastDayAfternoon);
  assert.ok(effectiveEnd("2026-10-30T10:00:00", end) < "2027-01-24T00:00:00.000Z");
});

test("a card whose link is not http(s) is kept without a link", () => {
  const card = (href: string) =>
    `<article><h3><a href="${href}">Weihnachtsmarkt 2026</a></h3>` +
    `<time datetime="2026-12-05 14:00:00"></time></article>`;
  const [bad] = parseHitcomCards(card("javascript:alert(1)//event-appointment7988"), PFU.calUrl);
  assert.equal(bad?.title, "Weihnachtsmarkt 2026");
  assert.equal(bad?.url, null);
  const [good] = parseHitcomCards(card("https://www.pfullingen.de//Weihnachtsmarkt-2026-event-appointment7988"), PFU.calUrl);
  assert.match(good?.url ?? "", /^https:\/\//);
});

test("each card links to the event's own page under the town's calendar page", () => {
  // The cards print `https://www.metzingen.de/%2F<slug>` and `https://www.pfullingen.de//<slug>`.
  // Checked on 2026-11-26: Metzingen's form answers 404 with or without the `%2F`; the slug
  // under the calendar page answers 200 in both towns (canonical `/termin/<slug>`).
  const met = parseHitcomList(MET.p1, MET.list(1), MET.calUrl).events.find((e) => e.externalId === "7416")!;
  assert.equal(met.url, "https://www.metzingen.de/veranstaltungen/Oekumenisches-Friedensgebet-event-appointment7416");
  const pfu = parseHitcomList(PFU.p1, PFU.list(1), PFU.calUrl).events.find((e) => e.externalId === "7988")!;
  assert.equal(pfu.url, "https://www.pfullingen.de/veranstaltungen/Weihnachtsmarkt-2026-event-appointment7988");
  // A calendar page given with a trailing slash still yields one slash before the slug.
  const [slash] = parseHitcomCards(
    `<article><h3><a href="https://www.metzingen.de/%2FFaszinierendes-Irland-event-appointment8596">Faszinierendes Irland</a></h3>` +
      `<time datetime="2026-12-05 19:00:00"></time></article>`,
    "https://www.metzingen.de/veranstaltungen/",
  );
  assert.equal(slash?.url, "https://www.metzingen.de/veranstaltungen/Faszinierendes-Irland-event-appointment8596");
});
