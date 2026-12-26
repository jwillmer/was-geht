import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { haversineM } from "../../lib/geo.ts";
import { MAX_RANGE_DAYS } from "../../core/events.ts";
import { effectiveEnd, localDay, localNow } from "../../core/time.ts";
import { finishRun, startRun } from "../run.ts";
import { recentTownHistory, USUAL_NIGHTS } from "../town-history.ts";
import { deleteOrRetire, RETIRED_VERDICT } from "./events-retire.ts";
import { markWithdrawn } from "./events-withdraw.ts";
import {
  collectPages,
  titleNorm,
  type Family,
  type MunicipalEvent,
} from "../sources/municipal-events.ts";
import { collectHitcom } from "../sources/hitcom-events.ts";

/**
 * Municipal event calendars into the `event` table.
 *
 * Sixty-six towns, seven parser families, one row shape. Which town runs which family is not
 * guessed here — it is the output of a census that fetched every municipality holding an
 * outing inside the hour and recorded what it actually served (`municipal-calendars.json`,
 * and `docs/findings.md` for the numbers). A town whose family was never verified against
 * real markup is absent from that file and is therefore never parsed, because a parser
 * applied on faith is a wrong-place bug waiting for a template change.
 *
 * WHAT THIS STAGE DOES NOT DO, and both refusals are measured rather than cautious:
 *
 *   It does not attach an event to an outing. Coordinate matching on the destination.one
 *   event pool was 59% wrong at 150 m — `Schloss Sigmaringen` collected an MS PowerPoint
 *   course, the Rathausplatz Feierabendhock and the town Halbmarathon — because a
 *   municipality files events at its own default point. `event.outing_id` exists for a human.
 *
 *   It does not geocode a venue. `venue_text` is the municipality's own string and is shown
 *   as such; the coordinate is the town centroid with `coord_precision = 'municipality'`
 *   recorded in the row, because at village scale that is all a drive time can distinguish.
 *
 * NOTHING REACHES A CARD FROM HERE. Rows land with `family_ok` NULL, and the read path treats
 * NULL as "not shown". Filling it is a separate, measured step — 2 539 rows of Blutspende,
 * Gemeinderatssitzung and Altpapiersammlung would be worse than the blank space they replace.
 */

const here = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(here, "../sources/municipal-calendars.json");

/** Politeness per host. These are village web servers, not an API. */
export const HOST_GAP_MS = 1_100;

/**
 * Hosts settled as off-limits, checked before robots.txt is even fetched.
 *
 * `reutlingen.de` and `leo-bw.de` both name `ClaudeBot` in their robots.txt, which binds this
 * pipeline (`NAMED_AGENTS`). Reutlingen was first listed for a catch-all `User-agent: * /
 * Disallow: /`; checked on 2026-11-26 that group is gone, and the file now allows search bots
 * and disallows `GPTBot`, `ClaudeBot` and `Google-Extended` by name, so it stays excluded for
 * that reason instead. `tempus-termine.com` and `frontdesksuite.com` are third-party calendar
 * portals several municipalities delegate to, and both disallow everything — so a town whose calendar
 * lives there is unreachable however permissive its own robots.txt is. An excluded host is a
 * town's ANSWER, not a candidate to route around.
 */
const EXCLUDED_HOSTS: ReadonlySet<string> = new Set([
  "reutlingen.de",
  "www.reutlingen.de",
  "leo-bw.de",
  "www.leo-bw.de",
  "tempus-termine.com",
  "www.tempus-termine.com",
  // Disallow `ClaudeBot`; listed so that an unreachable robots.txt cannot let us in.
  "stuttgart.de",
  "www.stuttgart.de",
  "feuerwehr.stuttgart.de",
  "frontdesksuite.com",
  "reservation.frontdesksuite.com",
]);

