import type { Upstream } from "./run.ts";
import { upstreamsOf } from "./run.ts";

/**
 * Planning a `run` command: several stages at once, without four terminals and without
 * two of them fighting over one service.
 *
 * A LANE is a comma-separated list of stages that run one after another. Lanes run at the
 * same time as each other. `run photos:tags,photos,wikipedia:geo geocode photos:web` is
 * three lanes: the Wikimedia stages in the household's order, Nominatim, and Bing, all going
 * at once, finishing in roughly the time the longest lane takes rather than the sum.
 *
 * WHY LANES RATHER THAN "GIVE ME STAGES AND I WILL GROUP THEM". Grouping by upstream
 * automatically is the obvious design and it is wrong here, because the photo stages carry
 * an ordering rule that CROSSES upstreams. `docs/pipeline.md`: every free photo stage runs
 * before `photos:maps`, and that is the household's preference for freely licensed pictures
 * written as a run order — but `photos` is Wikimedia, `photos:web` is Bing and `photos:maps`
 * is Google, so an automatic grouper would cheerfully start all three together and let Maps
 * take a card the free tiers would have filled. A machine cannot see that constraint in the
 * upstreams, so the human types it: put the stages that must not overtake each other in one
 * lane, and leave `photos:maps` out of the command entirely until the free ones are done.
 *
 * What the planner DOES enforce is the thing a human cannot be relied on to check, which is
 * the same thing `startRun` refuses at the row level: no two lanes may touch one upstream.
 * It is checked before anything starts, so a mistake costs a message rather than a lane that
 * dies three seconds in while the others run for three hours.
 */

/**
 * CLI command -> the `pipeline_run.stage` it opens.
 *
 * The two vocabularies genuinely differ — `endorse` opens `endorsement`, `photos:licences`
 * opens `photos-backfill` — so the mapping is written down once here rather than guessed at
 * by replacing colons with hyphens, which would silently give three commands no upstream at
 * all and thereby exempt them from the lock.
 *
 * `null` means the command opens no run row — `index` is the only one — which is not the same
 * as holding nothing; see `UPSTREAMS_OF_ROWLESS_COMMAND` below. `coverage` and `stats` are
 * reports, not stages, and are absent entirely: they have no place in a lane.
 */
export const RUN_STAGE_OF_COMMAND: Record<string, string | null> = {
  "harvest:osm": "harvest-osm",
  "harvest:wikidata": "harvest-wikidata",
  cluster: "cluster",
  "cluster:repair": "cluster-repair",
  "outings:dedupe": "outings-dedupe",
  "drive-times": "drive-times",
  endorse: "endorsement",
  geocode: "geocode",
  "events:geocode": "events-geocode",
  // AFTER `geocode`, always: the qualifier is the municipality, and `geocode` is what puts it
  // on the row. `cluster` runs before that and can therefore only PRESERVE a qualifier it
  // finds, never derive one. Run `index` afterwards — `buildIndex` hashes name and
  // municipality into `source_hash`, so it re-embeds exactly the rows this renamed.
  "names:qualify": "names-qualify",
  // A one-off beside it: same table, same `human` guard, different defect. It writes no
  // qualifier, so the two are independent and either order works.
  "names:english": "names-english",
  "vanished:retire": "vanished-repair",
  publish: "publish",
  nearby: "nearby",
  approach: "approach",
  facts: "facts",
  "facts:repair": "facts-repair",
  summarise: "summarise",
  "wikipedia:geo": "wikipedia-geo",
  photos: "photos",
  "photos:tags": "photos-tags",
  "photos:commons": "photos-commons",
  "photos:web": "photos-web",
  "photos:maps": "photos-maps",
  "photos:mapillary": "photos-mapillary",
  "photos:panoramax": "photos-panoramax",
  "photos:licences": "photos-backfill",
  "photos:repair": "photos-repair",
  "photos:dedupe": "photos-dedupe",
  "wikipedia:repair": "wikipedia-repair",
  "summaries:repair": "summary-repair",
  "summaries:junk": "summary-junk",
  "summaries:article": "summary-article",
  // Both ask their source by coordinate rather than by name, which is why they can be run
  // unattended: the name matching that produced every wrong-place photograph this pipeline
  // has had is simply not in their path.
  denkmal: "denkmal",
  "denkmal:vanished": "denkmal-vanished",
  towers: "towers",
  "harvest:destination-one": "harvest-destination-one",
  "destination-one": "destination-one-cards",
  "harvest:events": "harvest-events",
  "events:detail": "events-detail",
  "kommone:detail": "kommone-detail",
  "kommone:categories": "kommone-categories",
  "press:photos": "press-photos",
  "harvest:venue-events": "harvest-venue-events",
  "events:family": "events-family",
  "events:hosts": "events-hosts",
  // Reads relation geometry from Overpass to check a stated distance against the route that
  // was actually mapped, so it holds the `overpass` upstream and must not share a lane with
  // `harvest:osm`.
  "route-link": "route-link",
  index: null,
};

