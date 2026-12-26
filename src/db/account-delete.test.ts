import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOUSEHOLD_USER_ID, openDb } from "./index.ts";
import { createHouseholdOfOne, createInvite, householdOf, join as joinHousehold, leave, members } from "../core/household.ts";
import { deleteCommand } from "./account-delete.ts";

/**
 * Deleting an account on request. It runs by hand against the only copy of other families'
 * history, so what matters is: a dry run changes nothing, nothing of the person is left, and
 * nothing of anybody else is lost.
 */

const NOW = "2026-11-26T10:00:00.000Z";
const HH = "(SELECT household_id FROM household_member WHERE user_id = ?)";
const STEM = "0123456789abcdef0123";

function setUp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "wg-account-delete-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(":memory:");
  for (let id = 1; id <= 4; id++) {
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
       VALUES (?, ?, 'Ort', 'ort', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, ?, ?)`,
    ).run(id, `ort-${id}`, NOW, NOW);
  }
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at, family_ok, first_seen_at, last_seen_at)
     VALUES (1, 'jsonld', 'e1', 'Eningen', 'Fest', 'fest', '2026-12-01T17:00:00', 1, ?, ?)`,
  ).run(NOW, NOW);
  const dirs = { submissions: join(dir, "submissions"), media: join(dir, "media") };
  mkdirSync(dirs.submissions);
  const run = async (...argv: Array<string | number>) => {
    let out = "";
    let err = "";
    const code = await deleteCommand(argv.map(String), { db, dirs, now: NOW, out: (s) => (out += s), err: (s) => (err += s) });
    assert.doesNotMatch(out + err, /@|Jan|Eva|Muster/, "no address or name in any output");
    return { code, out, err };
  };
  return { db, dirs, run };
}

function user(db: DatabaseSync, name: string, email = `${name.toLowerCase()}@example.org`): number {
  const id = Number(
    db.prepare("INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)")
      .run(`sub-${name}`, email, `${name} Muster`, NOW, NOW).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, `${name} Muster`, NOW);
  return id;
}

/** One of everything an account can leave behind, in the household it is in now. */
function record(db: DatabaseSync, u: number, outing: number): void {
  const ins = (sql: string, ...args: Array<number | string>): number => Number(db.prepare(sql).run(...args).lastInsertRowid);
  const device = ins("INSERT INTO device (user_id, name, created_at) VALUES (?, 'Tablet', ?)", u, NOW);
  ins(`INSERT INTO visit (user_id, household_id, outing_id, visited_on, note, client_ref, via, created_at)
       VALUES (?, ${HH}, ?, '2026-10-01', 'schön', 'ref', ?, ?)`, u, u, outing, `device:${device}`, NOW);
  ins(`INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (?, ${HH}, ?, '2027-01-01', ?)`, u, u, outing, NOW);
  ins(`INSERT INTO person (user_id, household_id, name, role, created_at, updated_at) VALUES (?, ${HH}, ?, 'kid', ?, ?)`, u, u, `Kind ${u}`, NOW, NOW);
  const list = ins(`INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ${HH}, 'L', ?, 'list', ?)`, u, u, `l-${u}`, NOW);
  ins("INSERT INTO collection_item (collection_id, outing_id, added_at, added_by, via) VALUES (?, ?, ?, ?, ?)", list, outing, NOW, u, `device:${device}`);
  ins(`INSERT OR IGNORE INTO event_bookmark (user_id, household_id, event_id, created_at) VALUES (?, ${HH}, 1, ?)`, u, u, NOW);
  ins(`INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
       VALUES (?, ${HH}, 'outing_id', ?, 'dull_for_kids', 0, 'g', ?, 'human')`, u, u, String(outing), NOW);
  ins(`INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (?, ${HH}, ?, 'stroller_ok', '1', ?)`, u, u, outing, NOW);
  ins(`INSERT INTO interaction (user_id, household_id, device_id, kind, outing_id, at) VALUES (?, ${HH}, ?, 'opened', ?, ?)`, u, u, device, outing, NOW);
  ins("INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, '2099-01-01', ?)", `t${u}-${outing}`, u, NOW, NOW);
  ins(`INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, created_at, last_seen_at) VALUES (?, ?, 'k', 'a', ?, ?)`, u, `https://fcm.googleapis.com/${u}-${outing}`, NOW, NOW);
}

const SHARED = ["visit", "snooze", "person", "collection", "event_bookmark", "exclusion", "user_outing_facts"];
const n = (db: DatabaseSync, sql: string, ...args: number[]): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...args) as { n: number }).n;

/** Every row of every table, so "changes nothing" means nothing. */
const snapshot = (db: DatabaseSync): string =>
  JSON.stringify(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence' ORDER BY name").all() as Array<{ name: string }>)
      .map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all().map((r) => JSON.stringify(r)).sort()]),
  );

/** Every column that names an account, searched for one that is gone. */
function traces(db: DatabaseSync, u: number): string[] {
  const found: string[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
    for (const c of db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>) {
      if (!["user_id", "created_by", "added_by", "used_by", "reviewed_by"].includes(c.name)) continue;
      if (n(db, `"${name}" WHERE "${c.name}" = ?`, u) > 0) found.push(`${name}.${c.name}`);
    }
  }
  if (n(db, "app_user WHERE id = ?", u) > 0) found.push("app_user");
  return found;
}

