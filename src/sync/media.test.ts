import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { listMedia, mediaPath, missingMedia, parseManifest, pruneMedia, storeMedia } from "./media.ts";
import { SyncRefused } from "./wire.ts";

/**
 * Half a gigabyte across five and a half thousand files has to move without moving twice, so
 * the manifest diff is the whole mechanism. These pin what counts as "already there" — which is
 * NOT merely "a file of that name exists", because the name is a hash of the source URL and not
 * of the bytes.
 */

let dir = "";
const root = (): string => join(dir, "media");

/** A minimal but genuine RIFF/WEBP header, because `storeMedia` sniffs rather than trusting. */
const webp = (payload: string): Buffer =>
  Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("WEBP"),
    Buffer.from(payload),
  ]);

const STEM_A = "aa11bb22cc33dd44ee55";
const STEM_B = "bb11bb22cc33dd44ee55";

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "wasgeht-sync-media-"));
  await mkdir(join(root(), "aa"), { recursive: true });
  await writeFile(join(root(), "aa", `${STEM_A}-480.webp`), webp("first"));
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("media manifest", () => {
  it("shards the path exactly as photos:store does", () => {
    assert.equal(mediaPath("/data/media", `${STEM_A}-480.webp`), join("/data/media", "aa", `${STEM_A}-480.webp`));
  });

  it("refuses anything that is not a rendition name", () => {
    for (const bad of ["../../etc/passwd", "a/b.webp", `${STEM_A}-480.png`, "ZZZZ-480.webp", ""]) {
      assert.equal(mediaPath("/data/media", bad), null, bad);
    }
    assert.throws(() => parseManifest([["../x-480.webp", 1]]), SyncRefused);
    assert.throws(() => parseManifest([[`${STEM_A}-480.webp`]]), SyncRefused);
    assert.throws(() => parseManifest([[`${STEM_A}-480.webp`, "12"]]), SyncRefused);
    assert.throws(() => parseManifest("nope"), SyncRefused);
  });

  it("asks only for what it does not already hold", async () => {
    const held = webp("first").length;
    const missing = await missingMedia(root(), [
      { name: `${STEM_A}-480.webp`, bytes: held },   // same name, same size -> not asked for
      { name: `${STEM_A}-1080.webp`, bytes: 900 },   // absent -> asked for
      { name: `${STEM_B}-480.webp`, bytes: 900 },    // absent -> asked for
    ]);
    assert.deepEqual(missing, [`${STEM_A}-1080.webp`, `${STEM_B}-480.webp`]);
  });

  it("asks again when the name matches and the bytes do not", async () => {
    /**
     * The stem is a hash of the SOURCE URL, not of the file. A `photos:store --force` after a
     * quality change rewrites every file under the name it already had, and a name-only
     * comparison would never notice. The byte count is the cheapest thing that does.
     */
    const missing = await missingMedia(root(), [{ name: `${STEM_A}-480.webp`, bytes: 999_999 }]);
    assert.deepEqual(missing, [`${STEM_A}-480.webp`]);
  });
});

describe("media upload", () => {
  it("writes the file where /media/ will look for it", async () => {
    const body = webp("second");
    const bytes = await storeMedia(root(), `${STEM_B}-1080.webp`, body, body.length);
    assert.equal(bytes, body.length);
    assert.deepEqual(await readFile(join(root(), "bb", `${STEM_B}-1080.webp`)), body);
    // And no fragment left beside it.
    assert.deepEqual(await missingMedia(root(), [{ name: `${STEM_B}-1080.webp`, bytes }]), []);
  });

  it("refuses a truncated upload rather than storing a grey box", async () => {
    await assert.rejects(
      storeMedia(root(), `${STEM_B}-480.webp`, webp("short"), 10_000),
      (err: unknown) => err instanceof SyncRefused && err.status === 400,
    );
  });

  it("refuses a body that is not a WebP, whatever the sender called it", async () => {
    await assert.rejects(
      storeMedia(root(), `${STEM_B}-480.webp`, Buffer.from("<html>not a picture</html>")),
      (err: unknown) => err instanceof SyncRefused && err.status === 400,
    );
  });

  it("refuses a name that could reach outside the store", async () => {
    await assert.rejects(
      storeMedia(root(), "../../escape-480.webp", webp("x")),
      (err: unknown) => err instanceof SyncRefused && err.status === 400,
    );
  });
});

describe("media removal", () => {
  it("deletes what the laptop no longer holds, and refuses to do it wholesale", async () => {
    const scratch = join(dir, "purge");
    await mkdir(join(scratch, "aa"), { recursive: true });
    const names: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const name = `aa${String(i).padStart(18, "0")}-480.webp`;
      names.push(name);
      await writeFile(join(scratch, "aa", name), webp("x"));
    }
    assert.equal((await listMedia(scratch)).length, 100);

    // An empty manifest is a well-formed request and a catastrophic one: it is what a client
    // pointed at the wrong database would send. The server declines to guess.
    await assert.rejects(
      pruneMedia(scratch, []),
      (err: unknown) => err instanceof SyncRefused && err.status === 409,
    );

    // Ordinary churn goes through untouched.
    const kept = names.slice(0, 95);
    assert.deepEqual(await pruneMedia(scratch, kept), { removed: 5, total: 100, fragments: 0 });
    assert.equal((await listMedia(scratch)).length, 95);

    // And the wholesale case goes through when it is asked for on purpose.
    assert.deepEqual(
      await pruneMedia(scratch, [], { force: true }),
      { removed: 95, total: 95, fragments: 0 },
    );
    assert.deepEqual(await listMedia(scratch), []);
  });

  it("sweeps up the fragments an interrupted upload left behind", async () => {
    // A `.part` is invisible to the manifest, to the removal and to /media/ — every one of them
    // matches on `.webp`. Unswept, it is not merely unused but unreachable.
    const scratch = join(dir, "fragments");
    await mkdir(join(scratch, "cc"), { recursive: true });
    const live = "cc11bb22cc33dd44ee55-480.webp";
    await writeFile(join(scratch, "cc", live), webp("x"));
    await writeFile(join(scratch, "cc", `${live}.part`), webp("half"));

    assert.deepEqual(await pruneMedia(scratch, [live]), { removed: 0, total: 1, fragments: 1 });
    assert.deepEqual((await listMedia(scratch)).map((f) => f.name), [live]);
    await assert.rejects(readFile(join(scratch, "cc", `${live}.part`)));
  });

  it("reports an empty store rather than throwing when there is none yet", async () => {
    assert.deepEqual(await listMedia(join(dir, "never-created")), []);
  });
});
