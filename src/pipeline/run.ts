import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

/**
 * Pipeline run bookkeeping.
 *
 * These lived in `harvest-osm.ts` and were imported from there by every other stage, which
 * made the OSM harvester look like a dependency of geocoding. They are their own thing.
 */

/**
 * How long a run may sit unfinished before we conclude the process that owned it is gone.
 *
 * Nothing here takes six hours. A run still marked `running` after that was killed —
 * Ctrl-C, a closed terminal, a machine that slept — and its row will otherwise sit in the
 * table forever, making `stats` and any "is the pipeline busy?" check permanently wrong.
 */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * The shared service a stage spends its request budget on.
 *
 * This exists because a `pipeline_run` row is now a LOCK as well as a record, and the thing
 * it locks is not the stage — it is the service on the other end. Two stages that talk to
 * different services have completely independent budgets and are free to run at the same
 * time; two that talk to the same one are one client being impolite in two windows.
 *
 * Measured on the live corpus, run one after another: wikipedia-geo 188 min, photos 170,
 * photos-web 42, geocode 31. Those four touch Wikimedia, Wikimedia, Bing and Nominatim — so
 * three of the four can start together and the set costs what the longest one costs instead
 * of the sum. That is the entire argument for this file having a lock in it.
 *
 * `wikidata` is deliberately NOT its own value even though `harvest-wikidata` talks to
 * query.wikidata.org rather than to the MediaWiki API. It is the same operator behind the
 * same edge, the rate limit we actually hit was enforced there, and the only thing
 * separating them would buy is permission to run a stage from the harvest chain — which is
 * sequential anyway — beside a photo stage. Grouping costs nothing we want and errs the
 * safe way.
 */
export type Upstream =
  | "wikimedia"
  | "overpass"
  | "nominatim"
  | "osrm"
  | "elevation"
  | "bing"
  | "google"
  | "ollama"
  // The LGL geoportal proxy, which fronts both Denkmalpflege WMS services: one operator,
  // one edge, so one value — the same argument that keeps `wikidata` folded into
  // `wikimedia`.
  | "lgl"
  | "albverein"
  // meta.et4.de, the destination.one open-data pool. Its own operator and its own edge, and
  // nothing else in the pipeline talks to it — so a harvest from it may run beside anything.
  | "destination_one"
  // graph.mapillary.com and its image CDN. One operator, a documented per-minute search limit.
  | "mapillary"
  // api.panoramax.xyz, the federated meta-catalog, and the instances whose files it points at.
  // Free and volunteer-run, so it gets its own lock like every other shared service.
  | "panoramax"
  // Sixty-six municipal web servers, which are NOT one operator — so this value is not a
  // rate limit, it is a courtesy lock. Two event harvests at once would hit the same village
  // servers twice over, and those are the least able to absorb it of anything we touch.
  | "municipal"
  // The web servers of venues we publish as outings — one museum today. Separate from
  // `municipal` because they are separate operators, and a venue harvest may therefore run
  // beside a municipal one without either host seeing two clients.
  | "venue";

/**
 * Which upstreams each stage holds while it runs, keyed by the name the stage passes to
 * `startRun` — the string that lands in `pipeline_run.stage`, not the CLI command.
 *
 * Every stage is listed, including the ones that touch no network at all, and that is the
 * point of the table rather than an oversight: an empty list is a DECLARATION that the stage
 * was looked at and found to be offline, where a missing key would be the same silence that
 * let "run them one at a time" go unenforced for two years. `run.test.ts` reads the stage
 * files and fails if any `startRun` literal is absent from here.
 *
 * `approach` holds two, which is why this is a list and not a single value: one Overpass
 * query for the region's car parks, then EU-DEM for the climb.
 */
