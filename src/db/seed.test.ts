import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

import { exportSeed, SEED_ARCHIVE } from "./export.ts";
import { applySeed } from "./seed.ts";

/**
 * The seed writes into a volume that holds `visit`, the one table nothing can rebuild. The
 * guarantee that matters is not that a restore works — it is that a restore CANNOT happen when
 * a database is already there. That is what these pin.
 */

let dir = "";
const src = (): string => join(dir, "source.db");
const out = (): string => join(dir, "seed");
const dest = (): string => join(dir, "restored.db");

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "wasgeht-seed-"));
  const db = new DatabaseSync(src());
  db.exec(`
    CREATE TABLE outing (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE image (id INTEGER PRIMARY KEY, url TEXT);
    CREATE TABLE visit (id INTEGER PRIMARY KEY, note TEXT);
    CREATE TABLE fetch_cache (url TEXT PRIMARY KEY, body TEXT);
    INSERT INTO outing (name) VALUES ('Gönninger Wasserfall'), ('Beuren');
    INSERT INTO image (url) VALUES ('https://example.invalid/a.jpg');
    INSERT INTO visit (note) VALUES ('Ben hat den ganzen Weg selbst gemacht');
  `);
  // Something big enough that dropping it is visible in the file size.
  const insert = db.prepare("INSERT INTO fetch_cache (url, body) VALUES (?, ?)");
  for (let i = 0; i < 400; i += 1) insert.run(`https://example.invalid/${i}`, "x".repeat(4096));
  db.close();
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("db:export", () => {
  it("drops the fetch cache and keeps everything the app reads", async () => {
    const before_ = (await stat(src())).size;
    const { raw, packed } = await exportSeed({ source: src(), outDir: out() });

    assert.ok(raw < before_, `export ${raw} should be smaller than source ${before_}`);
    assert.ok(packed < raw, "the archive should be smaller than the file it packs");
    await stat(join(out(), SEED_ARCHIVE)); // throws if the archive is not there

    // The intermediate must not survive: it would double the directory.
    await assert.rejects(stat(join(out(), "was-geht.seed.db")));
  });
});

describe("db:seed", () => {
  it("restores the data, and the visit history with it", async () => {
    const outcome = await applySeed({ db: dest(), seedDir: out() });
    assert.equal(outcome.applied, true);
    if (!outcome.applied) return;
    assert.equal(outcome.outings, 2);
    assert.equal(outcome.images, 1);

    const db = new DatabaseSync(dest(), { readOnly: true });
    const visits = db.prepare("SELECT COUNT(*) AS n FROM visit").get() as { n: number };
    const cached = db.prepare("SELECT COUNT(*) AS n FROM fetch_cache").get() as { n: number };
    db.close();

    assert.equal(visits.n, 1, "visit history has to survive the export");
    assert.equal(cached.n, 0, "the fetch cache is the whole point of the export");
  });

  it("deletes the archive once it has been applied", async () => {
    await assert.rejects(stat(join(out(), SEED_ARCHIVE)));
  });

  it("REFUSES to overwrite a database that is already there", async () => {
    // The restore above left one in place. Put an archive back and try again: a deployment's
    // own `visit` rows must not be replaceable by a redeploy.
    await exportSeed({ source: src(), outDir: out() });
    const db = new DatabaseSync(dest());
    db.prepare("INSERT INTO visit (note) VALUES (?)").run("Carla ist im Kinderwagen eingeschlafen");
    db.close();

    const outcome = await applySeed({ db: dest(), seedDir: out() });
    assert.equal(outcome.applied, false);
    if (outcome.applied) return;
    assert.equal(outcome.because, "database already present");

    const check = new DatabaseSync(dest(), { readOnly: true });
    const visits = check.prepare("SELECT COUNT(*) AS n FROM visit").get() as { n: number };
    check.close();
    assert.equal(visits.n, 2, "the deployment's own history is still there");
  });

  it("says so rather than throwing when there is no archive at all", async () => {
    const empty = join(dir, "nothing");
    await writeFile(join(dir, "placeholder"), "");
    const outcome = await applySeed({ db: join(dir, "fresh.db"), seedDir: empty });
    assert.equal(outcome.applied, false);
    if (outcome.applied) return;
    assert.equal(outcome.because, "no seed archive");
  });
});

