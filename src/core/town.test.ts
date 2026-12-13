import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db/index.ts";
import { townValues } from "./town.ts";

function towns(...names: string[]): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (v TEXT)");
  const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
  for (const n of names) ins.run(n);
  return db;
}
const SQL = "SELECT DISTINCT v FROM t";

test("an exact town wins over the longer names that contain it", () => {
  const db = towns("Weil der Stadt", "Weil im Schönbuch", "Weil", "Stetten", "Stetten am kalten Markt");
  assert.deepEqual(townValues(db, SQL, "Weil"), ["Weil"]);
  assert.deepEqual(townValues(db, SQL, "Stetten"), ["Stetten"]);
});

test("a short name still finds the town it starts", () => {
  const db = towns("Eningen unter Achalm", "Reutlingen", "Weil der Stadt", "Weil im Schönbuch");
  assert.deepEqual(townValues(db, SQL, "Eningen"), ["Eningen unter Achalm"]);
  assert.deepEqual(townValues(db, SQL, "Weil").sort(), ["Weil der Stadt", "Weil im Schönbuch"]);
});

test("a generic word or a fragment under three letters matches nothing", () => {
  const db = towns("Bad Urach", "Bad Boll", "Sankt Johann", "Weil im Schönbuch", "Ob");
  for (const word of ["Bad", "bad", "Sankt", "St", "im", "unter", "der", "am", "an", "Ur"]) {
    assert.deepEqual(townValues(db, SQL, word), [], word);
  }
  assert.deepEqual(townValues(db, SQL, "Ob"), ["Ob"], "an exact name is still exact");
});
