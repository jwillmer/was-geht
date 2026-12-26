import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import type { Db } from "../db/index.ts";
import { DB_PATH } from "../db/index.ts";
import { localDay, TIME_ZONE } from "../core/time.ts";
import { MAX_PUBLIC_LIMIT, publicEvents, publicPlaces, toGeoJson, type Page } from "../core/public.ts";

/**
 * The daily download of the open data: every public place and every public Termin as one
 * gzipped GeoJSON FeatureCollection each, for whoever would rather not page through the API.
 *
 * The rules:
 *
 *   - Read through `core/public.ts` and nothing else, so a dump can never show more than the
 *     API does. Each collection carries the licence, the attribution, when it was made and the
 *     app it came from as foreign members, so a copy passed on still says whose it is.
 *   - Off unless `WASGEHT_DUMPS=on`. Written into `WASGEHT_DUMP_DIR`, default `dumps/` next to
 *     the database. Unlike the backup the directory is created: a dump can be made again from
 *     the database at any time, so one written into the container's own layer loses nothing.
 *   - Written under a temporary name and renamed when complete, so a file named like a dump is
 *     always a whole one. `manifest.json` is written the same way, and last: it only ever names
 *     files that are there.
 *   - Keeps the newest `KEEP` per kind and deletes older ones — only files named exactly like
 *     its own. Anything else in the directory is somebody else's.
 *   - Re-run on the same day it replaces that day's files; the date is the household's.
 */

export type DumpSettings = { enabled: boolean; dir: string; origin: string };

export const KEEP = 7;
export const LICENCE = "ODbL-1.0";
export const ATTRIBUTION = "© OpenStreetMap-Mitwirkende, was-geht";
const MANIFEST = "manifest.json";
const ON = new Set(["on", "1", "true", "yes"]);

/** `places-2026-12-11.geojson.gz`: the only names rotation will ever delete. */
const OWN_NAME = /^(places|events)-(\d{4}-\d{2}-\d{2})\.geojson\.gz$/;
/**
 * The temporary names, one per run (`.places-2026-12-11.geojson.gz.4711-k3j9.partial`), so the
 * start-up catch-up, the nightly slot and a `dumps:write` at the keyboard never write into one
 * another's file. One older than `STALE_MS` means a process died mid-write.
 */
const OWN_PARTIAL = /^\.((places|events)-\d{4}-\d{2}-\d{2}\.geojson\.gz|manifest\.json)\.[0-9a-z-]+\.partial$/;
const STALE_MS = 60 * 60_000;

export type DumpKind = "places" | "events";

export type ManifestFile = {
  name: string;
  kind: DumpKind;
  date: string;
  bytes: number;
  sha256: string;
  features: number;
};

export type Manifest = {
  generated_at: string;
  licence: string;
  files: ManifestFile[];
  latest: { places: string | null; events: string | null };
};

export type DumpResult =
  | { ok: true; dir: string; written: ManifestFile[]; removed: string[] }
  | { ok: false; dir: string; error: string };

/** The settings. `APP_ORIGIN` makes the links absolute; without it they are relative. */
export function dumpSettingsFromEnv(env: Record<string, string | undefined> = process.env): DumpSettings {
  const enabled = ON.has((env["WASGEHT_DUMPS"] ?? "").trim().toLowerCase());
  const dir =
    env["WASGEHT_DUMP_DIR"]?.trim() || join(dirname(resolve(env["WASGEHT_DB"] ?? DB_PATH)), "dumps");
  return { enabled, dir, origin: env["APP_ORIGIN"]?.trim() ?? "" };
}

export const dumpName = (kind: DumpKind, day: string): string => `${kind}-${day}.geojson.gz`;

/**
 * Every page of a public list, `MAX_PUBLIC_LIMIT` at a time. The pages are separate queries, so
 * the set they add up to is checked: a row twice or a count short of the total is an order that
 * shifted between pages, and that dump is not written rather than written wrong.
 */