/** The families this stage owns. `pruneDepartedTowns` must not reach past them. */
const MUNICIPAL_FAMILIES: readonly Family[] = [
  "contao_microdata",
  "contao_epoch",
  "hw_typo3",
  "kommone_ics",
  "tec_ics",
  "jsonld",
  "hitcom_api",
];

export type CalendarConfig = {
  municipality: string;
  family: Family;
  url: string;
  driveMinutes: number;
  censusCount: number;
  /**
   * Who publishes the calendar, where that is not the town itself. Tübingen's own site has no
   * event database and links to Kulturnetz Tübingen e.V.'s; crediting those rows to the
   * Gemeinde would put a wrong name on the card.
   */
  publisher?: string;
};

/** The credit a town's rows carry: its calendar's publisher, else the Gemeinde. */
export const attributionOf = (town: CalendarConfig): string =>
  town.publisher ?? `Gemeinde ${town.municipality}`;

/**
 * What one town's calendar gave on this run, so a calendar that went quiet can be noticed.
 *
 * `events` counts every page of a paginated calendar, `upcoming` the ones of them that are not
 * over: a page of last year's Termine parses perfectly. `upcoming` is absent on a run from before
 * it was counted and on a town that was not read. `cached` means every page came from the
 * fetch cache rather than the town's server; its events were still parsed. `failed` and
 * `refused` (robots.txt or an excluded host) are about page 1 only: a later page that fails
 * leaves the town `ok` with what its earlier pages gave, and shows in `pagesFailed`. A
 * totals-only record let a town deliver nothing for weeks with nobody the wiser.
 */
export type TownResult = {
  town: string;
  events: number;
  upcoming?: number;
  outcome: "ok" | "cached" | "failed" | "refused";
};

