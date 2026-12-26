import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { Db } from "../db/index.ts";
import { openDb } from "../db/index.ts";
import { applyRows, planTable, pruneTable, rowDigest, rowKey } from "./apply.ts";
import {
  LAPTOP_ONLY_TABLES,
  SERVER_TABLES,
  specFor,
  SYNC_TABLES,
  unaccountedTables,
  USER_TABLES,
} from "./tables.ts";
import { SyncRefused } from "./wire.ts";

/**
 * What a push may and may not do to the deployment's database.
 *
 * The pipeline can be re-run; a visit cannot. Everything here exists to pin the boundary between
 * the corpus, which the laptop owns, and the family's own writing, which the container owns and
 * which no push may reach — plus the two places where one row is written by both, and the rule
 * that settles each.
 */

let dir = "";
let db: Db;

const NOW = "2026-09-02T10:00:00Z";

const outing = (id: number, name: string, status = "published"): void => {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', ?, 'anchor', ?, ?)`,
  ).run(id, `slug-${id}`, name, name.toLowerCase(), status, NOW, NOW);
};

const spec = (name: string) => {
  const s = specFor(name);
  assert.ok(s, `${name} should be a corpus table`);
  return s;
};

/** The census the client would send for a table: every key, plus a digest of the row. */
const censusOf = (table: string): Array<Array<unknown>> => {
  const s = spec(table);
  const where = s.corpusFilter ? ` WHERE ${s.corpusFilter}` : "";
  const rows = db
    .prepare(`SELECT ${s.columns.map((c) => `"${c}"`).join(", ")} FROM "${s.name}"${where}`)
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => [...rowKey(s, r), rowDigest(s, r)]);
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "wasgeht-sync-apply-"));
  db = openDb(join(dir, "target.db"));

  outing(1, "Gönninger Wasserfall");
  outing(2, "Beuren");
  // The family's own history, on outing 1. Nothing below may change a byte of it.
  db.prepare(
    `INSERT INTO visit (id, user_id, household_id, outing_id, visited_on, rating, note, created_at)
     VALUES (1, 1, 1, 1, '2026-05-04', 5, 'Ben hat den ganzen Weg selbst gemacht', ?)`,
  ).run(NOW);
  db.prepare("INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (1, 1, 2, ?, ?)")
    .run("2026-12-01", NOW);
});

after(async () => {
  db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the allowlist", () => {
  it("does not carry a single table the family writes into", () => {
    const pushed = new Set(SYNC_TABLES.map((t) => t.name));
    for (const t of USER_TABLES) assert.equal(pushed.has(t), false, `${t} must never be pushed`);
    for (const t of SERVER_TABLES) assert.equal(pushed.has(t), false, `${t} must never be pushed`);
    for (const t of LAPTOP_ONLY_TABLES) assert.equal(pushed.has(t), false, `${t} must never be pushed`);
  });

  it("has an opinion about every table in the schema", () => {
    /**
     * The next migration has to be classified by a person. Without this, a new table simply
     * would not be replicated — or worse, a new USER table would be added to the corpus list by
     * someone reading `tables.ts` as a list of things the app needs rather than as a list of
     * things the laptop owns.
     */
    assert.deepEqual(unaccountedTables(db), []);
  });

  it("resolves a table name only through the allowlist", () => {
    assert.equal(specFor("visit"), null);
    assert.equal(specFor("outing; DROP TABLE visit"), null);
    assert.equal(specFor(42), null);
    assert.equal(specFor(null), null);
    assert.equal(specFor("outing")?.name, "outing");
  });
});