test("in a shared household the family's entries stay, and the person is gone everywhere", async (t) => {
  const { db, run } = setUp(t);
  const jan = user(db, "Jan");
  const eva = user(db, "Eva");
  // Jan made the household and it carries his name.
  joinHousehold(db, eva, createInvite(db, jan, NOW).code, NOW);
  createInvite(db, jan, NOW);
  const household = householdOf(db, jan);
  record(db, jan, 1);
  record(db, eva, 2);
  // Spoken to the assistant, which finds it again by this mark, whoever recorded it.
  db.prepare(
    `INSERT INTO visit (user_id, household_id, outing_id, visited_on, client_ref, created_at)
     VALUES (?, ?, 3, '2026-10-02', 'assist:3:2026-10-02', ?)`,
  ).run(jan, household, NOW);
  const before = SHARED.map((table) => n(db, `${table} WHERE household_id = ?`, household));
  const untouched = snapshot(db);

  const dry = await run(" JAN@example.org ");
  assert.equal(dry.code, 0);
  assert.equal(snapshot(db), untouched, "a dry run changes nothing");

  const real = await run("jan@example.org", "--apply");
  assert.equal(real.code, 0, real.err);
  const counts = (out: string) => out.split("\n").filter((l) => /^(goes|stays|household)/.test(l));
  assert.deepEqual(counts(real.out), counts(dry.out), "and says what the real one then does");
  assert.match(real.out, /1 other member\(s\) stay/);

  assert.deepEqual(SHARED.map((table) => n(db, `${table} WHERE household_id = ?`, household)), before);
  assert.deepEqual(traces(db, jan), []);
  assert.deepEqual(members(db, household).map((m) => [m.userId, m.role]), [[eva, "owner"]]);
  assert.equal((db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(household) as { name: string }).name, "Eva");
  assert.equal(n(db, "household_invite WHERE used_at IS NULL"), 0, "his open invitation is withdrawn");
  assert.equal(n(db, "interaction WHERE user_id = ?", eva), 1, "her own log is hers");
  assert.equal(n(db, "session"), 1);
  assert.equal(n(db, "visit WHERE client_ref = 'assist:3:2026-10-02'"), 1);
  // Eva's device keeps its mark; a later device may get the number of Jan's.
  assert.equal(n(db, "visit WHERE via LIKE 'device:%'"), 1);
  assert.equal(n(db, "collection_item WHERE via LIKE 'device:%'"), 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("what somebody recorded in a household they have left stays there too", async (t) => {
  const { db, run } = setUp(t);
  const jan = user(db, "Jan");
  const eva = user(db, "Eva");
  joinHousehold(db, eva, createInvite(db, jan, NOW).code, NOW);
  const shared = householdOf(db, jan);
  record(db, eva, 2);
  leave(db, eva, NOW);
  record(db, eva, 3);

  assert.equal((await run("eva@example.org", "--apply")).code, 0);
  assert.equal(n(db, "visit WHERE household_id = ?", shared), 1);
  assert.equal(n(db, "visit"), 1, "the ones she made alone are gone");
  assert.deepEqual(traces(db, eva), []);
});

test("the dry run says when a former member's entries would go too", async (t) => {
  const { db, run } = setUp(t);
  const jan = user(db, "Jan");
  const eva = user(db, "Eva");
  joinHousehold(db, eva, createInvite(db, jan, NOW).code, NOW);
  record(db, eva, 2);
  assert.doesNotMatch((await run("jan@example.org")).out, /former members/);
  leave(db, eva, NOW);
  const { out } = await run("jan@example.org");
  assert.match(out, /goes: visit 1, /);
  assert.match(out, /recorded by former members of the household: 7\n/);
});

test("alone, everything goes, with the photo nobody has reviewed; the others notice nothing", async (t) => {
  const { db, dirs, run } = setUp(t);
  record(db, user(db, "Eva"), 2);
  const withoutJan = snapshot(db);
  const jan = user(db, "Jan");
  record(db, jan, 1);
  db.prepare(
    `INSERT INTO photo_submission (user_id, outing_id, status, licence, author_name, consent_own, consent_people,
                                   file_stem, width, height, bytes, created_at)
     VALUES (?, 1, 'pending', 'CC BY 4.0', 'J', 1, 1, ?, 10, 10, 10, ?)`,
  ).run(jan, STEM, NOW);
  const photo = join(dirs.submissions, `${STEM}.jpg`);
  writeFileSync(photo, "x");

  assert.equal((await run("--id", jan)).code, 0);
  assert.ok(existsSync(photo), "a dry run leaves the file");
  const real = await run("--id", jan, "--apply");
  assert.equal(real.code, 0, real.err);
  assert.match(real.out, /the household goes too/);
  assert.equal(snapshot(db), withoutJan);
  assert.ok(!existsSync(photo));
});

test("an account that is not certain is refused, and nothing changes", async (t) => {
  const { db, run } = setUp(t);
  user(db, "Jan", "same@example.org");
  user(db, "Eva", "Same@Example.org");
  const before = snapshot(db);
  for (const argv of [
    [],
    ["nobody@example.org"],
    ["same@example.org"],
    ["same@example.org", "--id", "2"],
    ["a@example.org", "b@example.org"],
    ["--id", HOUSEHOLD_USER_ID],
    ["--id", "2x"],
    ["--force", "same@example.org"],
  ]) {
    assert.equal((await run(...argv, "--apply")).code, 2, argv.join(" "));
  }
  assert.equal(snapshot(db), before);
});
