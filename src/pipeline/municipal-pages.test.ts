import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectPages,
  hwNextPage,
  parseHwTypo3,
  type MunicipalEvent,
} from "./sources/municipal-events.ts";
import { nearestPerRecord } from "./stages/harvest-events.ts";

/**
 * Following an `hw_typo3` calendar past its first ten Termine.
 *
 * The four fixtures are the event list and its pager cut verbatim out of two live calendars,
 * fetched on 2026-11-26: Lichtenstein (older pager markup, five pages) and Grafenberg (newer
 * `<hw-button>` markup, two pages). No test here touches the network: `fetchPage` is a map
 * from address to fixture, and an address not in it fails like a dead page.
 */

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const LICHT = "https://www.gemeinde-lichtenstein.de/buerger/leben-gesellschaft/veranstaltungen";
const GRAF = "https://www.grafenberg.de/freizeit-kultur/veranstaltungen";
const page = (base: string, n: number): string => `${base}/seite-${n}/suche-none`;

const SITE: Record<string, string> = {
  [page(LICHT, 1)]: fixture("hw-lichtenstein-1.html"),
  [page(LICHT, 2)]: fixture("hw-lichtenstein-2.html"),
  [page(GRAF, 1)]: fixture("hw-grafenberg-1.html"),
  [page(GRAF, 2)]: fixture("hw-grafenberg-2.html"),
};

/** A fake site that records what was asked of it. */
function site(pages: Record<string, string | null> = SITE) {
  const asked: string[] = [];
  const fetchPage = async (url: string): Promise<string | null> => {
    asked.push(url);
    const body = pages[url];
    if (body === undefined) throw new Error(`HTTP 404 ${url}`);
    return body;
  };
  return { asked, fetchPage };
}

const FAR = "2027-12-31";
const ids = (events: MunicipalEvent[]): string[] => events.map((e) => `${e.externalId}@${e.startsAt.slice(0, 10)}`);

test("the next page is read off the pager, in both markup generations", () => {
  assert.equal(hwNextPage(SITE[page(LICHT, 1)]!, page(LICHT, 1)), page(LICHT, 2));
  assert.equal(hwNextPage(SITE[page(LICHT, 2)]!, page(LICHT, 2)), page(LICHT, 3));
  assert.equal(hwNextPage(SITE[page(GRAF, 1)]!, page(GRAF, 1)), page(GRAF, 2));
  // The last page prints a disabled button where the link was.
  assert.equal(hwNextPage(SITE[page(GRAF, 2)]!, page(GRAF, 2)), null);
});

test("a 'Seite weiter' outside the calendar's pager, or on another host, is not followed", () => {
  const elsewhere = `<nav id="news-pager"><a href="/news/seite-2" title="Seite weiter">›</a></nav>`;
  assert.equal(hwNextPage(elsewhere, page(GRAF, 1)), null);
  const offsite = `<nav id="hw__frontend_pagination--hwveranstaltung"><a href="https://evil.example/seite-2" title="Seite weiter">›</a></nav>`;
  assert.equal(hwNextPage(offsite, page(GRAF, 1)), null);
});

test("a two-page calendar yields the events of both pages", async () => {
  const { asked, fetchPage } = site();
  const got = await collectPages("hw_typo3", page(GRAF, 1), SITE[page(GRAF, 1)]!, fetchPage, {
    horizonDay: FAR,
  });
  assert.deepEqual(asked, [page(GRAF, 2)]);
  assert.equal(got.pagesFetched, 2);
  assert.equal(got.pagesFailed, 0);
  assert.equal(got.events.length, 13);
  assert.ok(ids(got.events).includes("699@2026-12-31"), "page 2's last Termin is in");
});

test("the same Termin on both sides of a page boundary is kept once", async () => {
  // The list moved by one between two requests: page 2 now opens with page 1's last record.
  const first = SITE[page(GRAF, 1)]!;
  const lastBlock = first.slice(
    first.lastIndexOf("<div", first.indexOf('id="hwveranstaltung__record__696"')),
    first.indexOf('<nav aria-label="Seitenauswahl'),
  );
  assert.ok(lastBlock.includes("hwveranstaltung__record__696"), "fixture shape changed");
  const second = lastBlock + SITE[page(GRAF, 2)]!;
  const { fetchPage } = site({ [page(GRAF, 2)]: second });
  const got = await collectPages("hw_typo3", page(GRAF, 1), first, fetchPage, { horizonDay: FAR });
  assert.equal(got.events.length, 13);
  assert.equal(ids(got.events).filter((k) => k.startsWith("696@")).length, 1);
});