/**
 * What a command holds when it opens no run row, and therefore cannot be locked.
 *
 * `index` embeds every outing through the local Ollama server; `summarise` and
 * `wikipedia:geo` compress their extracts through the same one. "Local" is not "private" —
 * it is one instance holding one model, and a second client running a different model makes
 * it unload and reload between requests, which is the same quiet slowness as a 429.
 *
 * Declared HERE rather than in `UPSTREAMS_OF` because `buildIndex` writes no `pipeline_run`
 * row, so there is nothing for `startRun` to refuse against. The consequence is worth being
 * plain about: this stops `run summarise index`, and it does not stop a second terminal.
 * Giving `index` a run row would close that, and is a bigger change than this one.
 */
const UPSTREAMS_OF_ROWLESS_COMMAND: Record<string, readonly Upstream[]> = {
  index: ["ollama"],
};

export type LanePlan =
  | { ok: true; lanes: string[][] }
  | { ok: false; message: string };

/** Whether this is a stage that may go in a lane. `Object.hasOwn`, never `in`: `toString`
 * and `constructor` are on every object's prototype, and a lane called `constructor` would
 * otherwise plan cleanly, print the whole USAGE block into the tagged output and report
 * itself as a success. */
export const isLaneStage = (command: string): boolean =>
  Object.hasOwn(RUN_STAGE_OF_COMMAND, command);

/** The upstreams a lane holds over its whole length, since its stages run in sequence. */
export function laneUpstreams(lane: readonly string[]): Upstream[] {
  const out = new Set<Upstream>();
  for (const command of lane) {
    if (!isLaneStage(command)) continue;
    // `isLaneStage` above has already established the key is there, so the falsy branch is
    // the `null` one: a command with no run row, whose upstreams live in the other table.
    const stage = RUN_STAGE_OF_COMMAND[command];
    const held = stage ? upstreamsOf(stage) : UPSTREAMS_OF_ROWLESS_COMMAND[command] ?? [];
    for (const u of held) out.add(u);
  }
  return [...out];
}

/**
 * Turn `["photos:tags,photos", "geocode"]` into lanes, or say why it cannot be run.
 *
 * Refusals are returned rather than thrown because every one of them is a message for the
 * person at the keyboard, and a stack trace is a worse version of that message.
 */
export function planLanes(args: readonly string[]): LanePlan {
  const lanes = args
    .map((a) => a.split(",").map((s) => s.trim()).filter(Boolean))
    .filter((lane) => lane.length > 0);

  if (lanes.length === 0) {
    return {
      ok: false,
      message:
        "run needs at least one lane, e.g.\n" +
        "  run photos:tags,photos,wikipedia:geo geocode photos:web\n" +
        "Stages inside a lane run in order; lanes run at the same time.",
    };
  }

  const unknown = lanes.flat().filter((c) => !isLaneStage(c));
  if (unknown.length > 0) {
    return {
      ok: false,
      message:
        `not a stage that can go in a lane: ${unknown.join(", ")}\n` +
        `known: ${Object.keys(RUN_STAGE_OF_COMMAND).sort().join(" ")}`,
    };
  }

  // Two lanes naming one stage is a typo every time. It slips past the upstream check when
  // the stage talks to nothing — `run facts,cluster harvest:osm,cluster` holds no upstream
  // twice — and there is no reading of it that anybody meant.
  const seen = new Set<string>();
  for (const command of lanes.flat()) {
    if (seen.has(command)) {
      return { ok: false, message: `${command} appears twice; a stage runs once per command.` };
    }
    seen.add(command);
  }

  const held = new Map<Upstream, { lane: number; commands: string[] }>();
  for (const [i, lane] of lanes.entries()) {
    for (const upstream of laneUpstreams(lane)) {
      const already = held.get(upstream);
      if (already) {
        return {
          ok: false,
          message:
            `lane ${already.lane + 1} (${already.commands.join(",")}) and lane ${i + 1} ` +
            `(${lane.join(",")}) both talk to ${upstream}.\n` +
            `One service, one client: put them in the SAME lane, separated by a comma, so ` +
            `they run one after another.`,
        };
      }
      held.set(upstream, { lane: i, commands: [...lane] });
    }
  }

  return { ok: true, lanes };
}