export const UPSTREAMS_OF: Record<string, readonly Upstream[]> = {
  // adding places
  "harvest-osm": ["overpass"],
  "harvest-wikidata": ["wikimedia"],
  "harvest-destination-one": ["destination_one"],
  cluster: [],
  "drive-times": ["osrm"],
  geocode: ["nominatim"],
  // Nominatim for the address, OSRM for the drive time that follows from it.
  "events-geocode": ["nominatim", "osrm"],
  endorsement: [],
  publish: [],

  // improving places
  nearby: ["overpass"],
  approach: ["overpass", "elevation"],
  facts: [],
  // Both of these compress a Wikipedia extract through the LOCAL Ollama server before they
  // store it, so they hold a second shared service that is easy to forget precisely because
  // it is on this machine. It is still one instance with one model loaded at a time: put a
  // second client on it running a different model and Ollama unloads and reloads between
  // requests, and both sides go quietly slow — the same failure as a 429, with no status
  // code to notice. `index` holds it too; see `lanes.ts`, since it opens no run row.
  summarise: ["wikimedia", "ollama"],
  "wikipedia-geo": ["wikimedia", "ollama"],
  // Holds Ollama for the same reason those two do: it compresses a sourced paragraph
  // through the local model before storing it.
  denkmal: ["lgl", "ollama"],
  // The same WMS, and NOT Ollama: this pass compresses nothing, so that a dry run can promise
  // exactly the sentence `--apply` will write.
  "denkmal-vanished": ["lgl"],
  towers: ["albverein"],
  photos: ["wikimedia"],
  "photos-tags": ["wikimedia"],
  "photos-commons": ["wikimedia"],
  "photos-backfill": ["wikimedia"],
  // One municipal photograph per Veranstalter, so the Termine nobody photographed reach
  // something honest. Commons only, hence the same lock as every other Wikimedia stage.
  "photos-hosts": ["wikimedia"],
  "photos-web": ["bing"],
  "photos-maps": ["google"],
  // Street-level pictures that face the place, CC BY-SA, for cards the Commons stages left
  // short. Each talks to one operator only, so either may run beside the Wikimedia stages.
  "photos-mapillary": ["mapillary"],
  "photos-panoramax": ["panoramax"],
  // Fetches every picture URL the corpus holds, whoever published it: Commons, the sixty-six
  // municipal servers, the venue sites, the destination.one CDN and the street-level
  // services. So it declares them all and is exclusive with almost everything by design. It is a courtesy lock more than a rate
  // limit - this stage exists precisely so those hosts are asked once instead of on every
  // scroll, and running it beside a harvest would undo half of that in the same minute.
  "photos-store": ["wikimedia", "municipal", "venue", "destination_one", "mapillary", "panoramax"],

  // one-offs, all of which replay what is already in the database
  "cluster-repair": [],
  "tags-repair": [],
  // Groups the rows the app shows by name and municipality and merges them. Reads and writes
  // outing, image, source_ref and outing_tag; asks nobody anything.
  "outings-dedupe": [],
  "facts-repair": [],
  "photos-repair": [],
  "photos-dedupe": [],
  "wikipedia-repair": [],
  "summary-repair": [],
  "summary-junk": [],
  "summary-article": [],
  "names-qualify": [],
  "names-english": [],
  "vanished-repair": [],

  // reads only what the destination.one harvest already stored on the POI
  "destination-one-cards": [],
  // A local join against the route relations the OSM harvest already stored, plus one
  // `out geom` call per batch of 25 to check that each route closes and is as long as its
  // own `distance` tag says. Roughly two requests, cached for thirty days.
  "route-link": ["overpass"],

  // 66 municipal calendars, one host at a time. See the `municipal` note above.
  "harvest-events": ["municipal"],
  // The same town web sites, one page deeper: each Termin's own detail page.
  "events-detail": ["municipal"],
  // The komm.ONE portals behind four of those calendars, one JSON request per town. Same
  // hosts as `harvest-events`, so the same lane: they publish Crawl-delay: 30 and two stages
  // hitting them at once would be two requests where the town asked for one.
  "kommone-detail": ["municipal"],
  // Reads the same one-request-per-town portal payload `kommone-detail` reads, so it holds
  // the same upstream: two stages asking those hosts at once would be two requests where the
  // town's robots.txt asked for one every thirty seconds.
  "kommone-categories": ["municipal"],
  // The only credited photo library in the corpus belongs to a VENUE, not a town: 0 of 63
  // municipalities state a reuse grant, 522 pages fetched. So this reads the same host
  // `harvest-venue-events` reads, and holds the same upstream.
  "press-photos": ["venue"],
  // One venue's own site, listing plus a detail page per upcoming event.
  "harvest-venue-events": ["venue"],
  // No upstream at all: it re-reads rows already in the table and touches no network.
  "events-family": [],
  // Likewise: it reads two JSON registries off disk and writes one column.
  "events-hosts": [],
};

export const upstreamsOf = (stage: string): readonly Upstream[] => UPSTREAMS_OF[stage] ?? [];

type Holder = { id: number; stage: string; startedAt: string; upstream: Upstream };

/**
 * Refusal when another live run already holds the upstream this stage needs.
 *
 * It is loud on purpose. The failure this replaces was silent: two runs against Wikimedia
 * trip the per-IP limit, `cachedFetch` backs off exponentially, and both simply become slow.
 * Neither reports anything, and on the second occasion a photo stage stored four pictures in
 * ten minutes and looked like it was working.
 *
 * The message names the row, its age and the SQL to clear it, because the one legitimate way
 * to meet this error is a run somebody killed by hand: the process is gone, the row still
 * says `running`, and without an id and a remedy the reader's only visible option is to wait
 * six hours for the reaper. It also says what is still allowed, so the rule does not read as
 * "one stage at a time" — which is the convention this is replacing, not the one it enforces.
 */
export class UpstreamBusyError extends Error {
  constructor(stage: string, holder: Holder) {
    const ageMin = Math.round((Date.now() - Date.parse(holder.startedAt)) / 60_000);
    super(
      `${stage} needs ${holder.upstream}, and pipeline_run ${holder.id} (${holder.stage}) has ` +
        `held it for ${ageMin} min, since ${holder.startedAt}.\n` +
        `Two clients on one service is what trips the per-IP limit, and neither run reports ` +
        `it — they just go quietly slow.\n` +
        `A stage against a DIFFERENT upstream may start right now; that is the point of the ` +
        `rule.\n` +
        `If run ${holder.id} was killed by hand, its row is reaped ` +
        `${STALE_AFTER_MS / 3_600_000} h after it started, or free it now with:\n` +
        `  UPDATE pipeline_run SET status = 'failed', finished_at = datetime('now'), ` +
        `error = 'killed by hand' WHERE id = ${holder.id};`,
    );
    this.name = "UpstreamBusyError";
  }
}

