import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

import { SEED_ARCHIVE } from "./export.ts";

/**
 * First boot: unpack a seed archive, when one is mounted, into the volume, then delete the archive.
 *
 * The point of this is that a fresh deployment is useful immediately. Before, an empty volume
 * meant an empty app, and filling it meant running the whole pipeline against three dozen
 * strangers' web servers from a container that has no business talking to them.
 *
 * The one rule that matters: **it only ever writes into an empty volume.** `visit` holds the
 * family's own history and nothing can rebuild it, so if a database is already there the seed
 * declines and says so. There is no `--force`; overwriting is not a thing this should be able
 * to do by accident, and `rm` in the volume is a deliberate enough act to stand in for one.
 *
 * The archive is deleted from the container afterwards. That is housekeeping in the running
 * container, not a saving in the image — the layer that carries it is still part of the image,
 * and deleting a file cannot shrink a layer that already exists.
 */

const DB = process.env["WASGEHT_DB"] ?? "data/was-geht.db";
/** Where the image puts the archive. Beside the app, not in the volume. */
const SEED_DIR = process.env["WASGEHT_SEED_DIR"] ?? "data/seed";

const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

const exists = async (p: string): Promise<boolean> =>
  await stat(p).then(() => true, () => false);

export type SeedOutcome =
  | { applied: false; because: "database already present" | "no seed archive" }
  | { applied: true; bytes: number; outings: number; images: number };

export type SeedOptions = { db?: string; seedDir?: string };

export async function applySeed(opts: SeedOptions = {}): Promise<SeedOutcome> {
  const db = resolve(opts.db ?? DB);
  const archive = resolve(join(opts.seedDir ?? SEED_DIR, SEED_ARCHIVE));

  if (await exists(db)) {
    console.log(`seed: ${db} is already there, leaving it alone`);
    return { applied: false, because: "database already present" };
  }
  if (!(await exists(archive))) {
    console.log(`seed: no archive at ${archive}, starting empty`);
    return { applied: false, because: "no seed archive" };
  }

  // Unpack beside the destination and rename into place, so a container killed mid-unpack
  // leaves no half-written file for the next boot to mistake for a database.
  const partial = `${db}.unpacking`;
  await rm(partial, { force: true });
  console.log(`seed: unpacking ${archive}`);
  await pipeline(createReadStream(archive), createGunzip(), createWriteStream(partial, { mode: 0o600 }));
  await rename(partial, db);

  // Read it back before claiming success. A seed that unpacks into something SQLite cannot open
  // would otherwise be discovered by the family, on the sofa, as an empty app.
  let outings = 0;
  let images = 0;
  {
    const handle = new DatabaseSync(db, { readOnly: true });
    outings = (handle.prepare("SELECT COUNT(*) AS n FROM outing").get() as { n: number }).n;
    images = (handle.prepare("SELECT COUNT(*) AS n FROM image").get() as { n: number }).n;
    handle.close();
  }

  await rm(archive, { force: true });

  const bytes = (await stat(db)).size;
  console.log(
    `seed: ${db} restored (${mb(bytes)}, ${outings} Orte, ${images} Bilder); archive removed`,
  );
  return { applied: true, bytes, outings, images };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await applySeed();
}

export const seedArchivePath = (): string => resolve(join(SEED_DIR, SEED_ARCHIVE));
export const dbDir = (): string => dirname(resolve(DB));
