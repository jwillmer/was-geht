import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";

import type { Db } from "../db/index.ts";
import { openDb } from "../db/index.ts";
import { pushCorpus } from "../sync/push.ts";
import type { SyncGate } from "../sync/token.ts";
import { MAX_BODY_BYTES, SYNC_PROTOCOL, SYNC_PROTOCOL_HEADER } from "../sync/wire.ts";
import { routeSync, SYNC_PREFIX } from "./sync.ts";

/**
 * The endpoint end to end: what it refuses, and what one real push does to a deployment that has
 * already been lived in.
 *
 * The scenario is the one the whole feature exists for — a container that holds a visit, a
 * rating and a discard, and a laptop that has since found more places and taken more pictures.
 * The corpus must arrive; the family's afternoon must not move.
 */

const TOKEN = "3f9a2b7c14d6e58097a1b3c5d7e9f0a2b4c6d8e0"; // 40 chars
const GATE: SyncGate = { on: true, token: TOKEN };
const NOW = "2026-09-02T10:00:00Z";

let dir = "";
let target: Db;
let source: Db;
let server: Server;
let base = "";

const webp = (payload: string): Buffer =>
  Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from(payload)]);

const outing = (db: Db, id: number, name: string, summary: string | null): void => {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, summary = excluded.summary`,
  ).run(id, `slug-${id}`, name, name.toLowerCase(), summary, NOW, NOW);
};

const listen = (gate: SyncGate): Promise<{ server: Server; base: string }> =>
  new Promise((resolve) => {
    const s = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      routeSync(path, req, res, target, gate).catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: (err as Error).message }));
        } else res.end();
      });
    });
    s.listen(0, "127.0.0.1", () => {
      resolve({ server: s, base: `http://127.0.0.1:${(s.address() as AddressInfo).port}` });
    });
  });

