import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { Db } from "../db/index.ts";
import { MEDIA_NAME, mediaRelPath, SyncRefused } from "./wire.ts";
import { PRUNE_FLOOR, PRUNE_FRACTION } from "./apply.ts";

/**
 * The half-gigabyte of renditions, moved across without moving it twice.
 *
 * `photos:store` renders each source picture once into `data/media/<shard>/<stem>-<width>.webp`,
 * where the stem is a hash of the source URL. That naming is reused here exactly as it stands —
 * a second addressing scheme would mean two things that have to agree about which file is which,
 * and the one that already exists is the one `image.local_path` and `/media/` both speak.
 *
 * WHAT THE NAME DOES AND DOES NOT PROMISE. A given name always means the same SOURCE at the same
 * width, so a name the container already has is a file it does not need again. It is not a hash
 * of the BYTES, so a re-encode at a different quality produces the same name with different
 * contents — invisible to a name-only comparison. The manifest therefore carries the byte length
 * beside the name, and a length that disagrees counts as missing. That covers the only way the
 * bytes behind a name can legitimately change (a `photos:store --force` after a WIDTHS or quality
 * change) at the cost of one integer per file.
 *
 * RESUMABLE BY CONSTRUCTION. Nothing is remembered between requests: the client asks which of the
 * 5 500 names are missing, uploads those one at a time, and asks again next time. A push killed
 * after 3 000 files re-asks and is told about the remaining 2 500. Each file is written to a
 * `.part` beside its destination and renamed into place, so a killed upload leaves a fragment
 * that the next run overwrites rather than a truncated file that would look complete.
 */

/** `<name>` -> absolute path under the media root, or null when the name is not one of ours. */
export function mediaPath(root: string, name: string): string | null {
  const rel = mediaRelPath(name);
  return rel === null ? null : join(root, rel);
}

export type ManifestEntry = { name: string; bytes: number };

/** One manifest entry, parsed out of a request. */
export function parseManifest(raw: unknown): ManifestEntry[] {
  if (!Array.isArray(raw)) throw new SyncRefused(400, "files must be an array");
  return raw.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new SyncRefused(400, "a manifest entry must be [name, bytes]");
    }
    const [name, bytes] = entry as [unknown, unknown];
    if (typeof name !== "string" || !MEDIA_NAME.test(name)) {
      throw new SyncRefused(400, "a manifest entry did not name a rendition");
    }
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
      throw new SyncRefused(400, `manifest entry ${name} did not carry a byte count`);
    }
    return { name, bytes };
  });
}

/** The bare name list the removal step takes. */
export function parseNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SyncRefused(400, "names must be an array");
  return raw.map((n) => {
    if (typeof n !== "string" || !MEDIA_NAME.test(n)) {
      throw new SyncRefused(400, "a name did not name a rendition");
    }
    return n;
  });
}

/**
 * Which of these the container does not have, byte for byte.
 *
 * Deliberately a `stat` per file rather than one directory walk: the walk is the same number of
 * syscalls once the size is needed, and this way a manifest of twelve files costs twelve stats
 * instead of enumerating five and a half thousand.
 */
export async function missingMedia(root: string, files: ManifestEntry[]): Promise<string[]> {
  const missing: string[] = [];
  for (const f of files) {
    const path = mediaPath(root, f.name);
    if (path === null) continue; // parseManifest already refused these; belt and braces.
    const size = await stat(path).then((s) => s.size, () => -1);
    if (size !== f.bytes) missing.push(f.name);
  }
  return missing;
}

/**
 * Write one rendition into the store.
 *
 * The promised length is checked against what actually arrived before anything is renamed into
 * place. A short body is a truncated upload, and a truncated WebP is a picture that renders as a
 * grey box on a phone rather than as an error anybody would notice.
 */