describe("a push and the family's own rows", () => {
  it("changes the corpus and leaves the visit exactly as it was", () => {
    const before = db.prepare("SELECT * FROM visit WHERE id = 1").get();

    const s = spec("outing");
    const row = db.prepare("SELECT * FROM outing WHERE id = 1").get() as Record<string, unknown>;
    const renamed = s.columns.map((c) => (c === "name" ? "Wasserfall Gönningen" : row[c]));
    assert.equal(applyRows(db, s, [renamed]), 1);

    assert.equal(
      (db.prepare("SELECT name FROM outing WHERE id = 1").get() as { name: string }).name,
      "Wasserfall Gönningen",
    );
    assert.deepEqual(db.prepare("SELECT * FROM visit WHERE id = 1").get(), before);
    assert.deepEqual(
      { ...db.prepare("SELECT * FROM snooze WHERE outing_id = 2").get() },
      { user_id: 1, household_id: 1, outing_id: 2, until: "2026-12-01", reason: null, created_at: NOW, via: null },
    );
  });

  it("retires an outing the laptop no longer has instead of deleting it", () => {
    /**
     * `visit`, `snooze`, `collection_item` and a viewer's own discard all point at an outing id.
     * Deleting the row would cascade the visit away, and a visit is the one thing in this
     * database nothing can rebuild — so retirement changes the status and keeps the id.
     */
    const keepOnlyOne = censusOf("outing").filter((e) => e[0] === 1).map((e) => e.slice(0, 1));
    const result = pruneTable(db, spec("outing"), keepOnlyOne as never, { now: NOW });
    assert.deepEqual(result, { removed: 1, total: 2 });

    const gone = db.prepare("SELECT status FROM outing WHERE id = 2").get() as { status: string };
    assert.equal(gone.status, "rejected");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM snooze WHERE outing_id = 2").get() as { n: number }).n,
      1,
    );
    // Idempotent: a second identical push retires nothing further.
    assert.equal(pruneTable(db, spec("outing"), keepOnlyOne as never, { now: NOW }).removed, 0);
  });

  it("cannot resurrect a card the family threw away", () => {
    /**
     * `/api/outings/:id/discard` writes `status = 'rejected'` on the container, where the laptop
     * cannot see it. Without the guard in the spec, every push would republish the whole discard
     * pile and the family would throw the same card away every week.
     */
    const s = spec("outing");
    const row = db.prepare("SELECT * FROM outing WHERE id = 2").get() as Record<string, unknown>;
    assert.equal(row["status"], "rejected");
    const revived = s.columns.map((c) =>
      c === "status" ? "published" : c === "summary" ? "Ein neuer Satz." : row[c]
    );
    applyRows(db, s, [revived]);

    const after_ = db.prepare("SELECT status, summary FROM outing WHERE id = 2").get() as
      { status: string; summary: string };
    assert.equal(after_.status, "rejected", "a rejected outing stays rejected");
    assert.equal(after_.summary, "Ein neuer Satz.", "everything else on the row still updates");
  });

  it("cannot demote a card somebody put on a list, and demotes one nobody touched", () => {
    /**
     * `publish` demotes a published row with no summary back to `candidate`. Its own guard
     * against doing that to a card the family has claimed reads `visit`, `snooze`,
     * `collection_item` and `user_outing_facts` — tables a push neither reads nor writes, so
     * on a laptop pushing to a separate deployment they are empty and the guard passes
     * vacuously. The container is the only machine that can answer, so the spec answers here.
     */
    const s = spec("outing");
    outing(3, "Auf einer Liste");
    outing(4, "Von niemandem angefasst");
    db.prepare(
      "INSERT INTO collection (id, user_id, household_id, name, slug, created_at) VALUES (9, 1, 1, 'Sommer', 'sommer', ?)",
    ).run(NOW);
    db.prepare(
      "INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (9, 3, ?)",
    ).run(NOW);

    const demote = (id: number): unknown[] => {
      const row = db.prepare("SELECT * FROM outing WHERE id = ?").get(id) as Record<string, unknown>;
      return s.columns.map((c) => (c === "status" ? "candidate" : row[c]));
    };
    applyRows(db, s, [demote(3), demote(4)]);

    const read = (id: number): string =>
      (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;
    assert.equal(read(3), "published", "it is on somebody's list; the pipeline does not decide");
    assert.equal(read(4), "candidate", "and an untouched card demotes as the pipeline says");
  });

  it("a promotion always applies, claimed or not", () => {
    const s = spec("outing");
    db.prepare("UPDATE outing SET status = 'candidate' WHERE id IN (3, 4)").run();
    const promote = (id: number): unknown[] => {
      const row = db.prepare("SELECT * FROM outing WHERE id = ?").get(id) as Record<string, unknown>;
      return s.columns.map((c) => (c === "status" ? "published" : row[c]));
    };
    applyRows(db, s, [promote(3), promote(4)]);
    for (const id of [3, 4]) {
      assert.equal(
        (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status,
        "published",
      );
    }
    // The whole file shares one database and the later plan step counts rows, so these two
    // leave as they arrived.
    db.prepare("DELETE FROM collection WHERE id = 9").run();
    db.prepare("DELETE FROM outing WHERE id IN (3, 4)").run();
  });
});

describe("exclusions — the pipeline's, and nobody else's", () => {
  before(() => {
    const ins = db.prepare(
      `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, note,
                              group_id, decided_at, decided_by)
       VALUES (?, (SELECT household_id FROM household_member WHERE user_id = ?1), ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // The household's own judgement, made before accounts existed: unowned, but human.
    ins.run(null, "osm_id", "node/1", "dull_for_kids", 0, "wir waren da", "g1", NOW, "human");
    // A signed-in tester's private "never show me this".
    ins.run(1, "osm_id", "node/1", "too_far", 0, null, "g2", NOW, "human");
    // The pipeline's own curation, which is the only kind a push carries.
    ins.run(null, "osm_id", "node/2", "junk_source", 1, null, "g3", NOW, "pipeline");
  });

  it("reads only the pipeline's rows, so a human decision never travels", () => {
    const census = censusOf("exclusion");
    assert.deepEqual(census.map((e) => e[1]), ["node/2"]);
  });

  it("declines to overwrite a human decision that shares its key", () => {
    const s = spec("exclusion");
    // What the pipeline would send if it had decided the same subject differently.
    applyRows(db, s, [["osm_id", "node/1", "gone", 1, null, "g9", NOW, "pipeline"]]);

    const rows = db
      .prepare("SELECT user_id, reason, unseal(note) AS note, decided_by FROM exclusion WHERE key = 'node/1' ORDER BY user_id")
      .all() as Array<Record<string, unknown>>;
    // Spread: `node:sqlite` returns null-prototype objects, which never deep-equal a literal.
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { user_id: null, reason: "dull_for_kids", note: "wir waren da", decided_by: "human" },
      { user_id: 1, reason: "too_far", note: null, decided_by: "human" },
    ], "neither the household's nor the tester's row may move");
  });

  it("removes only its own, and never a row somebody decided", () => {
    // The laptop has stopped excluding node/2 and holds nothing else.
    assert.deepEqual(pruneTable(db, spec("exclusion"), [], { force: true }), { removed: 1, total: 1 });
    const left = db
      .prepare("SELECT key, decided_by, user_id FROM exclusion ORDER BY user_id")
      .all() as Array<Record<string, unknown>>;
    assert.deepEqual(left.map((r) => ({ ...r })), [
      { key: "node/1", decided_by: "human", user_id: null },
      { key: "node/1", decided_by: "human", user_id: 1 },
    ]);
  });
});

describe("the plan step", () => {
  it("asks only for rows that differ, byte for byte", () => {
    const s = spec("outing");
    const census = censusOf("outing");
    assert.deepEqual(planTable(db, s, census.map((e) => ({
      key: e.slice(0, 1) as never,
      digest: e[1] as string,
    }))), { needed: [], surplus: 0 });

    // One row claimed with a different digest, and one key the container has never seen.
    const changed = [
      { key: [1] as never, digest: "0000deadbeef" },
      { key: [99] as never, digest: "0000deadbeef" },
    ];
    const plan = planTable(db, s, changed);
    assert.deepEqual(plan.needed, [[1], [99]]);
    assert.equal(plan.surplus, 1, "outing 2 is held here and not claimed by the client");
  });
});

describe("the removal valve", () => {
  it("refuses to empty a table on the strength of one empty request", () => {
    /**
     * The removal step believes whatever the client says it holds, so a client pointed at an
     * empty or wrong database asks for the corpus to be deleted — and the request is perfectly
     * well formed. This is the only thing standing between that mistake and the deck.
     */
    const s = spec("poi");
    const ins = db.prepare(
      `INSERT INTO poi (id, source_kind, external_id, lat, lon, geohash7, licence, attribution,
                        first_seen_at, last_seen_at)
       VALUES (?, 'osm', ?, 48.5, 9.2, 'u0v9abc', 'ODbL', 'OSM', ?, ?)`,
    );
    for (let i = 1; i <= 100; i += 1) ins.run(i, `node/${i}`, NOW, NOW);

    assert.throws(
      () => pruneTable(db, s, []),
      (err: unknown) => err instanceof SyncRefused && err.status === 409
        && (err.detail["wouldRemove"] as number) === 100,
    );

    // Ordinary churn is below the floor and goes through without ceremony.
    const keep = Array.from({ length: 95 }, (_, i) => [i + 1]);
    assert.deepEqual(pruneTable(db, s, keep as never), { removed: 5, total: 100 });

    // And the wholesale case goes through when it is asked for on purpose.
    assert.deepEqual(pruneTable(db, s, [], { force: true }), { removed: 95, total: 95 });
  });
});

describe("blobs", () => {
  it("carries an embedding vector across unchanged", () => {
    const s = spec("outing_embedding");
    const vector = new Uint8Array([0, 1, 2, 253, 254, 255]);
    applyRows(db, s, [[1, "nomic", 3, "hash", { b64: Buffer.from(vector).toString("base64") }, NOW]]);
    const got = db.prepare("SELECT vector FROM outing_embedding WHERE outing_id = 1").get() as
      { vector: Uint8Array };
    assert.deepEqual(Buffer.from(got.vector), Buffer.from(vector));

    // And the digest agrees with itself, so the next push asks for nothing.
    const census = censusOf("outing_embedding");
    assert.deepEqual(
      planTable(db, s, census.map((e) => ({ key: e.slice(0, 1) as never, digest: e[1] as string }))),
      { needed: [], surplus: 0 },
    );
  });

  it("refuses a value shape this protocol does not carry", () => {
    const s = spec("outing_embedding");
    for (const bad of [{ b64: "not base64!!" }, { other: 1 }, [1, 2], true]) {
      assert.throws(
        () => applyRows(db, s, [[1, "nomic", 3, "hash", bad, NOW]]),
        (err: unknown) => err instanceof SyncRefused && err.status === 400,
        JSON.stringify(bad),
      );
    }
    assert.throws(
      () => applyRows(db, s, [[1, "nomic", 3, "hash"]]),
      (err: unknown) => err instanceof SyncRefused && err.status === 400,
    );
  });
});