export type EventHarvestStats = {
  towns: number;
  townsFetched: number;
  townsBlocked: number;
  townsFailed: number;
  parsed: number;
  inserted: number;
  updated: number;
  skippedPast: number;
  skippedNoGeo: number;
  withVenue: number;
  /** Rows deleted because their town left the config. Only ever non-zero on a full run. */
  pruned: number;
  /** Rows taken off the lists because their calendar stopped listing them. */
  withdrawn: number;
  byFamily: Record<string, number>;
  /** Calendar pages that answered, page 1 of every town included. */
  pagesFetched: number;
  /** Later calendar pages that failed; their town kept what its earlier pages gave. */
  pagesFailed: number;
  /** Later occurrences of an `hw_typo3` record whose nearer occurrence was stored instead. */
  skippedRepeat: number;
  byTown: TownResult[];
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The agent tokens a rule may be addressed to us by, besides the catch-all.
 *
 * `leo-bw.de` is in `EXCLUDED_HOSTS` because it names `ClaudeBot` and nothing else refuses
 * us there, so this project has already decided that a `ClaudeBot` rule binds this pipeline.
 * That decision has to live in the reader rather than in a hand-maintained host list, or it
 * only holds for the hosts somebody happened to look at. Measured in a one-off probe against
 * a COPY of the database, which fetched `robots.txt` from the 102 municipal hosts the shipped
 * stages had never visited and so brought the cache from 67 files to 169: **7 of the 169 name
 * `ClaudeBot`, and exactly one disagrees with the wildcard reading** — `www.stuttgart.de`,
 * whose `*` group says `Allow: /` and whose `ClaudeBot` group says `Disallow: /`. None of
 * that probe is in `data/was-geht.db`, which holds 0 rows for `stuttgart.de` and 0 files
 * naming `ClaudeBot`: Stuttgart has 115 published outings, more than any other municipality,
 * and nothing has ever fetched it. The exposure this closes is the next stage's, not a past
 * one's, and A/B-ing the two readers over all 64 configured calendar URLs and all 67 cached
 * hosts changes no decision at all.
 *
 * `was-geht` is here because `lib/http.ts` puts it on the wire: a rule addressed to the token
 * we actually announce is the most binding form of refusal there is, and reading only
 * `ClaudeBot` would sail straight past it. The other two are Anthropic's remaining published
 * tokens, listed for the same reason `ClaudeBot` is.
 */
const NAMED_AGENTS = ["was-geht", "claudebot", "anthropic-ai", "claude-web"] as const;

type RobotsRule = { allow: boolean; path: string };

/**
 * Does robots.txt permit us this path?
 *
 * Two readings, and BOTH have to permit us: the merged `User-agent: *` groups, and the
 * merged groups naming an agent token that is us (`NAMED_AGENTS`). A group that is not in
 * the file permits everything, so a host that names nobody is read exactly as before.
 *
 * Requiring both is deliberately STRICTER than RFC 9309, which would have the most specific
 * matching group win outright and ignore the catch-all. Under the RFC a host that closes
 * with `User-agent: * / Disallow: /` — as `reutlingen.de`'s file did when it was excluded —
 * could be re-opened by a generous named group somewhere above it. A rule that cannot tell
 * the two cases apart declines both (ADR 0002), and here declining costs a paragraph of
 * text while accepting costs us a host's stated wishes.
 *
 * Every group for a token is MERGED, per RFC 9309. That merge is not pedantry: it is the
 * only thing that caught `reutlingen.de`, whose file then listed a set of named crawlers with
 * generous rules and closed with a second `*` group saying `Disallow: /`. Reading only
 * the first group reports that host as wide open.
 *
 * A robots.txt we cannot fetch is treated as permissive, which is the standard reading, and a
 * host we already know about never gets here at all.
 */
export function robotsAllows(txt: string, path: string): boolean {
  const groups = robotsGroups(txt);
  for (const agent of ["*", ...NAMED_AGENTS]) {
    const rules = groups.get(agent);
    if (rules !== undefined && !obeys(rules, path)) return false;
  }
  return true;
}

/**
 * Every group in the file, keyed by lowercased agent token and merged across repetitions.
 *
 * CONSECUTIVE `User-agent` LINES SHARE ONE GROUP, and getting that wrong is how a reader
 * misses the common form
 *
 *   User-agent: CCBot
 *   User-agent: ClaudeBot
 *   Disallow: /
 *
 * — where attaching the rule only to the last token named reports the first as unrestricted.
 * A group ends at the first NON-`User-agent` directive after its headers, so the next
 * `User-agent` starts a fresh one. A token that appears with no rules at all is still
 * RECORDED, because `User-agent: *` followed by a bare `Disallow:` is a host saying
 * everything is allowed and must not read as a host that said nothing.
 *
 * ANY directive closes the header block, not just the two we act on, and that is the whole
 * reason this reads `[A-Za-z-]+:` rather than the three keys it cares about. `Crawl-delay`
 * between two `User-agent` lines is ordinary — 6 of the 67 files in the fetch cache
 * are shaped `User-agent: heritrix` / `Crawl-delay: 2` / `User-agent: *` — and a reader that
 * skips the line it does not know keeps collecting header tokens across it, so the two groups
 * merge. That is harmless in the order above and not in the other one: `User-agent: *` /
 * `Crawl-delay: 10` / `User-agent: SemrushBot` / `Disallow: /` would put a stranger's blanket
 * refusal into the catch-all and shut the host, and an `Allow: /` merged the same way wins the
 * length tie against a later catch-all `Disallow: /` and re-opens exactly the `reutlingen.de`
 * case the merge exists to catch.
 */
function robotsGroups(txt: string): Map<string, RobotsRule[]> {
  const groups = new Map<string, RobotsRule[]>();
  let agents: string[] = [];
  let inRules = false;

  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();

    if (key === "user-agent") {
      if (inRules) {
        agents = [];
        inRules = false;
      }
      const token = value.toLowerCase();
      agents.push(token);
      if (!groups.has(token)) groups.set(token, []);
      continue;
    }

    inRules = true;
    if (key !== "allow" && key !== "disallow") continue;
    // A bare `Disallow:` is not a rule, it is the absence of one. The group still exists.
    if (value === "") continue;
    for (const agent of agents) groups.get(agent)?.push({ allow: key === "allow", path: value });
  }
  return groups;
}

