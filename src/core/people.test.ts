import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import {
  createPerson,
  deletePerson,
  kidAgesFrom,
  listPeople,
  PersonError,
  updatePerson,
} from "./people.ts";
import { createHouseholdOfOne } from "./household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

/** The status the API will answer with, which is the part callers actually depend on. */
function statusOf(fn: () => unknown): number {
  try {
    fn();
  } catch (err) {
    if (err instanceof PersonError) return err.status;
    throw err;
  }
  return 0;
}

test("the migration seeds the household src/family.ts described", () => {
  const db = freshDb();
  const people = listPeople(db, HOUSEHOLD_USER_ID, new Date("2026-08-30T12:00:00Z"));

  assert.deepEqual(
    people.map((p) => [p.name, p.role, p.age]),
    [
      ["Erwachsene", "adult", null],
      ["Emma", "kid", 2],
      ["Ben", "kid", 4],
      ["Paul", "kid", 7],
    ],
    "the ages that were true on the day they were stated",
  );
});

test("a birth year ages by itself; a stored age would not have", () => {
  const db = freshDb();
  const paul = listPeople(db, HOUSEHOLD_USER_ID, new Date("2030-06-15T12:00:00Z")).find((p) => p.name === "Paul");
  assert.equal(paul?.age, 11, "2030 minus 2019, with nothing edited in between");
  assert.equal(paul?.bornYear, 2019);
  assert.equal(paul?.initial, "P");
});

test("guests come after the household and stay out of the visit default", () => {
  const db = freshDb();
  const now = new Date("2026-08-30T12:00:00Z");
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Mia", role: "kid", bornYear: 2019, guest: true });

  assert.deepEqual(
    listPeople(db, HOUSEHOLD_USER_ID, now).map((p) => p.name),
    ["Erwachsene", "Emma", "Ben", "Paul", "Mia"],
  );
  assert.deepEqual(
    kidAgesFrom(db, HOUSEHOLD_USER_ID, now),
    [2, 4, 7],
    "ascending, kids only, and a visiting seven-year-old is not one of ours",
  );
});

test("a kid with no birth year contributes no age rather than a guess", () => {
  const db = freshDb();
  const now = new Date("2026-08-30T12:00:00Z");
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Jonas", role: "kid" });

  const jonas = listPeople(db, HOUSEHOLD_USER_ID, now).find((p) => p.name === "Jonas");
  assert.equal(jonas?.age, null);
  assert.deepEqual(kidAgesFrom(db, HOUSEHOLD_USER_ID, now), [2, 4, 7]);
});

test("what a person may be is checked, not trusted", () => {
  const db = freshDb();
  const thisYear = new Date().getFullYear();

  assert.equal(statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "  ", role: "kid" })), 400);
  assert.equal(statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "x".repeat(41), role: "kid" })), 400);
  assert.equal(statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma" })), 400, "role is required");
  assert.equal(statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "grandma" })), 400);
  assert.equal(
    statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "adult", bornYear: 1899 })),
    400,
  );
  assert.equal(
    statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "adult", bornYear: thisYear + 1 })),
    400,
  );
  assert.equal(
    statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "adult", likes: [{ key: "wasser" }] })),
    400,
  );
  // A silently ignored typo looks exactly like a save that worked.
  assert.equal(statusOf(() => createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "adult", bornyear: 1958 })), 400);

  assert.equal(listPeople(db, HOUSEHOLD_USER_ID).length, 4, "nothing rejected reached the table");
});

test("a name is trimmed and a birth year at the edge of the range is allowed", () => {
  const db = freshDb();
  const oma = createPerson(db, HOUSEHOLD_USER_ID, {
    name: "  Oma  ",
    role: "adult",
    bornYear: 1958,
    guest: 1,
    likes: ["wasser", "wasser", " "],
    note: "kurzer Weg, Bank unterwegs",
  });

  assert.equal(oma.name, "Oma");
  assert.equal(oma.initial, "O");
  assert.equal(oma.guest, 1);
  assert.deepEqual(oma.likes, ["wasser"], "duplicates and blanks are dropped");
  assert.equal(oma.note, "kurzer Weg, Bank unterwegs");
  assert.equal(oma.age, new Date().getFullYear() - 1958);
});

test("a patch touches only what it names", () => {
  const db = freshDb();
  const ben = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Ben")!;

  const patched = updatePerson(db, HOUSEHOLD_USER_ID, ben.id, { likes: ["klettern", "hoehle"] });
  assert.deepEqual(patched.likes, ["klettern", "hoehle"]);
  assert.equal(patched.name, "Ben");
  assert.equal(patched.bornYear, 2022, "an untouched column keeps its value");

  assert.equal(statusOf(() => updatePerson(db, HOUSEHOLD_USER_ID, ben.id, {})), 400, "an empty patch says so");
  assert.equal(statusOf(() => updatePerson(db, HOUSEHOLD_USER_ID, 9999, { name: "Niemand" })), 404);
});