const call = (
  path: string,
  init: { token?: string; method?: string; body?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<Response> =>
  fetch(new URL(path, base), {
    method: init.method ?? "POST",
    headers: {
      ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
      "content-type": "application/json",
      [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "wasgeht-sync-http-"));

  // The deployment: it has been used. One outing, one visit on it, one rating.
  target = openDb(join(dir, "target.db"));
  outing(target, 1, "Gönninger Wasserfall", "Ein alter Satz.");
  target.prepare(
    `INSERT INTO visit (id, user_id, household_id, outing_id, visited_on, rating, note, created_at)
     VALUES (1, 1, 1, 1, '2026-05-04', 5, 'Ben hat den ganzen Weg selbst gemacht', ?)`,
  ).run(NOW);

  // The laptop: the same outing with a fresher summary, plus one it has since found, plus a
  // picture it has since rendered.
  source = openDb(join(dir, "source.db"));
  outing(source, 1, "Gönninger Wasserfall", "Ein neuer, besserer Satz.");
  outing(source, 2, "Beuren", null);
  source.prepare(
    `INSERT INTO image (id, outing_id, tier, url, local_path, rights, created_at)
     VALUES (1, 2, 'wikimedia', 'https://example.invalid/a.jpg', 'aa11bb22cc33dd44ee55', 'free', ?)`,
  ).run(NOW);

  await mkdir(join(dir, "source-media", "aa"), { recursive: true });
  await writeFile(join(dir, "source-media", "aa", "aa11bb22cc33dd44ee55-480.webp"), webp("small"));
  await writeFile(join(dir, "source-media", "aa", "aa11bb22cc33dd44ee55-1080.webp"), webp("large"));

  // The server derives its media root from the environment, exactly as the container does.
  process.env["WASGEHT_MEDIA"] = join(dir, "target-media");

  ({ server, base } = await listen(GATE));
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  source?.close();
  target?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the sync endpoint — who gets in", () => {
  it("does not exist at all when no token is configured", async () => {
    const { server: off, base: offBase } = await listen({ on: false, why: "unset" });
    try {
      const res = await fetch(new URL(`${SYNC_PREFIX}hello`, offBase), {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      // 404 rather than 401: a 401 tells a stranger there is a corpus endpoint here and invites
      // them to keep guessing. The same reasoning as `WASGEHT_AUTH=off`.
      assert.equal(res.status, 404);
    } finally {
      await new Promise<void>((r) => off.close(() => r()));
    }
  });

  it("refuses a request with no token", async () => {
    assert.equal((await call(`${SYNC_PREFIX}hello`)).status, 401);
  });

  it("refuses a token of the wrong length", async () => {
    assert.equal((await call(`${SYNC_PREFIX}hello`, { token: TOKEN.slice(0, 20) })).status, 401);
    assert.equal((await call(`${SYNC_PREFIX}hello`, { token: `${TOKEN}xyz` })).status, 401);
  });

  it("refuses a token of the right length and the wrong value", async () => {
    const wrong = `${TOKEN.slice(0, -1)}f`;
    assert.equal(wrong.length, TOKEN.length);
    assert.notEqual(wrong, TOKEN);
    assert.equal((await call(`${SYNC_PREFIX}hello`, { token: wrong })).status, 401);
  });

  it("lets the real token through, and says what it can carry", async () => {
    const res = await call(`${SYNC_PREFIX}hello`, { token: TOKEN });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body["protocol"], SYNC_PROTOCOL);
    assert.equal(typeof body["schema"], "number");
    assert.ok(!(body["tables"] as string[]).includes("visit"));
  });

  it("answers only POST", async () => {
    assert.equal((await call(`${SYNC_PREFIX}hello`, { token: TOKEN, method: "GET" })).status, 405);
  });
});

describe("the sync endpoint — what it refuses to be told", () => {
  it("refuses a table that is not on the allowlist, the family's most of all", async () => {
    for (const table of ["visit", "session", "person", "sqlite_master", "outing; DROP TABLE visit"]) {
      const res = await call(`${SYNC_PREFIX}rows`, {
        token: TOKEN,
        body: JSON.stringify({ table, rows: [[1]] }),
      });
      assert.equal(res.status, 400, table);
    }
    // And the visit is still there afterwards, which is the assertion that actually matters.
    assert.equal(
      (target.prepare("SELECT COUNT(*) AS n FROM visit").get() as { n: number }).n,
      1,
    );
  });

  it("refuses a body that decompresses past the cap", async () => {
    // A gzipped body is otherwise 40 KB of a stranger's bandwidth against gigabytes of this
    // container's memory.
    const bomb = gzipSync(Buffer.alloc(MAX_BODY_BYTES + 1_000, 0x20));
    const res = await call(`${SYNC_PREFIX}plan`, {
      token: TOKEN,
      body: bomb,
      headers: { "content-encoding": "gzip" },
    });
    assert.equal(res.status, 413);
  });

  it("refuses a census that is not the shape the table's key has", async () => {
    const res = await call(`${SYNC_PREFIX}plan`, {
      token: TOKEN,
      body: JSON.stringify({ table: "outing_poi", census: [[1, "digest"]] }),
    });
    assert.equal(res.status, 400);
  });
});

describe("one whole push", () => {
  it("brings the corpus and the pictures across and leaves the visit alone", async () => {
    const before = target.prepare("SELECT * FROM visit WHERE id = 1").get();

    const report = await pushCorpus({
      to: base,
      token: TOKEN,
      db: source,
      mediaDir: join(dir, "source-media"),
      onProgress: () => {},
    });

    // The new outing arrived, and the changed summary with it.
    const two = target.prepare("SELECT name FROM outing WHERE id = 2").get() as { name: string };
    assert.equal(two.name, "Beuren");
    assert.equal(
      (target.prepare("SELECT summary FROM outing WHERE id = 1").get() as { summary: string }).summary,
      "Ein neuer, besserer Satz.",
    );
    assert.equal(
      (target.prepare("SELECT local_path FROM image WHERE id = 1").get() as { local_path: string })
        .local_path,
      "aa11bb22cc33dd44ee55",
    );

    // Both renditions landed, byte for byte.
    assert.equal(report.media.uploaded, 2);
    assert.deepEqual(
      await readFile(join(dir, "target-media", "aa", "aa11bb22cc33dd44ee55-480.webp")),
      webp("small"),
    );

    // And the afternoon at the Wasserfall is exactly where it was.
    assert.deepEqual(target.prepare("SELECT * FROM visit WHERE id = 1").get(), before);
  });

  it("sends nothing at all the second time", async () => {
    /**
     * The census is the whole point: after a run that changed nothing, the digests agree and the
     * push is a handful of small requests. This is also what makes an interrupted push safe to
     * repeat rather than something to clean up after.
     */
    const report = await pushCorpus({
      to: base,
      token: TOKEN,
      db: source,
      mediaDir: join(dir, "source-media"),
      onProgress: () => {},
    });
    assert.equal(report.tables.reduce((a, t) => a + t.sent, 0), 0);
    assert.equal(report.tables.reduce((a, t) => a + t.removed, 0), 0);
    assert.equal(report.media.uploaded, 0);
    assert.equal(report.media.removed, 0);
  });

  it("carries a deletion through to the file on disk", async () => {
    /**
     * The rights purge is the reason removal exists at all: `DELETE FROM image WHERE rights =
     * 'unverified'` on the laptop has to end with the container no longer serving the picture.
     */
    source.prepare("DELETE FROM image WHERE id = 1").run();
    await rm(join(dir, "source-media", "aa", "aa11bb22cc33dd44ee55-1080.webp"));

    const report = await pushCorpus({
      to: base,
      token: TOKEN,
      db: source,
      mediaDir: join(dir, "source-media"),
      onProgress: () => {},
    });

    assert.equal(
      (target.prepare("SELECT COUNT(*) AS n FROM image").get() as { n: number }).n,
      0,
    );
    assert.equal(report.media.removed, 1);
    await assert.rejects(
      readFile(join(dir, "target-media", "aa", "aa11bb22cc33dd44ee55-1080.webp")),
    );
    // The one that is still on the laptop is still on the deployment.
    await readFile(join(dir, "target-media", "aa", "aa11bb22cc33dd44ee55-480.webp"));
  });

  it("refuses a laptop on protocol 2, which would still push events, before anything is read", async () => {
    // A protocol-2 laptop states no protocol at all; one that states 2 is refused the same way.
    for (const headers of [{ [SYNC_PROTOCOL_HEADER]: "" }, { [SYNC_PROTOCOL_HEADER]: "2" }]) {
      const res = await call(`${SYNC_PREFIX}hello`, { token: TOKEN, headers });
      assert.equal(res.status, 409);
      const body = await res.json() as { error: string };
      assert.match(body.error, /protocol 3/);
      assert.match(body.error, /update this laptop/i);
    }

    // Ordering: a protocol-2 request carrying a real, valid row is refused before it is read.
    // The header is truly absent here, as it is from protocol-2 code, not merely empty.
    const tagRow = JSON.stringify({ table: "tag", rows: [[777, "probe", "Probe", "payoff"]] });
    const old = await fetch(new URL(`${SYNC_PREFIX}rows`, base), {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: tagRow,
    });
    assert.equal(old.status, 409);
    const tagCount = (): number =>
      (target.prepare("SELECT count(*) AS n FROM tag WHERE id = 777").get() as { n: number }).n;
    assert.equal(tagCount(), 0, "nothing was written");

    // The same row from a protocol-3 client is valid and lands, so the refusal above was the
    // protocol and not the row.
    const current = await call(`${SYNC_PREFIX}rows`, { token: TOKEN, body: tagRow });
    assert.equal(current.status, 200);
    assert.equal(tagCount(), 1);
    target.prepare("DELETE FROM tag WHERE id = 777").run();
  });

  it("no longer carries events, and leaves the deployment's event pictures alone", async () => {
    /**
     * Since protocol 3 the deployment harvests its own Termine. The laptop's event with the same
     * id as one of the deployment's must not overwrite it, its own picture must not travel, and
     * the deployment's event picture must survive a push that does not list it. A place's picture
     * still arrives and is still removed with the laptop's copy.
     */
    const event = (db: Db, id: number, title: string, externalId: string): void => {
      db.prepare(
        `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                            first_seen_at, last_seen_at)
         VALUES (?, 'municipal', ?, 'Eningen unter Achalm', ?, ?, '2026-12-01T10:00:00', ?, ?)`,
      ).run(id, externalId, title, title.toLowerCase(), NOW, NOW);
    };
    const eventImage = (db: Db, id: number, eventId: number, url: string): void => {
      db.prepare(
        `INSERT INTO image (id, event_id, tier, url, source_url, rights, created_at)
         VALUES (?, ?, 'web', ?, ?, 'unverified', ?)`,
      ).run(id, eventId, url, url, NOW);
    };
    event(target, 7, "Adventsmarkt", "server-7");
    eventImage(target, 70, 7, "https://example.invalid/advent.jpg");
    event(source, 7, "Flohmarkt", "laptop-7");
    event(source, 8, "Laternenlauf", "laptop-8");
    eventImage(source, 80, 8, "https://example.invalid/laterne.jpg");
    source.prepare(
      `INSERT INTO image (id, outing_id, tier, url, rights, created_at)
       VALUES (90, 2, 'wikimedia', 'https://example.invalid/beuren.jpg', 'free', ?)`,
    ).run(NOW);

    const push = () =>
      pushCorpus({ to: base, token: TOKEN, db: source, media: false, onProgress: () => {} });
    const report = await push();

    assert.ok(!report.tables.some((t) => t.table === "event"), "event is not pushed");
    assert.deepEqual(
      target.prepare("SELECT id, title FROM event ORDER BY id").all().map((r) => ({ ...r })),
      [{ id: 7, title: "Adventsmarkt" }],
    );
    assert.deepEqual(
      target.prepare("SELECT url FROM image ORDER BY url").all().map((r) => ({ ...r })),
      [{ url: "https://example.invalid/advent.jpg" }, { url: "https://example.invalid/beuren.jpg" }],
    );

    // The place picture leaves with the laptop's copy; the event picture stays.
    source.prepare("DELETE FROM image WHERE id = 90").run();
    await push();
    assert.deepEqual(
      target.prepare("SELECT url FROM image ORDER BY url").all().map((r) => ({ ...r })),
      [{ url: "https://example.invalid/advent.jpg" }],
    );
  });

  it("numbers the deployment's event pictures from a high range, so a new place picture still arrives", async () => {
    // What the deployment's own next picture id would be under plain max(id) + 1 numbering, and
    // the id the laptop gives its next place picture: the same number, from the same start.
    const next = (
      target.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS n FROM image WHERE id < 1000000000").get() as { n: number }
    ).n;
    target.prepare(
      `INSERT INTO image (event_id, tier, url, source_url, rights, created_at)
       VALUES (7, 'web', 'https://example.invalid/advent2.jpg', 'https://example.invalid/advent2.jpg', 'unverified', ?)`,
    ).run(NOW);
    const eventPic = target
      .prepare("SELECT id FROM image WHERE url = 'https://example.invalid/advent2.jpg'")
      .get() as { id: number };
    assert.ok(eventPic.id >= 1_000_000_000, `event picture id ${eventPic.id}`);

    // And a place picture the deployment numbers itself stays out of that range.
    target.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, created_at)
       VALUES (1, 'wikimedia', 'https://example.invalid/local.jpg', 'free', ?)`,
    ).run(NOW);
    const local = target
      .prepare("SELECT id FROM image WHERE url = 'https://example.invalid/local.jpg'")
      .get() as { id: number };
    assert.ok(local.id < 1_000_000_000, `place picture id ${local.id}`);
    target.prepare("DELETE FROM image WHERE id = ?").run(local.id);

    source.prepare(
      `INSERT INTO image (id, outing_id, tier, url, rights, created_at)
       VALUES (?, 2, 'wikimedia', 'https://example.invalid/beuren2.jpg', 'free', ?)`,
    ).run(next, NOW);
    await pushCorpus({ to: base, token: TOKEN, db: source, media: false, onProgress: () => {} });
    assert.equal(
      (target.prepare("SELECT url FROM image WHERE id = ?").get(next) as { url: string }).url,
      "https://example.invalid/beuren2.jpg",
    );
  });

  it("moves an old event picture out of the way of a place picture pushed under its id", async () => {
    // An event picture the deployment held from before the high range: a low id, event_id set.
    // Written as a place picture and then re-pointed, because an INSERT would be renumbered.
    target.prepare(
      `INSERT INTO image (id, host_key, tier, url, source_url, rights, created_at)
       VALUES (500, 'gemeinde:x', 'web', 'https://example.invalid/old-advent.jpg', 'https://example.invalid/old-advent.jpg', 'unverified', ?)`,
    ).run(NOW);
    target.prepare("UPDATE image SET host_key = NULL, event_id = 7 WHERE id = 500").run();
    source.prepare(
      `INSERT INTO image (id, outing_id, tier, url, rights, created_at)
       VALUES (500, 2, 'wikimedia', 'https://example.invalid/beuren3.jpg', 'free', ?)`,
    ).run(NOW);

    await pushCorpus({ to: base, token: TOKEN, db: source, media: false, onProgress: () => {} });

    assert.deepEqual(
      { ...(target.prepare("SELECT outing_id, event_id, url FROM image WHERE id = 500").get() as object) },
      { outing_id: 2, event_id: null, url: "https://example.invalid/beuren3.jpg" },
    );
    const moved = target
      .prepare("SELECT id, event_id FROM image WHERE url = 'https://example.invalid/old-advent.jpg'")
      .get() as { id: number; event_id: number };
    assert.equal(moved.event_id, 7);
    assert.ok(moved.id >= 1_000_000_000, `moved to ${moved.id}`);
  });

  it("never deletes the file of a picture the deployment took for an event", async () => {
    target.prepare(
      `INSERT INTO image (event_id, tier, url, source_url, local_path, rights, created_at)
       VALUES (7, 'web', 'https://example.invalid/advent3.jpg', 'https://example.invalid/advent3.jpg',
               'ee11ee22ee33ee44ee55', 'unverified', ?)`,
    ).run(NOW);
    await mkdir(join(dir, "target-media", "ee"), { recursive: true });
    const file = join(dir, "target-media", "ee", "ee11ee22ee33ee44ee55-480.webp");
    await writeFile(file, webp("event"));

    await pushCorpus({
      to: base,
      token: TOKEN,
      db: source,
      mediaDir: join(dir, "source-media"),
      onProgress: () => {},
    });

    assert.deepEqual(await readFile(file), webp("event"));
  });

  it("neither deletes, overwrites nor un-files a community picture the owner approved", async () => {
    /**
     * An approved upload (`core/submissions.ts`, migration 0032) exists only on the deployment,
     * under a negative id. The laptop has no copy, so a push must not read its absence as a
     * removal, must not update it from a laptop row that happens to share the id, and must not
     * delete its renditions.
     */
    target.prepare(
      `INSERT INTO image (id, outing_id, tier, url, local_path, licence, attribution, author,
                          source_url, rights, created_at)
       VALUES (-1, 1, 'community', '/media/cc11cc22cc33cc44cc55-1080.webp', 'cc11cc22cc33cc44cc55',
               'CC BY-SA 4.0', '© Anna', 'Anna', 'was-geht:submission/1', 'free', ?)`,
    ).run(NOW);
    await mkdir(join(dir, "target-media", "cc"), { recursive: true });
    const file = join(dir, "target-media", "cc", "cc11cc22cc33cc44cc55-480.webp");
    await writeFile(file, webp("community"));
    // A laptop row under the same id. The laptop never mints one, which is the point of the
    // range; this pins the guard behind it.
    source.prepare(
      `INSERT INTO image (id, outing_id, tier, url, rights, created_at)
       VALUES (-1, 2, 'wikimedia', 'https://example.invalid/clash.jpg', 'free', ?)`,
    ).run(NOW);

    const row = () => ({ ...(target.prepare("SELECT * FROM image WHERE id = -1").get() as object) });
    const was = row();
    try {
      await pushCorpus({
        to: base,
        token: TOKEN,
        db: source,
        mediaDir: join(dir, "source-media"),
        onProgress: () => {},
      });

      assert.deepEqual(row(), was);
      assert.deepEqual(await readFile(file), webp("community"));
    } finally {
      source.prepare("DELETE FROM image WHERE id = -1").run();
    }
  });

  it("no longer carries municipality_geo, which the deployment's own harvest recomputes", async () => {
    const geo = (db: Db, town: string): void => {
      db.prepare(
        `INSERT INTO municipality_geo (municipality, lat, lon, drive_minutes, outing_count, computed_at)
         VALUES (?, 48.5, 9.2, 20, 3, ?)`,
      ).run(town, NOW);
    };
    geo(target, "Eningen unter Achalm");
    geo(source, "Pfullingen");

    const report = await pushCorpus({ to: base, token: TOKEN, db: source, media: false, onProgress: () => {} });

    assert.ok(!report.tables.some((t) => t.table === "municipality_geo"), "not pushed");
    assert.deepEqual(
      target.prepare("SELECT municipality FROM municipality_geo ORDER BY municipality").all().map((r) => ({ ...r })),
      [{ municipality: "Eningen unter Achalm" }],
    );
    const refused = await call(`${SYNC_PREFIX}rows`, {
      token: TOKEN,
      body: JSON.stringify({ table: "municipality_geo", rows: [] }),
    });
    assert.equal(refused.status, 400);
  });

  it("refuses to push into a deployment on a different schema", async () => {
    const stale = openDb(join(dir, "stale.db"));
    stale.exec("PRAGMA user_version = 2");
    try {
      await assert.rejects(
        pushCorpus({ to: base, token: TOKEN, db: stale, media: false, onProgress: () => {} }),
        /schema mismatch/,
      );
    } finally {
      stale.close();
    }
  });
});