/**
 * A seed archive is copied between machines, and `VACUUM INTO` copies every table by default, so
 * what is in it is answered by a test rather than by a reading of the code.
 */
describe("db:export leaves no credentials in the seed", () => {
  let authDir = "";
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

  before(async () => {
    authDir = await mkdtemp(join(tmpdir(), "wasgeht-scrub-"));
    const db = new DatabaseSync(join(authDir, "source.db"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const f of (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort()) {
      db.exec(await readFile(join(migrationsDir, f), "utf8"));
    }

    // A laptop that has been signed into, with a second account beside the household.
    db.prepare(
      `UPDATE app_user SET google_sub = '110441122334455667788', email = 'jan@example.com',
                           display_name = 'Jan', picture_url = 'https://lh3.example/a.jpg'
        WHERE id = 1`,
    ).run();
    db.prepare(
      `INSERT INTO app_user (id, google_sub, email, display_name, picture_url, is_owner,
                             created_at, last_login_at)
       VALUES (2, '220441122334455667788', 'test@example.invalid', 'Test', NULL, 0,
               '2026-09-01', '2026-09-01')`,
    ).run();
    // Each with its household (0028); the household's own carries the signed-in name.
    db.prepare("INSERT INTO household (id, name, created_at, created_by) VALUES (2, 'Test', '2026-09-01', 2)").run();
    db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (2, 2, 'owner', '2026-09-01')").run();
    db.prepare("UPDATE household SET name = 'Jan' WHERE id = 1").run();
    db.prepare(
      `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
       VALUES ('deadbeef', 1, '2026-09-01', '2026-12-01', '2026-09-01', 'iPhone')`,
    ).run();
    db.prepare(
      `INSERT INTO auth_flow (state, code_verifier, redirect_to, created_at, expires_at)
       VALUES ('st4te', 'ver1fier', '/', '2026-09-01', '2026-09-02')`,
    ).run();
    db.prepare(
      `INSERT INTO push_subscription (endpoint, p256dh, auth, device_label, created_at,
                                      last_seen_at, user_id)
       VALUES ('https://fcm.googleapis.com/x', 'BPubl1c', 'secret-auth-key', 'Jans iPhone',
               '2026-09-01', '2026-09-01', 1)`,
    ).run();
    db.close();
  });

  after(async () => {
    if (authDir) await rm(authDir, { recursive: true, force: true });
  });

  it("drops sessions, flows and push keys, and hands the household over unclaimed", async () => {
    await exportSeed({ source: join(authDir, "source.db"), outDir: join(authDir, "seed") });

    const unpacked = join(authDir, "unpacked.db");
    await pipeline(
      createReadStream(join(authDir, "seed", SEED_ARCHIVE)),
      createGunzip(),
      createWriteStream(unpacked),
    );

    const db = new DatabaseSync(unpacked, { readOnly: true });
    const count = (t: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

    assert.equal(count("session"), 0, "a seed must not publish session tokens");
    assert.equal(count("auth_flow"), 0, "nor live PKCE verifiers");
    assert.equal(
      count("push_subscription"),
      0,
      "nor the Web Push encryption keys of the family's phones",
    );

    // The household row SURVIVES — everything the family ever wrote references it — but it is
    // handed over unclaimed, in exactly the state the first sign-in adopts.
    assert.equal(count("app_user"), 1, "the second account does not ship");
    const row = db
      .prepare("SELECT google_sub, email, picture_url, is_owner FROM app_user WHERE id = 1")
      .get() as { google_sub: string; email: string; picture_url: string | null; is_owner: number };
    assert.equal(row.google_sub, "local:household", "no real Google subject claim ships");
    assert.equal(row.email, "haushalt@localhost", "and no real address");
    assert.equal(row.picture_url, null);
    assert.equal(row.is_owner, 1, "and it is still the row that owns the history");

    // Its household ships with it, alone and unnamed; the second account's goes with that account.
    assert.deepEqual(
      db.prepare("SELECT h.id, h.name, m.user_id, m.role FROM household h JOIN household_member m ON m.household_id = h.id")
        .all().map((r) => ({ ...r })),
      [{ id: 1, name: "Haushalt", user_id: 1, role: "owner" }],
    );
    assert.equal(count("household"), 1, "no household is left behind without its members");

    db.close();
  });
});

/**
 * Households (0028) after the export: only the sentinel survives, so only its household may,
 * and every shared row left must be that household's. Here the sentinel had joined a second
 * adult's household as a plain member, and still owns rows in a household it left.
 */
describe("db:export collapses households onto the sentinel's", () => {
  let hhDir = "";
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

  before(async () => {
    hhDir = await mkdtemp(join(tmpdir(), "wasgeht-hh-"));
    const db = new DatabaseSync(join(hhDir, "source.db"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const f of (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort()) {
      db.exec(await readFile(join(migrationsDir, f), "utf8"));
    }
    const user = db.prepare(
      `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, '2026-09-01', '2026-09-01')`,
    );
    user.run(2, "2", "jan@example.invalid", "Jan");
    user.run(3, "3", "test@example.invalid", "Test");
    const household = db.prepare("INSERT INTO household (id, name, created_at, created_by) VALUES (?, ?, '2026-09-01', ?)");
    household.run(2, "Jan", 2);
    household.run(3, "Test", 3);
    db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (2, 2, 'owner', '2026-09-01'), (3, 3, 'owner', '2026-09-01')").run();
    // The sentinel joined Jan's household; its own household of one went.
    db.prepare("UPDATE household_member SET household_id = 2, role = 'member' WHERE user_id = 1").run();
    db.prepare("DELETE FROM household WHERE id = 1").run();

    const person = db.prepare(
      `INSERT INTO person (user_id, household_id, name, role, born_year, guest, likes, note,
                           sort_order, created_at, updated_at)
       VALUES (?, ?, ?, 'kid', NULL, 0, '[]', NULL, 0, '2026-09-01', '2026-09-01')`,
    );
    person.run(1, 2, "vom Sentinel");
    person.run(2, 2, "von Jan");
    person.run(1, 3, "im Testhaushalt");
    person.run(3, 3, "vom Test");
    // A visit the sentinel recorded in the household that goes: that household refuses to be
    // deleted while it holds one (0028, RESTRICT), so the export has to take it out first.
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, created_at, updated_at)
       VALUES (1, 'zoo', 'Zoo', 'zoo', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, '{}', '2026-09-01', '2026-09-01')`,
    ).run();
    const visit = db.prepare(
      "INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (1, ?, 1, '2026-09-01', '2026-09-01')",
    );
    visit.run(2);
    visit.run(3);
    db.prepare(
      `INSERT INTO household_invite (household_id, code_hash, created_by, created_at, expires_at)
       VALUES (2, 'h', 1, '2026-09-01', '2026-09-02')`,
    ).run();
    db.prepare(
      `INSERT INTO assist_key (household_id, created_by, name, key_hash, created_at)
       VALUES (2, 1, 'Sprache', 'k', '2026-09-01')`,
    ).run();
    db.close();
  });

  after(async () => {
    if (hhDir) await rm(hhDir, { recursive: true, force: true });
  });

  it("keeps the sentinel's household alone, as its owner, with only its rows", async () => {
    await exportSeed({ source: join(hhDir, "source.db"), outDir: join(hhDir, "seed") });
    const unpacked = join(hhDir, "unpacked.db");
    await pipeline(
      createReadStream(join(hhDir, "seed", SEED_ARCHIVE)),
      createGunzip(),
      createWriteStream(unpacked),
    );
    const db = new DatabaseSync(unpacked, { readOnly: true });
    const count = (t: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

    assert.deepEqual(
      db.prepare(
        `SELECT h.id, h.name, h.created_by, m.user_id, m.role
           FROM household h JOIN household_member m ON m.household_id = h.id`,
      ).all().map((r) => ({ ...r })),
      [{ id: 2, name: "Haushalt", created_by: 1, user_id: 1, role: "owner" }],
    );
    assert.equal(count("household"), 1, "no household without members");
    assert.deepEqual(
      db.prepare("SELECT name, user_id, household_id FROM person ORDER BY name").all().map((r) => ({ ...r })),
      [{ name: "vom Sentinel", user_id: 1, household_id: 2 }],
      "only the sentinel's household's rows, and only what the sentinel recorded",
    );
    assert.equal(count("household_invite"), 0);
    assert.equal(count("assist_key"), 0);
    assert.equal(
      (db.prepare("SELECT count(*) AS n FROM visit WHERE household_id <> 2").get() as { n: number }).n,
      0,
      "no visit of a household that went",
    );
    db.close();
  });
});