function all<T extends { id: number }>(kind: DumpKind, read: (offset: number) => Page<T>): T[] {
  const items: T[] = [];
  let total = 0;
  for (let offset = 0; ; offset += MAX_PUBLIC_LIMIT) {
    const page = read(offset);
    total = page.total;
    items.push(...page.items);
    if (page.items.length === 0 || offset + page.items.length >= page.total) break;
  }
  const ids = new Set(items.map((i) => i.id));
  if (ids.size !== items.length || items.length !== total) {
    throw new Error(`${kind}: the pages added up to ${ids.size} distinct of ${items.length} rows, the total is ${total}`);
  }
  return items;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Write `bytes` as `name` in `dir`, through a dot-named partial nothing else lists. */
async function writeAtomic(dir: string, name: string, bytes: Uint8Array | string): Promise<void> {
  const temp = join(dir, `.${name}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.partial`);
  try {
    await writeFile(temp, bytes);
    await rename(temp, join(dir, name));
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/**
 * Write today's two dumps and the manifest. Throws on a failure; whatever it had written by then
 * is either whole under its final name or gone, and the manifest still names the previous set.
 */
export async function writeDumps(
  db: Db,
  dir: string,
  opts: { origin?: string; now?: Date; timeZone?: string } = {},
): Promise<{ written: ManifestFile[]; removed: string[]; manifest: Manifest }> {
  const now = opts.now ?? new Date();
  const day = localDay(now, opts.timeZone ?? TIME_ZONE);
  const ctx = { origin: opts.origin ?? "", now };
  const header = {
    license: LICENCE,
    attribution: ATTRIBUTION,
    generated_at: now.toISOString(),
    source: ctx.origin.replace(/\/+$/, "") || null,
  };

  const collections: Record<DumpKind, { type: "FeatureCollection"; features: unknown[] }> = {
    places: toGeoJson(all("places", (offset) => publicPlaces(db, { memorials: true, limit: MAX_PUBLIC_LIMIT, offset }, ctx))),
    events: toGeoJson(all("events", (offset) => publicEvents(db, { limit: MAX_PUBLIC_LIMIT, offset }, ctx))),
  };

  await mkdir(dir, { recursive: true });
  const written: ManifestFile[] = [];
  for (const kind of ["places", "events"] as const) {
    const { type, features } = collections[kind];
    const bytes = await promisify(gzip)(JSON.stringify({ type, ...header, features }));
    const name = dumpName(kind, day);
    await writeAtomic(dir, name, bytes);
    written.push({ name, kind, date: day, bytes: bytes.length, sha256: sha256(bytes), features: features.length });
  }

  const removed = await rotate(dir);
  const manifest = await buildManifest(dir, written, now);
  await writeAtomic(dir, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  return { written, removed, manifest };
}

/**
 * Delete this app's own dumps beyond the newest `KEEP` per kind (the name sorts by date), and the
 * partial files a process that died mid-write left behind — only stale ones, never a partial
 * another run may still be writing.
 */
async function rotate(dir: string): Promise<string[]> {
  const files = await readdir(dir);
  const old: string[] = [];
  for (const f of files.filter((f) => OWN_PARTIAL.test(f))) {
    const mtime = await stat(join(dir, f)).then((s) => s.mtimeMs, () => null);
    if (mtime !== null && Date.now() - mtime > STALE_MS) old.push(f);
  }
  for (const kind of ["places", "events"] as const) {
    const own = files.filter((f) => OWN_NAME.exec(f)?.[1] === kind).sort().reverse();
    old.push(...own.slice(KEEP));
  }
  for (const f of old) await rm(join(dir, f), { force: true });
  return old;
}

/**
 * Every own dump still in the directory, newest first. Each is hashed again (at most 14 files of
 * a few hundred kB); the feature count is taken from this run or the previous manifest when the
 * hash still matches, and read from the file otherwise (a manifest lost, a file replaced).
 */
async function buildManifest(dir: string, written: ManifestFile[], now: Date): Promise<Manifest> {
  const known = new Map<string, ManifestFile>();
  try {
    const previous = JSON.parse(await readFile(join(dir, MANIFEST), "utf8")) as Partial<Manifest>;
    for (const f of previous.files ?? []) known.set(f.name, f);
  } catch {
    // No manifest yet, or one that does not parse: every older file is read again below.
  }
  for (const f of written) known.set(f.name, f);

  const files: ManifestFile[] = [];
  for (const name of (await readdir(dir)).sort().reverse()) {
    const m = OWN_NAME.exec(name);
    if (!m) continue;
    const bytes = await readFile(join(dir, name));
    const hash = sha256(bytes);
    const entry = known.get(name);
    if (entry && entry.sha256 === hash && entry.bytes === bytes.length) {
      files.push(entry);
      continue;
    }
    let features = 0;
    try {
      const parsed = JSON.parse((await promisify(gunzip)(bytes)).toString("utf8")) as { features?: unknown[] };
      features = parsed.features?.length ?? 0;
    } catch {
      continue; // Named like a dump but not one: not listed, and left alone until it ages out.
    }
    files.push({ name, kind: m[1] as DumpKind, date: m[2]!, bytes: bytes.length, sha256: hash, features });
  }
  const latest = (kind: DumpKind): string | null => files.find((f) => f.kind === kind)?.name ?? null;
  return {
    generated_at: now.toISOString(),
    licence: LICENCE,
    files,
    latest: { places: latest("places"), events: latest("events") },
  };
}

/** `writeDumps` for the scheduler: a failure is returned, never thrown. */
export async function runDumps(db: Db, settings: { dir: string; origin: string }, now: Date = new Date()): Promise<DumpResult> {
  try {
    const { written, removed } = await writeDumps(db, settings.dir, { origin: settings.origin, now });
    return { ok: true, dir: settings.dir, written, removed };
  } catch (err) {
    return { ok: false, dir: settings.dir, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * At start-up: write today's dumps unless the manifest already names both, so a fresh install,
 * a box that was off at night, or one that died between the renames and the manifest has a
 * download before the next slot. Null when there was nothing to do.
 */
export async function ensureTodaysDump(
  db: Db,
  dir: string,
  now: Date = new Date(),
  origin = "",
): Promise<DumpResult | null> {
  const day = localDay(now, TIME_ZONE);
  const latest = await readFile(join(dir, MANIFEST), "utf8")
    .then((raw) => (JSON.parse(raw) as Partial<Manifest>).latest)
    .catch(() => undefined);
  if (latest?.places === dumpName("places", day) && latest.events === dumpName("events", day)) return null;
  return runDumps(db, { dir, origin }, now);
}

/** One line for the container log. */
export function describeDumps(result: DumpResult): string {
  if (!result.ok) return `dumps: FAILED in ${result.dir} — ${result.error}`;
  const parts = result.written.map((f) => `${f.name} (${f.features} features, ${f.bytes} bytes)`);
  return `dumps: wrote ${parts.join(", ")} into ${result.dir}` +
    (result.removed.length > 0 ? `, removed ${result.removed.length} older` : "");
}
