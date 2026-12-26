import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INTERACTION_DEDUPE_MS,
  INTERACTION_KEEP_DAYS,
  parseInteractions,
  recentOpened,
  recordInteractions,
} from "./interactions.ts";
import { createHouseholdOfOne } from "./household.ts";
import { MAX_INTERACTIONS } from "./limits.ts";
import { installSeal } from "../db/seal.ts";

/**
 * The interaction log behind "Zuletzt angesehen": what a person (or a tablet acting as them)
 * opened or was shown. Driven on an in-memory database with an injected clock.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const T0 = new Date("2026-11-01T10:00:00Z");
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  db.prepare(
    `INSERT OR IGNORE INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (1, '1', 'a@example.com', 'A', 1, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z'),
            (2, '2', 'b@example.com', 'B', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  ).run();
  createHouseholdOfOne(db, 2, "B", "2026-09-02T00:00:00Z");
  const now = "2026-09-02T00:00:00Z";
  const outing = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  outing.run(12, "a", "A", "a", now, now);
  outing.run(13, "b", "B", "b", now, now);
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (5, 'test', 'x1', 'Eningen unter Achalm', 'Lauf', 'lauf', '2099-12-01T17:00:00', 1,
             48.5, 9.3, 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO device (id, user_id, name, created_at) VALUES (7, 1, 'Wohnzimmer', ?)`,
  ).run(now);
  return db;
}

const count = (db: DatabaseSync): number =>
  (db.prepare("SELECT count(*) AS n FROM interaction").get() as { n: number }).n;

test("a well-formed request is read into a kind and refs; anything else is a 400 message", () => {
  assert.deepEqual(parseInteractions({ kind: "opened", items: ["o12", "e5"] }), {
    kind: "opened",
    items: [{ kind: "outing", id: 12, ref: "o12" }, { kind: "event", id: 5, ref: "e5" }],
  });
  assert.deepEqual(parseInteractions({ kind: "shown", items: [] }), { kind: "shown", items: [] });
  for (const bad of [
    null,
    [],
    {},
    { kind: "clicked", items: ["o1"] },
    { kind: "opened" },
    { kind: "opened", items: "o1" },
    { kind: "opened", items: ["x1"] },
    { kind: "opened", items: ["o"] },
    { kind: "opened", items: ["o1234567890123456"] },
    { kind: "opened", items: [12] },
    { kind: "opened", items: Array.from({ length: 21 }, (_, i) => `o${i}`) },
  ]) {
    assert.equal(typeof parseInteractions(bad), "string", JSON.stringify(bad));
  }
  assert.equal(
    typeof parseInteractions({ kind: "opened", items: Array.from({ length: 20 }, (_, i) => `o${i}`) }),
    "object",
    "twenty is still allowed",
  );
});

test("an interaction is stored per user and device; unknown items are skipped silently", () => {
  const db = freshDb();
  const parsed = parseInteractions({ kind: "opened", items: ["o12", "e5", "o404", "e404"] });
  assert.ok(typeof parsed === "object");
  recordInteractions(db, { userId: 1, deviceId: 7, ...parsed }, T0);
  const rows = db
    .prepare("SELECT user_id, device_id, kind, outing_id, event_id, at FROM interaction ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { user_id: 1, device_id: 7, kind: "opened", outing_id: 12, event_id: null, at: T0.toISOString() },
    { user_id: 1, device_id: 7, kind: "opened", outing_id: null, event_id: 5, at: T0.toISOString() },
  ]);
});

test("the same item, kind, user and device within ten minutes is stored once", () => {
  const db = freshDb();
  const opened = (userId: number, deviceId: number | null, when: Date, kind: "opened" | "shown" = "opened") =>
    recordInteractions(db, { userId, deviceId, kind, items: [{ kind: "outing", id: 12, ref: "o12" }] }, when);

  opened(1, 7, at(0));
  opened(1, 7, at(9));
  assert.equal(count(db), 1, "a repeat inside the window is dropped");
  opened(1, null, at(9));
  opened(2, null, at(9));
  opened(1, 7, at(9), "shown");
  assert.equal(count(db), 4, "another device, user or kind is its own entry");
  opened(1, 7, new Date(at(0).getTime() + INTERACTION_DEDUPE_MS));
  assert.equal(count(db), 5, "after the window it counts again");
});

test("entries older than the keep window are pruned when something new is recorded", () => {
  const db = freshDb();
  const item = [{ kind: "outing" as const, id: 12, ref: "o12" }];
  recordInteractions(db, { userId: 1, deviceId: null, kind: "opened", items: item }, T0);
  recordInteractions(db, { userId: 2, deviceId: null, kind: "shown", items: item }, at(1));
  const later = new Date(T0.getTime() + INTERACTION_KEEP_DAYS * 86_400_000 + 30_000);
  recordInteractions(db, { userId: 1, deviceId: null, kind: "shown", items: [{ kind: "event", id: 5, ref: "e5" }] }, later);
  const left = db.prepare("SELECT user_id, kind FROM interaction ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(left, [{ user_id: 2, kind: "shown" }, { user_id: 1, kind: "shown" }]);
});

test("recently opened: newest first, each item once, with the device of its last opening", () => {
  const db = freshDb();
  const rec = (userId: number, deviceId: number | null, ref: "o12" | "o13" | "e5", when: Date, kind: "opened" | "shown" = "opened") => {
    const parsed = parseInteractions({ kind, items: [ref] });
    assert.ok(typeof parsed === "object");
    recordInteractions(db, { userId, deviceId, ...parsed }, when);
  };
  rec(1, null, "o12", at(0));
  rec(1, 7, "e5", at(20));
  rec(1, 7, "o12", at(40));
  rec(1, null, "o13", at(60), "shown");
  rec(2, null, "o13", at(80));

  assert.deepEqual(recentOpened(db, 1), [
    { kind: "outing", id: 12, ref: "o12", at: at(40).toISOString(), deviceName: "Wohnzimmer", recordedBy: null },
    { kind: "event", id: 5, ref: "e5", at: at(20).toISOString(), deviceName: "Wohnzimmer", recordedBy: null },
  ]);
  assert.deepEqual(recentOpened(db, 2), [
    { kind: "outing", id: 13, ref: "o13", at: at(80).toISOString(), deviceName: null, recordedBy: null },
  ]);
});

test("the log of one account has an end: the oldest entries go, another account's stay", () => {
  const db = freshDb();
  const fill = db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO interaction (user_id, household_id, kind, outing_id, at)
     SELECT ?, (SELECT household_id FROM household_member WHERE user_id = ?), 'shown', 12,
            strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-01T00:00:00Z', '+' || i || ' seconds') FROM n`,
  );
  fill.run(MAX_INTERACTIONS, 1, 1);
  fill.run(3, 2, 2);
  recordInteractions(
    db, { userId: 1, deviceId: null, kind: "opened", items: [{ kind: "outing", id: 13, ref: "o13" }] }, T0,
  );
  const of = (userId: number) =>
    (db.prepare("SELECT count(*) AS n FROM interaction WHERE user_id = ?").get(userId) as { n: number }).n;
  assert.equal(of(1), MAX_INTERACTIONS);
  assert.equal(of(2), 3);
  assert.equal(recentOpened(db, 1)[0]?.id, 13, "the new one is there");
});