/**
 * Runs this process opened and has not closed yet.
 *
 * `reapStaleRuns` must never close one of these. Before concurrency existed that could not
 * happen for a reason worth writing down rather than trusting: reaping a row whose process is
 * still alive was only ever a cosmetic lie in the history table, because `finishRun` writes
 * the true status over it at the end. It is not cosmetic any more — a reaped row RELEASES its
 * upstream, so a second run against the same service could start beside the first, which is
 * precisely the collision this file now exists to prevent.
 *
 * Six hours is still comfortable headroom against a 188-minute worst case, and concurrency
 * does not lengthen any individual run — each stage does the same work, alongside others
 * rather than after them. But the `run` command starts its lanes in ONE process, so the
 * siblings most likely to overlap a reap are all in this set, and excluding them turns
 * "comfortable" into "cannot happen". Runs in another terminal are still governed by the
 * six-hour rule alone.
 */
const liveHere = new Set<number>();

/**
 * Close out runs that were abandoned rather than finished.
 *
 * Called on every `startRun`, because that is the moment we know a human is at the keyboard
 * and the cost is one indexed UPDATE. Marked `failed` rather than deleted: that a run died
 * is real history, and the error says so plainly instead of leaving a mystery.
 */
export function reapStaleRuns(db: Db): number {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS).toISOString();
  const spared = [...liveHere].map(Number);
  const res = db
    .prepare(
      `UPDATE pipeline_run
          SET status = 'failed',
              finished_at = ?,
              error = 'abandoned: the process died without finishing this run'
        WHERE status = 'running' AND started_at < ?
          ${spared.length > 0 ? `AND id NOT IN (${spared.join(",")})` : ""}`,
    )
    .run(nowIso(), cutoff);
  return Number(res.changes);
}

/**
 * The live run holding any of these upstreams, or null when they are all free.
 *
 * Exported so the `run` command can ask the same question about every lane BEFORE it starts
 * any of them. Asking early is only a courtesy — `startRun` is the real gate, and it has to
 * be, because between the courtesy check and the start somebody else can begin a run.
 */
export function upstreamHolder(db: Db, wanted: readonly Upstream[]): Holder | null {
  const rows = db
    .prepare("SELECT id, stage, started_at FROM pipeline_run WHERE status = 'running' ORDER BY id")
    .all() as Array<{ id: number; stage: string; started_at: string }>;

  for (const row of rows) {
    const clash = upstreamsOf(row.stage).find((u) => wanted.includes(u));
    if (clash) return { id: row.id, stage: row.stage, startedAt: row.started_at, upstream: clash };
  }
  return null;
}

/**
 * Open a run row, refusing while another live run holds one of this stage's upstreams.
 *
 * The refusal is the whole change: `docs/pipeline.md` has said "one at a time" since the
 * first Overpass block, and the instruction has been ignored twice by people who had read
 * it — because nothing enforced it and a collision does not look like a collision. Read the
 * rule the other way round and it is mostly a PERMISSION: everything that does not share an
 * upstream may now run together, on purpose.
 */
export function startRun(db: Db, stage: string): number {
  // BEGIN IMMEDIATE, and not the deferred BEGIN that `tx()` uses: the look and the insert
  // have to be ONE write transaction or the lock is defeated by the very thing it is for.
  // Two invocations launched together — `pipeline photos & pipeline wikipedia:geo &` — would
  // otherwise both read "nothing running" and both insert, and we would be two clients on
  // Wikimedia with a lock in the code saying we cannot be. `busy_timeout` makes the second
  // one wait for the first rather than fail.
  //
  // Nothing calls this from inside a transaction, and if anything ever did, SQLite would say
  // so loudly here rather than let the check drift back out of the write.
  let id: number;
  db.exec("BEGIN IMMEDIATE");
  try {
    reapStaleRuns(db);

    const wanted = upstreamsOf(stage);
    if (wanted.length > 0) {
      const holder = upstreamHolder(db, wanted);
      if (holder) throw new UpstreamBusyError(stage, holder);
    }

    const res = db
      .prepare("INSERT INTO pipeline_run (stage, started_at) VALUES (?, ?)")
      .run(stage, nowIso());
    id = Number(res.lastInsertRowid);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  db.exec("COMMIT");

  liveHere.add(id);
  return id;
}

export function finishRun(
  db: Db,
  id: number,
  status: "ok" | "failed",
  stats: unknown,
  error?: string,
): void {
  db.prepare(
    "UPDATE pipeline_run SET finished_at = ?, status = ?, stats = ?, error = ? WHERE id = ?",
  ).run(nowIso(), status, JSON.stringify(stats), error ?? null, id);
  // The row is closed, so it holds nothing and no longer needs protecting from the reaper.
  liveHere.delete(id);
}