test("clearing a birth year is an answer; the age goes with it", () => {
  const db = freshDb();
  const emma = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Emma")!;
  const cleared = updatePerson(db, HOUSEHOLD_USER_ID, emma.id, { bornYear: null });

  assert.equal(cleared.bornYear, null);
  assert.equal(cleared.age, null);
});

test("the roster refuses to be emptied or left without a grown-up", () => {
  const db = freshDb();
  const byName = (n: string): number => listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === n)!.id;

  assert.equal(
    statusOf(() => deletePerson(db, HOUSEHOLD_USER_ID, byName("Erwachsene"))),
    409,
    "the last non-guest adult stays",
  );

  // A guest adult is not a substitute: the household still has to contain someone.
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Oma", role: "adult", guest: true });
  assert.equal(statusOf(() => deletePerson(db, HOUSEHOLD_USER_ID, byName("Erwachsene"))), 409);

  deletePerson(db, HOUSEHOLD_USER_ID, byName("Oma"));
  deletePerson(db, HOUSEHOLD_USER_ID, byName("Emma"));
  deletePerson(db, HOUSEHOLD_USER_ID, byName("Ben"));
  deletePerson(db, HOUSEHOLD_USER_ID, byName("Paul"));
  assert.equal(listPeople(db, HOUSEHOLD_USER_ID).length, 1);
  assert.equal(statusOf(() => deletePerson(db, HOUSEHOLD_USER_ID, byName("Erwachsene"))), 409);

  assert.equal(statusOf(() => deletePerson(db, HOUSEHOLD_USER_ID, 9999)), 404);
});

test("an edit cannot empty the household by the back door", () => {
  const db = freshDb();
  const adult = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Erwachsene")!;

  assert.equal(statusOf(() => updatePerson(db, HOUSEHOLD_USER_ID, adult.id, { role: "kid" })), 409);
  assert.equal(statusOf(() => updatePerson(db, HOUSEHOLD_USER_ID, adult.id, { guest: true })), 409);
  assert.equal(listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Erwachsene")?.role, "adult");

  // With a second one there is nothing to protect, and the edit goes through.
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Papa", role: "adult" });
  assert.equal(updatePerson(db, HOUSEHOLD_USER_ID, adult.id, { guest: true }).guest, 1);
});

test("a roster that has run out of adults is still editable", () => {
  const db = freshDb();
  // Reachable only from a database edited by hand, but if it happens the family has to be
  // able to fix it — refusing every delete until an adult reappears locks them out.
  db.exec("UPDATE person SET guest = 1 WHERE unseal(name) = 'Erwachsene'");

  const emma = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Emma")!;
  deletePerson(db, HOUSEHOLD_USER_ID, emma.id);
  assert.deepEqual(
    listPeople(db, HOUSEHOLD_USER_ID).map((p) => p.name),
    ["Ben", "Paul", "Erwachsene"],
  );
});

test("a body that is not an object is a bad request, not a crash", () => {
  const db = freshDb();
  const ben = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Ben")!;
  // What JSON.parse hands back for `null`, `[]` and `7` — all of which a phone can post.
  for (const body of [null, [], 7]) {
    assert.equal(statusOf(() => updatePerson(db, HOUSEHOLD_USER_ID, ben.id, body as never)), 400);
  }
});

test("a person can be read, changed and sent back whole", () => {
  const db = freshDb();
  const paul = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Paul")!;
  // id, age and initial are ours to compute, so they are ignored rather than refused —
  // otherwise the server rejects its own output.
  const patched = updatePerson(db, HOUSEHOLD_USER_ID, paul.id, { ...paul, note: "mag steile Wege" });
  assert.equal(patched.note, "mag steile Wege");
  assert.equal(patched.id, paul.id);
  assert.equal(patched.bornYear, 2019);
});

test("a second account has its own roster and cannot reach the household's", () => {
  const db = freshDb();
  const other = Number(
    db
      .prepare(
        `INSERT INTO app_user (google_sub, email, display_name, is_owner,
                               created_at, last_login_at)
         VALUES ('108000000000000000002', 'test@example.invalid', 'Testkonto', 0,
                 '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  createHouseholdOfOne(db, other, "Testkonto", "2026-09-02T00:00:00Z");

  // Nobody in it yet, and that is the honest answer rather than the family's four names.
  assert.deepEqual(listPeople(db, other), []);
  assert.deepEqual(kidAgesFrom(db, other), [], "so a visit it logs invents no children");

  const paul = listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Paul")!;
  assert.equal(statusOf(() => updatePerson(db, other, paul.id, { name: "Weg" })), 404);
  assert.equal(statusOf(() => deletePerson(db, other, paul.id)), 404);
  assert.equal(
    listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.id === paul.id)?.name,
    "Paul",
    "and neither attempt touched him",
  );

  // Its own household is its own: adding here changes nothing on the family's list.
  createPerson(db, other, { name: "Testkind", role: "kid", bornYear: 2018 });
  createPerson(db, other, { name: "Testerwachsene", role: "adult" });
  assert.deepEqual(
    listPeople(db, other).map((p) => p.name),
    ["Testkind", "Testerwachsene"],
  );
  assert.equal(listPeople(db, HOUSEHOLD_USER_ID).length, 4);
});