/**
 * Does the longest matching rule in this group allow the path?
 *
 * Longest match wins and a tie goes to Allow, as RFC 9309 specifies. `*` matches any run of
 * characters and a trailing `$` anchors the end of the path; length is measured on the
 * PATTERN, which is what the RFC compares, not on what it happened to match.
 *
 * The wildcards are honoured rather than stripped because dropping a rule we cannot parse is
 * the PERMISSIVE direction, and 542 rules across the 67 cached files carry a `*`
 * that is not trailing or a terminal `$` — `/*?type=*`, `/*.pdf$`. A reader that ignores them
 * silently grants itself everything those rules were written to refuse. It changes no decision
 * on any URL the pipeline holds today; it is the next host that it is here for.
 */
function obeys(rules: readonly RobotsRule[], path: string): boolean {
  let best: { allow: boolean; len: number } | null = null;
  for (const rule of rules) {
    if (!patternMatches(rule.path, path)) continue;
    const len = rule.path.length;
    if (!best || len > best.len || (len === best.len && rule.allow)) {
      best = { allow: rule.allow, len };
    }
  }
  return best ? best.allow : true;
}

/** Every character a regex would read as syntax, so a path is compared as the literal it is. */
const REGEX_SPECIAL = /[.+?^${}()|[\]\\]/g;

/**
 * Does a robots.txt path pattern match this path?
 *
 * Built as a regex rather than by hand because `*` may appear anywhere and more than once.
 * Everything except `*` and a terminal `$` is escaped first, so a pattern containing `.` or
 * `(` — which municipal CMS URLs do — cannot quietly become a wildcard of its own.
 */
function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split("*")
    .map((part) => part.replace(REGEX_SPECIAL, "\\$&"))
    .join("[^]*");
  try {
    return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
  } catch {
    // An unparseable pattern is a rule we cannot honour. Refusing to match it is the
    // permissive direction, so fall back to the literal prefix, which never is.
    return path.startsWith(body.split("*")[0] ?? "");
  }
}

/** What an unreadable robots.txt counts as. */
const REFUSE_ALL = "User-agent: *\nDisallow: /";

/**
 * A host's robots.txt as RFC 9309 reads it: a file that does not exist (4xx) permits us, and a
 * server that cannot answer (5xx, a timeout) has not given permission, so it refuses us.
 */
export async function readRobots(db: Db, origin: string, timeoutMs: number, force = false): Promise<string> {
  try {
    const res = await cachedFetch(db, `${origin}/robots.txt`, {
      timeoutMs,
      retries: 1,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      ...(force ? { force: true } : {}),
    });
    if (res.status === 200) return res.body;
    return res.status >= 400 && res.status < 500 ? "" : REFUSE_ALL;
  } catch {
    return REFUSE_ALL;
  }
}

const robotsCache = new Map<string, string>();

export async function mayFetch(db: Db, url: string, force: boolean): Promise<boolean> {
  const parsed = new URL(url);
  if (EXCLUDED_HOSTS.has(parsed.hostname)) return false;

  let txt = robotsCache.get(parsed.hostname);
  if (txt === undefined) {
    txt = await readRobots(db, parsed.origin, 20_000, force);
    robotsCache.set(parsed.hostname, txt);
  }
  return robotsAllows(txt, parsed.pathname + parsed.search);
}

/**
 * Where each municipality is, and how long it takes to drive there.
 *
 * Computed from the outings this database already holds in that town rather than geocoded
 * afresh. Every municipality in the config contains routed outings by construction — the
 * census was built from `outing.municipality` — so the centroid comes from verified
 * coordinates and `drive_minutes` is a real OSRM median rather than an estimate over a
 * geocoded point. It adds no upstream and costs no request.
 *
 * The median, not the mean: one outing up a forest track skews an average and the town centre
 * is what a family actually drives to.
 */