test("the crawl stops once a page reaches past the window", async () => {
  // Lichtenstein page 1 runs 26.11.–09.12. A window ending 05.12. is covered by page 1 alone.
  const one = site();
  const short = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, one.fetchPage, {
    horizonDay: "2026-12-05",
  });
  assert.deepEqual(one.asked, []);
  assert.equal(short.pagesFetched, 1);

  // A window ending 20.12. needs page 2, whose 24.12. reaches past it: no page 3 is asked for.
  const two = site();
  const longer = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, two.fetchPage, {
    horizonDay: "2026-12-20",
  });
  assert.deepEqual(two.asked, [page(LICHT, 2)]);
  assert.equal(longer.pagesFetched, 2);
  assert.equal(longer.pagesFailed, 0);
});

test("the crawl stops at the page cap however far the calendar goes", async () => {
  const { asked, fetchPage } = site();
  const got = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, fetchPage, {
    horizonDay: FAR,
    maxPages: 2,
  });
  assert.deepEqual(asked, [page(LICHT, 2)]);
  assert.equal(got.pagesFetched, 2);
  assert.equal(got.events.length, 20);
});

test("a later page that fails keeps the earlier pages' events and is counted", async () => {
  // Page 3 is not in the fake site, so it fails the way a dead page does.
  const { asked, fetchPage } = site();
  const got = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, fetchPage, {
    horizonDay: FAR,
  });
  assert.deepEqual(asked, [page(LICHT, 2), page(LICHT, 3)]);
  assert.equal(got.pagesFetched, 2);
  assert.equal(got.pagesFailed, 1);
  assert.equal(got.events.length, 20);
});

test("a page robots.txt refuses ends the crawl without counting as a failure", async () => {
  const { fetchPage } = site({ [page(LICHT, 2)]: null });
  const got = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, fetchPage, {
    horizonDay: FAR,
  });
  assert.equal(got.pagesFetched, 1);
  assert.equal(got.pagesFailed, 0);
  assert.equal(got.events.length, 10);
});

test("a page that brings nothing new ends the crawl", async () => {
  // A template that answers every page number with page 1 must not spin to the cap.
  const { asked, fetchPage } = site({ [page(LICHT, 2)]: SITE[page(LICHT, 1)]! });
  const got = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, fetchPage, {
    horizonDay: FAR,
  });
  assert.deepEqual(asked, [page(LICHT, 2)]);
  assert.equal(got.events.length, 10);
});

test("a single-page calendar is parsed exactly as before and asks for nothing more", async () => {
  const body = SITE[page(GRAF, 2)]!;
  const { asked, fetchPage } = site();
  const got = await collectPages("hw_typo3", page(GRAF, 2), body, fetchPage, { horizonDay: FAR });
  assert.deepEqual(asked, []);
  assert.deepEqual(got.events, parseHwTypo3(body, page(GRAF, 2)));
  assert.equal(got.pagesFetched, 1);
});

test("other families are never followed, even with an hw_ pager on the page", async () => {
  const body = `<script type="application/ld+json">{"@type":"Event","name":"Dorffest","startDate":"2026-12-01"}</script>${SITE[page(GRAF, 1)]!}`;
  for (const family of ["jsonld", "contao_microdata", "contao_epoch", "kommone_ics"] as const) {
    const { asked, fetchPage } = site();
    const got = await collectPages(family, page(GRAF, 1), body, fetchPage, { horizonDay: FAR });
    assert.deepEqual(asked, [], family);
    assert.equal(got.pagesFetched, 1, family);
  }
});

test("a recurring hw_ record is stored at its nearest date, not overwritten by a later one", async () => {
  // Lichtenstein's record 124 is on page 1 for 26.11. and on page 2 for 17.12.; the row is
  // keyed by the record id, so writing both would leave the later date on the card.
  const { fetchPage } = site();
  const got = await collectPages("hw_typo3", page(LICHT, 1), SITE[page(LICHT, 1)]!, fetchPage, {
    horizonDay: "2026-12-20",
  });
  const both = got.events.filter((e) => e.externalId === "124");
  assert.equal(both.length, 2, "the fixture carries the record twice");
  const kept = nearestPerRecord(got.events).filter((e) => e.externalId === "124");
  assert.deepEqual(kept.map((e) => e.startsAt.slice(0, 10)), ["2026-11-26"]);
  assert.equal(nearestPerRecord(got.events).length, got.events.length - 1);
});
