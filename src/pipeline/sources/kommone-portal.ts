/**
 * The four komm.ONE portals, and the two numbers per town that cannot be derived.
 *
 * Every town here already has a row in `municipal-calendars.json` giving its `.ics` feed. This
 * file adds what the feed URL does NOT contain, because both facts were discovered by probing
 * and getting them wrong fails silently:
 *
 *   siteName      Parseable from the feed URL today (`…/site/<SiteName>/zmservice/…`) and
 *                 written down anyway, so that a town changing its feed path cannot quietly
 *                 change the portal address as a side effect.
 *
 *   calendarNode  NOT the `zmservice` number in the feed URL. It matches for Esslingen and
 *                 Schwieberdingen and DIFFERS for Ludwigsburg (16990284 vs 16990087) and
 *                 Winnenden (23640646 vs 23913897). The wrong number returns a different page
 *                 WITH A 200 — a probe against Winnenden came back as the "Veranstaltungen
 *                 Selbsteintrag" form, not an error — so there is no way to detect the mistake
 *                 from the response code. Discovered once, per town, by hand.
 *
 * `detailPages` records which towns actually render a per-Termin page. Ludwigsburg, Winnenden
 * and Schwieberdingen do, verified 10/10. Esslingen does not: three URL forms and a
 * session-cookie run all returned the calendar index, because its calendar is client-rendered.
 * Its rows are better off with no link than with one that lands the family on a list.
 *
 * All four hosts allow `/site/` in robots.txt (they disallow `/common/`, `/master/`, `/zm/`,
 * `/pirobase` and `/webadmin`) and all four state `Crawl-delay: 30`. One request per town per
 * run is well inside that.
 */
export type KommonePortal = {
  /** Matches `event.municipality` exactly, as `municipal-calendars.json` writes it. */
  municipality: string;
  origin: string;
  siteName: string;
  calendarNode: string;
  /** Whether `…/node/<calendarNode>/zmdetail_<id>/index.html` renders the Termin. */
  detailPages: boolean;
};

export const KOMMONE_PORTALS: readonly KommonePortal[] = [
  {
    municipality: "Ludwigsburg",
    origin: "https://www.ludwigsburg.de",
    siteName: "Ludwigsburg-Internet-2020",
    calendarNode: "16990284",
    detailPages: true,
  },
  {
    municipality: "Esslingen am Neckar",
    origin: "https://www.esslingen.de",
    siteName: "Esslingen_Layout_2022",
    calendarNode: "20307012",
    detailPages: false,
  },
  {
    // 404s on loadData.json — it renders its list server-side instead. Kept in the table
    // because the detail-page half works and because a missing row would read as "we never
    // looked", which is the opposite of what was measured.
    municipality: "Winnenden",
    origin: "https://www.winnenden.de",
    siteName: "Winnenden-2025",
    calendarNode: "23640646",
    detailPages: true,
  },
  {
    municipality: "Schwieberdingen",
    origin: "https://www.schwieberdingen.de",
    siteName: "Schwieberdingen-2025",
    calendarNode: "24110689",
    detailPages: true,
  },
];
