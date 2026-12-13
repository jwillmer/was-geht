/**
 * Fetches the map files on its own, so a fresh container needs no manual step.
 *
 * The map is self-hosted (ADR 0006): one PMTiles file for the region and the label fonts and
 * icons, all on the data volume next to the database. `scripts/tiles.sh` and
 * `scripts/map-assets.sh` make them. Until this existed the operator had to run both by hand
 * once, and remember to refresh the tiles monthly; a forgotten step meant an empty map.
 *
 * With WASGEHT_MAP_DOWNLOAD=on (the image sets it) the server checks once at start and then
 * daily: missing fonts or sprites are fetched, and the tiles are cut when the file is missing or
 * older than REFRESH_DAYS. Both scripts write beside the target and move into place, so the
 * server keeps serving the old files while a run is under way, and a failed run leaves them
 * standing. A failure is logged and tried again the next day; it never stops the server.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

/** Protomaps keeps daily builds for a week; a monthly cut keeps roads and names current. */
export const REFRESH_DAYS = 30;
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MapFilesSettings {
  enabled: boolean;
}

export function mapFilesSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  settings: MapFilesSettings;
  error?: string;
} {
  const raw = (env.WASGEHT_MAP_DOWNLOAD ?? "off").trim().toLowerCase();
  if (raw === "on") return { settings: { enabled: true } };
  if (raw === "off" || raw === "") return { settings: { enabled: false } };
  return {
    settings: { enabled: false },
    error: `WASGEHT_MAP_DOWNLOAD is "${raw}"; expected on or off. Map download stays off.`,
  };
}

/** The files the map style reads; any one missing means the set is fetched again. */
const ASSET_PROBES = [
  "fonts/Noto Sans Regular/0-255.pbf",
  "fonts/Noto Sans Medium/0-255.pbf",
  "fonts/Noto Sans Italic/0-255.pbf",
  "sprites/v4/light.json",
  "sprites/v4/light.png",
];

const mtimeMs = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

/** What needs fetching in `tilesDir` at `now`. */
export function mapFilesDue(tilesDir: string, now: number): { assets: boolean; tiles: boolean } {
  const assets = ASSET_PROBES.some((p) => mtimeMs(join(tilesDir, p)) === null);
  const tilesAt = mtimeMs(join(tilesDir, "region.pmtiles"));
  const tiles = tilesAt === null || now - tilesAt > REFRESH_DAYS * DAY_MS;
  return { assets, tiles };
}

/** Runs one script; resolves to its exit code. */
export type RunScript = (script: string) => Promise<number>;

/**
 * The real runner: bash on the script, its lines into the log, and only the tail of its error
 * output on a failure. pmtiles draws a progress bar ("fetching chunks") that is dropped: one
 * run printed over 400 of those lines.
 */
export function bashRunner(scriptsDir: string, env: NodeJS.ProcessEnv): RunScript {
  return (script) =>
    new Promise((resolveRun) => {
      const child = spawn("bash", [join(scriptsDir, script)], { env, stdio: ["ignore", "pipe", "pipe"] });
      let errTail = "";
      child.stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString().split(/[\r\n]+/)) {
          if (line.trim() && !line.includes("fetching chunks")) console.log(`map: ${line}`);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errTail = (errTail + chunk.toString()).slice(-4000);
      });
      child.on("error", (err) => {
        console.error(`map: ${script} could not start: ${err.message}`);
        resolveRun(127);
      });
      child.on("close", (code) => {
        if (code !== 0) {
          const lines = errTail.split(/[\r\n]+/).filter((l) => l.trim() && !l.includes("fetching chunks"));
          for (const line of lines.slice(-5)) console.error(`map: ${line}`);
        }
        resolveRun(code ?? 1);
      });
    });
}

/**
 * One check: fetch what is due, assets first (small, and the map is readable with them even
 * while the large tiles file is still coming). Returns what was attempted and how it ended.
 */
export async function ensureMapFiles(
  tilesDir: string,
  run: RunScript,
  now: number = Date.now(),
): Promise<{ assets?: boolean; tiles?: boolean }> {
  const due = mapFilesDue(tilesDir, now);
  const done: { assets?: boolean; tiles?: boolean } = {};
  if (due.assets) {
    console.log(`map: fonts or icons missing in ${tilesDir}, fetching them`);
    done.assets = (await run("map-assets.sh")) === 0;
    if (!done.assets) console.error("map: fetching fonts and icons failed; trying again tomorrow");
  }
  if (due.tiles) {
    console.log(`map: map tiles missing or older than ${REFRESH_DAYS} days in ${tilesDir}, cutting them (a few hundred MB)`);
    done.tiles = (await run("tiles.sh")) === 0;
    if (!done.tiles) console.error("map: cutting the map tiles failed; the previous file stays; trying again tomorrow");
  }
  return done;
}

/** Starts the check now and daily. A run still going when the next check fires is not doubled. */
export function startMapFiles(
  settings: MapFilesSettings,
  tilesDir: string,
  run: RunScript,
): { stop: () => void } {
  if (!settings.enabled) return { stop: () => {} };
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    ensureMapFiles(tilesDir, run)
      .catch((err: unknown) => console.error(`map: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => { busy = false; });
  };
  tick();
  const timer = setInterval(tick, CHECK_EVERY_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
