import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { installSeal, SEALED } from "../db/seal.ts";
import { discard, isExcluded, filterExcluded, whyExcluded, reopen } from "./exclusions.ts";
import { geohashNameKey } from "../lib/geo.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
beforeEach(() => {
  db = freshDb();
});

test("a discard writes every derived key from one decision", () => {
  const result = discard(
    db,
    { osmId: "node/123", lat: 48.4831, lon: 9.2522, name: "Burgstall Testberg" },
    "not_an_outing",
    { note: "nothing above ground" },
  );
  assert.equal(result.keysWritten, 2);

  // Both routes to the same place are now blocked.
  assert.ok(isExcluded(db, [{ kind: "osm_id", key: "node/123" }]));
  assert.ok(
    isExcluded(db, [
      { kind: "geohash_name", key: geohashNameKey(48.4831, 9.2522, "Burgstall Testberg") },
    ]),
  );
});

test("the same place returning under a NEW upstream id is still caught", () => {
  // This is the failure a plain status flag cannot prevent (ADR 0004).
  discard(db, { osmId: "node/123", lat: 48.4831, lon: 9.2522, name: "Burgruine Alt" }, "dull_for_kids");

  const reharvestedUnderNewId = isExcluded(db, [
    { kind: "osm_id", key: "way/999888" }, // different id entirely
    { kind: "geohash_name", key: geohashNameKey(48.48307, 9.25223, "Burgruine Alt") },
  ]);
  assert.ok(reharvestedUnderNewId, "geohash+name must catch it despite the new id");
});

test("an unrelated place is not excluded", () => {
  discard(db, { osmId: "node/123", lat: 48.4831, lon: 9.2522, name: "Burgruine Alt" }, "dull_for_kids");
  assert.equal(
    isExcluded(db, [
      { kind: "osm_id", key: "node/456" },
      { kind: "geohash_name", key: geohashNameKey(48.9, 9.9, "Etwas Anderes") },
    ]),
    false,
  );
});

test("isExcluded on an empty key list is false, not a SQL error", () => {
  assert.equal(isExcluded(db, []), false);
  assert.equal(filterExcluded(db, []).size, 0);
});

test("filterExcluded returns only the hits, so a list can be pruned", () => {
  discard(db, { url: "https://example.com/junk" }, "junk_source");
  const hits = filterExcluded(db, [
    { kind: "url", key: "https://example.com/junk" },
    { kind: "url", key: "https://example.com/good" },
  ]);
  assert.deepEqual([...hits], ["url:https://example.com/junk"]);
});

test("hard reasons are permanent and never reopen; soft ones do", () => {
  discard(db, { osmId: "node/1" }, "dull_for_kids"); // hard
  discard(db, { osmId: "node/2" }, "too_far"); // soft

  // A hard reason refuses to reopen, and says why rather than reporting a silent no-op.
  assert.deepEqual(reopen(db, [{ kind: "osm_id", key: "node/1" }]), {
    removed: 0,
    permanent: 1,
  });
  assert.ok(isExcluded(db, [{ kind: "osm_id", key: "node/1" }]));

  assert.deepEqual(reopen(db, [{ kind: "osm_id", key: "node/2" }]), {
    removed: 1,
    permanent: 0,
  });
  assert.equal(isExcluded(db, [{ kind: "osm_id", key: "node/2" }]), false);
});

test("whyExcluded explains without exposing the whole list", () => {
  discard(db, { osmId: "node/7" }, "no_public_access", { note: "fenced, private land" });
  const rows = whyExcluded(db, [{ kind: "osm_id", key: "node/7" }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.reason, "no_public_access");
  assert.equal(rows[0]?.permanent, 1);
  assert.equal(rows[0]?.note, "fenced, private land");
});

test("re-discarding the same key updates rather than duplicating", () => {
  discard(db, { osmId: "node/9" }, "unverifiable");
  discard(db, { osmId: "node/9" }, "dull_for_kids", { note: "went, it was dull" });

  const rows = whyExcluded(db, [{ kind: "osm_id", key: "node/9" }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.reason, "dull_for_kids");
  assert.equal(rows[0]?.permanent, 1);
});

test("discard with no identifying key is refused", () => {
  assert.throws(() => discard(db, {}, "dull_for_kids"), /at least one identifying key/);
});

test("with a key the pipeline's note stays open and a person's is sealed, also when one decides after the other", () => {
  installSeal(db, randomBytes(32));
  const place = { osmId: "node/7" };
  const stored = (): string => (db.prepare("SELECT note FROM exclusion WHERE key = 'node/7'").get() as { note: string }).note;
  const read = (): string | null | undefined => whyExcluded(db, [{ kind: "osm_id", key: "node/7" }])[0]?.note;

  discard(db, place, "too_far", { note: "90 min away", decidedBy: "pipeline" });
  assert.equal(stored(), "90 min away", "a push reads it as it is");

  discard(db, place, "dull_for_kids");
  assert.ok(stored().startsWith(SEALED));
  assert.equal(read(), "90 min away");

  discard(db, place, "dull_for_kids", { note: "went, it was dull" });
  assert.ok(stored().startsWith(SEALED));
  assert.equal(read(), "went, it was dull");

  discard(db, place, "too_far", { decidedBy: "pipeline" });
  assert.equal(stored(), "went, it was dull", "sealed once, and open again");
});