export function computeMunicipalityGeo(db: Db): number {
  const rows = db
    .prepare(
      `SELECT municipality,
              avg(lat) AS lat,
              avg(lon) AS lon,
              count(*) AS n
         FROM outing
        WHERE municipality IS NOT NULL AND status IN ('candidate','published')
        GROUP BY municipality`,
    )
    .all() as Array<{ municipality: string; lat: number; lon: number; n: number }>;

  const medianStmt = db.prepare(
    `SELECT drive_minutes FROM outing
      WHERE municipality = ? AND drive_minutes IS NOT NULL
      ORDER BY drive_minutes
      LIMIT 1 OFFSET (SELECT count(*) / 2 FROM outing
                       WHERE municipality = ? AND drive_minutes IS NOT NULL)`,
  );
  const upsert = db.prepare(
    `INSERT INTO municipality_geo (municipality, lat, lon, drive_minutes, outing_count, computed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (municipality) DO UPDATE SET
       lat = excluded.lat, lon = excluded.lon,
       drive_minutes = excluded.drive_minutes,
       outing_count = excluded.outing_count,
       computed_at = excluded.computed_at`,
  );

  const now = nowIso();
  let written = 0;
  tx(db, () => {
    for (const row of rows) {
      const med = medianStmt.get(row.municipality, row.municipality) as
        | { drive_minutes: number }
        | undefined;
      upsert.run(row.municipality, row.lat, row.lon, med?.drive_minutes ?? null, row.n, now);
      written++;
    }
  });
  return written;
}

/**
 * One occurrence per `hw_typo3` record: the nearest one that is not over.
 *
 * The template prints a recurring Termin once per date under ONE record id — Lichtenstein's
 * record 124 is on page 1 for 26.11. and on page 2 for 17.12. — and the row is keyed by that
 * id, so writing both meant the later date overwrote the nearer one and the family never saw
 * the Termin that was actually next. It happened on single pages too (Dornstadt's record 159,
 * a week apart), but following more pages makes it the common case. The nearer occurrence is
 * the one worth a card; once it is over, the next run's page 1 carries the one after it.
 *
 * Callers pass only events that are not over, so "nearest" is simply the earliest start.
 * Order is otherwise kept.
 */
export function nearestPerRecord(events: MunicipalEvent[]): MunicipalEvent[] {
  const nearest = new Map<string, MunicipalEvent>();
  for (const ev of events) {
    const held = nearest.get(ev.externalId);
    if (!held || ev.startsAt < held.startsAt) nearest.set(ev.externalId, ev);
  }
  return events.filter((ev) => nearest.get(ev.externalId) === ev);
}

