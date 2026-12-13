import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import { judgeEventFamily } from "./events-family.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db as unknown as Db;
}

let nextId = 1;
const add = (db: Db, title: string, familyOk: number | null = null, verdict: string | null = null): number => {
  const id = nextId++;
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, family_verdict, first_seen_at, last_seen_at)
     VALUES (?, 'hw_typo3', ?, 'Eningen unter Achalm', ?, lower(?), '2099-12-05T14:00:00',
             ?, ?, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  ).run(id, `x${id}`, title, title, familyOk, verdict);
  return id;
};

const stateOf = (db: Db, id: number) => ({
  ...(db.prepare("SELECT family_ok, family_verdict FROM event WHERE id = ?").get(id) as {
    family_ok: number | null;
    family_verdict: string | null;
  }),
});

test("a re-run upgrades an undecided Weihnachtsmarkt to open, and counts each verdict", () => {
  const db = freshDb();
  const markt = add(db, "Eninger Weihnachtsmarkt");
  add(db, "Kinderkleiderbörse");
  add(db, "Altpapiersammlung");
  add(db, "Offener Treff");

  const stats = judgeEventFamily(db);

  assert.equal(stateOf(db, markt).family_ok, 2);
  assert.match(stateOf(db, markt).family_verdict ?? "", /^open to everyone: /);
  assert.equal(stats.accepted, 1);
  assert.equal(stats.open, 1);
  assert.equal(stats.refused, 1);
  assert.equal(stats.undecided, 1);
  assert.equal(stats.openUpcoming, 1);

  // Idempotent: the second run changes nothing.
  assert.equal(judgeEventFamily(db).changed, 0);
});

test("an open kind never downgrades a row already accepted or refused", () => {
  const db = freshDb();
  // Decided by another stage (a town's own category), which the keyword rule cannot see.
  const accepted = add(db, "Sommerfest", 1, "source category: Kinder");
  const refused = add(db, "Herbstfest", 0, "source category: Senioren");

  judgeEventFamily(db);

  assert.deepEqual(stateOf(db, accepted), { family_ok: 1, family_verdict: "source category: Kinder" });
  assert.deepEqual(stateOf(db, refused), { family_ok: 0, family_verdict: "source category: Senioren" });
});