export async function storeMedia(
  root: string,
  name: string,
  body: Buffer,
  expected?: number,
): Promise<number> {
  const path = mediaPath(root, name);
  if (path === null) throw new SyncRefused(400, "that is not a rendition name");
  if (expected !== undefined && expected !== body.length) {
    throw new SyncRefused(400, `${name} arrived as ${body.length} bytes, not ${expected}`);
  }
  // The first twelve bytes say what a file is; the content-type header only says what the sender
  // claims. `photos-store.ts` makes the same argument at greater length, and it applies with more
  // force here, where the sender is on the far side of a network.
  if (body.length < 12 || body.subarray(0, 4).toString("latin1") !== "RIFF"
    || body.subarray(8, 12).toString("latin1") !== "WEBP") {
    throw new SyncRefused(400, `${name} is not a WebP file`);
  }

  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.part`;
  await writeFile(partial, body);
  await rename(partial, path);
  return body.length;
}

/** Every rendition currently in the store, as the manifest shape. */
export async function listMedia(root: string): Promise<ManifestEntry[]> {
  const out: ManifestEntry[] = [];
  let shards: string[];
  try {
    shards = await readdir(root);
  } catch {
    return out; // No store yet. An empty manifest is the correct answer, not an error.
  }
  for (const shard of shards) {
    let files: string[];
    try {
      files = await readdir(join(root, shard));
    } catch {
      continue; // A stray file where a shard directory was expected.
    }
    for (const file of files) {
      if (!MEDIA_NAME.test(file)) continue;
      const size = await stat(join(root, shard, file)).then((s) => s.size, () => -1);
      if (size >= 0) out.push({ name: file, bytes: size });
    }
  }
  return out;
}

/**
 * The stems of the pictures the DEPLOYMENT authored, which a push must never delete: its
 * events' pictures (protocol 3) and the uploads the owner approved (`community`, 0032). Read
 * from the deployment's own database and handed to `pruneMedia` as `protectedStems`.
 */
export function deploymentStems(db: Db): Set<string> {
  return new Set(
    (
      db
        .prepare(
          `SELECT local_path FROM image
            WHERE (event_id IS NOT NULL OR tier = 'community') AND local_path IS NOT NULL`,
        )
        .all() as Array<{ local_path: string }>
    ).map((r) => r.local_path),
  );
}

/**
 * Delete renditions the laptop no longer holds.
 *
 * This is the file half of the rights purge. `DELETE FROM image WHERE rights = 'unverified'` on
 * the laptop plus `photos:store --prune` removes the rows and the files there; the table push
 * carries the missing rows through, and this carries the missing files. Without it the container
 * would go on serving pictures the household had decided it has no licence for — the exact
 * sentence `photos-store.ts` says must never become true about the machine.
 *
 * It is a set difference against the laptop's manifest, not a walk of `image.local_path`: the
 * laptop is the authority on which files should exist, and reproducing `pruneOrphans` here would
 * be the second copy of a rule that then drifts from the first.
 *
 * The laptop is the authority on PLACE and host pictures only. Since sync protocol 3 the
 * deployment owns its events' pictures, so `protectedStems` — the `local_path` of every picture
 * with an `event_id`, read from the deployment's own database — is never deleted, whatever the
 * laptop's disk holds.
 */
export async function pruneMedia(
  root: string,
  keep: string[],
  opts: { force?: boolean; protectedStems?: ReadonlySet<string> } = {},
): Promise<{ removed: number; total: number; fragments: number }> {
  const held = await listMedia(root);
  const wanted = new Set(keep);
  const owned = (name: string): boolean => {
    const stem = MEDIA_NAME.exec(name)?.[1];
    return stem !== undefined && (opts.protectedStems?.has(stem) ?? false);
  };
  const doomed = held.filter((f) => !wanted.has(f.name) && !owned(f.name));

  if (!opts.force && doomed.length > PRUNE_FLOOR && doomed.length > held.length * PRUNE_FRACTION) {
    throw new SyncRefused(
      409,
      `refusing to delete ${doomed.length} of ${held.length} renditions without --force-prune`,
      { wouldRemove: doomed.length, total: held.length },
    );
  }

  for (const f of doomed) {
    const path = mediaPath(root, f.name);
    if (path !== null) await rm(path, { force: true });
  }
  return { removed: doomed.length, total: held.length, fragments: await sweepFragments(root) };
}

/**
 * Delete the `.part` files an interrupted upload left behind.
 *
 * They are invisible to everything else here: `listMedia` and therefore the manifest, the
 * removal above, and `/media/` in the API all match `MEDIA_NAME`, which ends in `.webp`. So a
 * fragment is not merely unused, it is unreachable — nothing would ever name it again, and it
 * would sit on the volume until somebody went looking with `find`.
 *
 * Deleting every one of them unconditionally is safe because this runs at the END of a push, by
 * which time every upload of that push has been renamed into place, and there is only ever one
 * pusher: the laptop, running one command.
 */
async function sweepFragments(root: string): Promise<number> {
  let removed = 0;
  let shards: string[];
  try {
    shards = await readdir(root);
  } catch {
    return 0;
  }
  for (const shard of shards) {
    let files: string[];
    try {
      files = await readdir(join(root, shard));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".webp.part")) continue;
      await rm(join(root, shard, file), { force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * Where the renditions live, derived rather than configured.
 *
 * The same derivation `src/api/server.ts` and `photos-store.ts` both make, and repeated for the
 * same reason server.ts repeats it: `photos-store.ts` imports `sharp`, and the Dockerfile is
 * explicit that the server never loads that native module. The rule is one line and it is stated
 * in three places rather than one shared place that would drag a decoder into the API process.
 */
export const mediaRoot = (): string =>
  process.env["WASGEHT_MEDIA"]
  ?? join(dirname(resolve(process.env["WASGEHT_DB"] ?? "data/was-geht.db")), "media");