export async function harvestEvents(
  db: Db,
  opts: {
    force?: boolean;
    limit?: number;
    maxDriveMinutes?: number;
    only?: string;
    /** How old a cached calendar page may be. The nightly refresh asks for less than a day. */
    maxAgeMs?: number;
  } = {},
): Promise<EventHarvestStats> {
  const stats: EventHarvestStats = {
    towns: 0,
    townsFetched: 0,
    townsBlocked: 0,
    townsFailed: 0,
    parsed: 0,
    inserted: 0,
    updated: 0,
    skippedPast: 0,
    skippedNoGeo: 0,
    withVenue: 0,
    pruned: 0,
    withdrawn: 0,
    byFamily: {},
    pagesFetched: 0,
    pagesFailed: 0,
    skippedRepeat: 0,
    byTown: [],
  };

  const runId = startRun(db, "harvest-events");
  try {
    computeMunicipalityGeo(db);

    const all = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as CalendarConfig[];
    let towns = all;
    if (opts.maxDriveMinutes !== undefined) {
      towns = towns.filter((t) => t.driveMinutes <= (opts.maxDriveMinutes ?? 60));
    }
    if (opts.only) {
      const wanted = new Set(opts.only.split(",").map((s) => s.trim()));
      towns = towns.filter((t) => wanted.has(t.family) || wanted.has(t.municipality));
    }
    if (opts.limit) towns = towns.slice(0, opts.limit);
    stats.towns = towns.length;

    const geo = new Map(
      (
        db.prepare("SELECT municipality, lat, lon, drive_minutes FROM municipality_geo").all() as Array<{
          municipality: string;
          lat: number;
          lon: number;
          drive_minutes: number | null;
        }>
      ).map((g) => [g.municipality, g]),
    );

    const cutoff = localNow(new Date());
    // How far ahead a paginated calendar is followed: the widest window the app ever asks for.
    const horizonDay = localDay(new Date(Date.now() + MAX_RANGE_DAYS * 24 * 60 * 60 * 1000));
    const history = recentTownHistory(db, USUAL_NIGHTS);
    const lastHit = new Map<string, number>();
    const fetchOpts = {
      timeoutMs: 30_000,
      retries: 1,
      // A calendar changes weekly; a month-old copy would quietly serve stale dates.
      maxAgeMs: opts.maxAgeMs ?? 24 * 60 * 60 * 1000,
      ...(opts.force ? { force: true } : {}),
    };
    /** False once any page of the current town came from its server rather than the cache. */
    let everyPageCached = true;
    /** One calendar page after robots.txt allowed it: the host gap, the cache, the timeout. */
    const fetchPage = async (url: string): Promise<string> => {
      const host = new URL(url).hostname;
      const since = Date.now() - (lastHit.get(host) ?? 0);
      if (since < HOST_GAP_MS) await sleep(HOST_GAP_MS - since);
      lastHit.set(host, Date.now());
      const res = await cachedFetch(db, url, fetchOpts);
      if (!res.cached) everyPageCached = false;
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      return res.body;
    };

    for (const town of towns) {
      const host = new URL(town.url).hostname;

      if (!(await mayFetch(db, town.url, opts.force ?? false))) {
        stats.townsBlocked++;
        stats.byTown.push({ town: town.municipality, events: 0, outcome: "refused" });
        process.stdout.write(`  ${town.municipality}: robots.txt refuses ${host}\n`);
        continue;
      }

      // Every later page is asked of robots.txt and paced exactly like page 1.
      const fetchLater = async (url: string): Promise<string | null> => {
        if (!(await mayFetch(db, url, opts.force ?? false))) {
          process.stdout.write(`  ${town.municipality}: robots.txt refuses ${url}\n`);
          return null;
        }
        try {
          return await fetchPage(url);
        } catch (err) {
          process.stdout.write(`  ${town.municipality}: ${url}: ${(err as Error).message}\n`);
          throw err;
        }
      };

      let paged: Awaited<ReturnType<typeof collectPages>>;
      everyPageCached = true;
      try {
        const body = await fetchPage(town.url);
        // A hitcom calendar page holds only the token for its list, so the town is not read
        // until the list's first page is: a missing token or a broken list is a FAILED town,
        // never "0 events, ok".
        paged = town.family === "hitcom_api"
          ? await collectHitcom(town.url, body, fetchLater, { horizonDay })
          : await collectPages(town.family, town.url, body, fetchLater, { horizonDay });
      } catch (err) {
        stats.townsFailed++;
        stats.byTown.push({ town: town.municipality, events: 0, outcome: "failed" });
        process.stdout.write(`  ${town.municipality}: ${(err as Error).message}\n`);
        continue;
      }
      stats.townsFetched++;
      stats.pagesFetched += paged.pagesFetched;
      stats.pagesFailed += paged.pagesFailed;

      const events = paged.events;
      stats.parsed += events.length;
      const live = events.filter((ev) => effectiveEnd(ev.startsAt, ev.endsAt) >= cutoff);
      const result: TownResult = {
        town: town.municipality,
        events: events.length,
        upcoming: live.length,
        outcome: everyPageCached ? "cached" : "ok",
      };
      stats.byTown.push(result);
      stats.byFamily[town.family] = (stats.byFamily[town.family] ?? 0) + events.length;

      const place = geo.get(town.municipality);
      if (!place) {
        // Cannot happen from the shipped config, whose towns all come from `outing`, but a
        // hand-added row must not silently get a NULL coordinate and then a NULL drive time,
        // which would make it invisible to every filter rather than obviously wrong.
        stats.skippedNoGeo += events.length;
        continue;
      }

      tx(db, () => {
        stats.skippedPast += events.length - live.length;
        const toWrite = town.family === "hw_typo3" ? nearestPerRecord(live) : live;
        stats.skippedRepeat += live.length - toWrite.length;
        for (const ev of toWrite) {
          const { isNew } = upsertEvent(db, town, ev, place);
          if (isNew) stats.inserted++;
          else stats.updated++;
          if (ev.venueText) stats.withVenue++;
        }
        stats.withdrawn += markWithdrawn(db, {
          sourceKind: town.family,
          prefix: `${town.municipality}#`,
          events,
          coverage: paged.coverage,
          result,
          history,
        }, new Date());
      });
    }

    stats.pruned = pruneDepartedTowns(db, all, opts);

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Delete the events of a town that is no longer in the config.
 *
 * Without this a dropped town's rows sit in the table for ever, still dated, still inside the
 * drive rings, and still reaching whatever reads `event` — which is the worst kind of stale,
 * because nothing in the run that dropped the town mentions them again.
 *
 * ONLY ON A FULL RUN. `--limit`, `--only` and `--max-drive` all narrow the town list, and a
 * prune driven by a narrowed list would delete the towns the operator merely skipped.
 *
 * A row whose `source_kind` is not one of the municipal families is never touched — the
 * `human` layer is not the pipeline's to remove (ADR 0002), and a venue calendar's rows are
 * not this stage's to remove either.
 */
export function pruneDepartedTowns(
  db: Db,
  all: CalendarConfig[],
  opts: { limit?: number; maxDriveMinutes?: number; only?: string },
): number {
  if (opts.limit !== undefined || opts.only !== undefined || opts.maxDriveMinutes !== undefined) {
    return 0;
  }
  const keep = all.map((t) => t.municipality);
  const holes = keep.map(() => "?").join(", ");
  // Scoped to the municipal families. A venue calendar files its events under the town it
  // stands in — the Freilichtmuseum's under Beuren — and those rows belong to the venue
  // harvest, which prunes its own.
  const families = MUNICIPAL_FAMILIES.map(() => "?").join(", ");
  const departed = db
    .prepare(
      `SELECT id FROM event
        WHERE source_kind IN (${families}) AND municipality NOT IN (${holes})
          AND (family_verdict IS NULL OR family_verdict <> ?)`,
    )
    .all(...MUNICIPAL_FAMILIES, ...keep, RETIRED_VERDICT) as Array<{ id: number }>;
  // A bookmarked Termin is retired rather than deleted: the bookmark would cascade with it.
  return deleteOrRetire(db, departed.map((r) => r.id)).deleted;
}

/** How far a calendar's own published point may sit from the town it claims to be in. */
const MAX_FROM_TOWN_M = 25_000;

/**
 * Where this event actually is, and how sure we are.
 *
 * A calendar that publishes a coordinate for the Termin outranks the town centroid, because
 * the centroid is a stand-in for exactly this and nothing else. It is still CHECKED rather
 * than believed: a point more than 25 km from the municipality it was filed under is a
 * template error or a copied record, and the centroid it would replace is at least honestly
 * labelled. The same threshold `events:geocode` uses, for the same reason.
 */
function placeOf(
  ev: MunicipalEvent,
  place: { lat: number; lon: number; drive_minutes: number | null },
): { lat: number; lon: number; drive_minutes: number | null; precision: "venue" | "municipality" } {
  const { lat, lon } = ev;
  if (typeof lat === "number" && typeof lon === "number"
    && haversineM({ lat, lon }, { lat: place.lat, lon: place.lon }) <= MAX_FROM_TOWN_M) {
    // The drive time belongs to the centroid that was routed, not to this point. NULL says
    // "not known yet" and `events:geocode --force` is what fills it in from the real place;
    // carrying the centroid's number over would state a precision the row does not have.
    return { lat, lon, drive_minutes: null, precision: "venue" };
  }
  return { ...place, precision: "municipality" };
}

function upsertEvent(
  db: Db,
  town: CalendarConfig,
  ev: MunicipalEvent,
  centroid: { lat: number; lon: number; drive_minutes: number | null },
): { isNew: boolean } {
  const now = nowIso();
  const place = placeOf(ev, centroid);
  // The id is scoped to the town as well as the family: two municipalities on the same
  // template both number their records from 1, so `hw_typo3`+`3455` alone collides.
  const externalId = `${town.municipality}#${ev.externalId}`;

  const existing = db
    .prepare("SELECT id FROM event WHERE source_kind = ? AND external_id = ?")
    .get(town.family, externalId) as { id: number } | undefined;

  if (existing) {
    // `family_ok` is deliberately NOT reset: a judgement already made about this event stands
    // across re-harvests, the same way the `human` field layer survives a re-sync.
    //
    // AND NEITHER IS A VENUE COORDINATE, for exactly the same reason. This UPDATE used to
    // write the town centroid and `coord_precision = 'municipality'` unconditionally, so a
    // re-harvest silently undid every point `events:geocode` had resolved from the venue's
    // own street address — 707 events on the last run. Caught by re-harvesting one family and
    // watching its 153 rows drop back to the centroid. A stage that overwrites a
    // better-evidenced answer with a weaker one is the same failure as overwriting a `human`
    // layer; the calendar feed is not a source of coordinates, it is a source of dates.
    db.prepare(
      `UPDATE event SET title = ?, title_norm = ?, summary = ?, venue_text = ?, organizer = ?,
                        starts_at = ?, ends_at = ?, all_day = ?,
                        lat = CASE WHEN coord_precision = 'venue' THEN lat ELSE ? END,
                        lon = CASE WHEN coord_precision = 'venue' THEN lon ELSE ? END,
                        drive_minutes = CASE WHEN coord_precision = 'venue'
                                             THEN drive_minutes ELSE ? END,
                        coord_precision = CASE WHEN coord_precision = 'venue'
                                               THEN 'venue' ELSE ? END,
                        url = ?, source_cancelled = ?, last_seen_at = ?,
                        missing_since = NULL, withdrawn_at = NULL
                  WHERE id = ?`,
    ).run(
      ev.title, titleNorm(ev.title), ev.summary, ev.venueText, ev.organizer,
      ev.startsAt, ev.endsAt, ev.allDay ? 1 : 0, place.lat, place.lon,
      place.drive_minutes, place.precision, ev.url, ev.cancelled ? 1 : 0, now, existing.id,
    );
    return { isNew: false };
  }

  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                        venue_text, organizer, starts_at, ends_at, all_day, lat, lon,
                        coord_precision, drive_minutes, url, licence, attribution,
                        source_cancelled, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    town.family, externalId, town.municipality, ev.title, titleNorm(ev.title), ev.summary,
    ev.venueText, ev.organizer, ev.startsAt, ev.endsAt, ev.allDay ? 1 : 0,
    place.lat, place.lon, place.precision, place.drive_minutes, ev.url,
    attributionOf(town), ev.cancelled ? 1 : 0, now, now,
  );
  return { isNew: true };
}
