import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { HouseholdError, adoptRows, createAssistKey, mergeInto } from "../core/household.ts";
import { DB_PATH, nowIso, tx, type Db } from "./index.ts";
import { installSeal } from "./seal.ts";

/**
 * First activation of households (plan section 7), run once by hand on the server:
 *
 *   node src/db/household-activate.ts --owner-id <n> --member-id <n> [--adopt-from-id <n>] [--apply]
 *   node src/db/household-activate.ts --assist-key-for-id <n> --name <text> [--apply] [--replace]
 *
 * The first puts the member's household of one into the owner's, with the same `mergeInto` the
 * join in the app uses, and optionally moves the sentinel's visits and favourites to the owner
 * (`adoptRows`). The second makes a household assistant key and writes ONLY the key to stdout,
 * so it can go straight into a file.
 *
 * Without `--apply` nothing changes: the work runs in a transaction that is rolled back, so the
 * counts printed are exactly what the real run would produce. Users are given by id, never by
 * e-mail, and the output names ids, roles and counts only. Exit codes: 0 done (or nothing to
 * do), 2 refused, 1 error.
 */

export type ActivateIo = { db: Db; now: string; out: (s: string) => void; err: (s: string) => void };

class Refused extends Error {}
class DryRun extends Error {}

/** The shared tables, counted per household, in the order the plan lists them. */
const TABLES: Array<[string, string]> = [
  ["visits", "visit WHERE household_id = ?"],
  ["lists", "collection WHERE household_id = ? AND kind = 'list'"],
  ["list items", "collection_item ci JOIN collection c ON c.id = ci.collection_id WHERE c.household_id = ?"],
  ["snoozes", "snooze WHERE household_id = ?"],
  ["bookmarks", "event_bookmark WHERE household_id = ?"],
  ["roster", "person WHERE household_id = ?"],
  ["discards", "exclusion WHERE household_id = ?"],
  ["answers", "user_outing_facts WHERE household_id = ?"],
  ["interactions", "interaction WHERE household_id = ?"],
];

const counts = (db: Db, householdId: number): number[] =>
  TABLES.map(([, sql]) => (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(householdId) as { n: number }).n);

function membership(db: Db, userId: number, label: string): { household: number; role: string; size: number } {
  const exists = db.prepare("SELECT 1 FROM app_user WHERE id = ?").get(userId) !== undefined;
  const row = db.prepare("SELECT household_id, role FROM household_member WHERE user_id = ?").get(userId) as
    | { household_id: number; role: string }
    | undefined;
  if (!exists || row === undefined) throw new Refused(`${label} user ${userId}: no such user with a household`);
  const { size } = db.prepare("SELECT count(*) AS size FROM household_member WHERE household_id = ?").get(row.household_id) as {
    size: number;
  };
  return { household: row.household_id, role: row.role, size };
}

function id(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Refused(`${flag} must be a positive whole number`);
  return Number(value);
}

function activateHouseholds(
  io: ActivateIo,
  ownerId: number,
  memberId: number,
  adoptFromId: number | undefined,
  apply: boolean,
): void {
  const { db, out } = io;
  if (ownerId === memberId) throw new Refused("--owner-id and --member-id are the same user");
  if (adoptFromId !== undefined && (adoptFromId === ownerId || adoptFromId === memberId)) {
    throw new Refused("--adopt-from-id must be a third user");
  }
  const owner = membership(db, ownerId, "owner");
  const member = membership(db, memberId, "member");
  if (adoptFromId !== undefined) membership(db, adoptFromId, "adopt-from");

  if (owner.household === member.household) {
    out(`already in one household: users ${ownerId} and ${memberId} share household ${owner.household}; nothing changed\n`);
    return;
  }
  for (const [label, userId, m] of [["owner", ownerId, owner], ["member", memberId, member]] as const) {
    if (m.size !== 1) throw new Refused(`${label} user ${userId} is in household ${m.household}, a household of ${m.size}`);
  }

  out(apply ? "apply\n" : "dry run: nothing is changed\n");
  out(`owner  user ${ownerId}  household ${owner.household}  role ${owner.role}\n`);
  out(`member user ${memberId}  household ${member.household}  role ${member.role}\n`);
  const ownerBefore = counts(db, owner.household);
  const memberBefore = counts(db, member.household);

  let after: number[] = [];
  let adopted: { visits: number; favourites: number } | null = null;
  try {
    tx(db, () => {
      // The same steps as `join` in core/household.ts, minus the invite.
      mergeInto(db, member.household, owner.household, memberId);
      db.prepare("UPDATE household_member SET household_id = ?, role = 'member', joined_at = ? WHERE user_id = ?")
        .run(owner.household, new Date(io.now).toISOString(), memberId);
      db.prepare("DELETE FROM household WHERE id = ?").run(member.household);
      if (adoptFromId !== undefined) adopted = adoptRows(db, adoptFromId, ownerId, io.now);
      after = counts(db, owner.household);
      if (!apply) throw new DryRun();
    });
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }

  const width = Math.max(...TABLES.map(([name]) => name.length));
  out(`${"".padEnd(width)}  owner  member  ${apply ? "after" : "would be"}\n`);
  TABLES.forEach(([name], i) => {
    out(`${name.padEnd(width)}  ${String(ownerBefore[i]).padStart(5)}  ${String(memberBefore[i]).padStart(6)}  ${after[i]}\n`);
  });
  if (adopted !== null) {
    const { visits, favourites } = adopted as { visits: number; favourites: number };
    out(`adopt from user ${adoptFromId}: visits ${visits}, favourites ${favourites}${apply ? "" : " (would move)"}\n`);
  }
  out(apply ? `done: users ${ownerId} (owner) and ${memberId} (member) share household ${owner.household}\n` : "dry run: add --apply to do it\n");
}

function assistKey(io: ActivateIo, userId: number, name: string, apply: boolean, replace: boolean): void {
  const { db, err } = io;
  const { household } = membership(db, userId, "key");
  const label = name.trim();
  const existing = db
    .prepare("SELECT id FROM assist_key WHERE household_id = ? AND unseal(name) = ? AND revoked_at IS NULL")
    .all(household, label) as Array<{ id: number }>;
  if (existing.length > 0 && !replace) {
    throw new Refused(`household ${household} already has a live key with that name (add --replace to revoke it and make a new one)`);
  }
  if (!apply) {
    err(`dry run: would create a household assistant key for user ${userId} in household ${household}`
      + `${existing.length > 0 ? `, revoking ${existing.length} key(s) of that name` : ""}; add --apply to do it\n`);
    return;
  }
  const key = tx(db, () => {
    for (const { id: keyId } of existing) {
      db.prepare("UPDATE assist_key SET revoked_at = ? WHERE id = ?").run(new Date(io.now).toISOString(), keyId);
    }
    return createAssistKey(db, userId, label, io.now).key;
  });
  io.out(`${key}\n`);
  err(`created a household assistant key for user ${userId} in household ${household}`
    + `${existing.length > 0 ? `, revoked ${existing.length} old one(s)` : ""}\n`);
}

/** The whole command, testable: returns the exit code. */
export function activate(argv: string[], io: ActivateIo): number {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv,
        options: {
          "owner-id": { type: "string" },
          "member-id": { type: "string" },
          "adopt-from-id": { type: "string" },
          "assist-key-for-id": { type: "string" },
          name: { type: "string" },
          apply: { type: "boolean", default: false },
          replace: { type: "boolean", default: false },
        },
        strict: true,
      }));
    } catch (e) {
      throw new Refused((e as Error).message);
    }
    const keyFor = id(values["assist-key-for-id"], "--assist-key-for-id");
    if (keyFor !== undefined) {
      if (values.name === undefined) throw new Refused("--assist-key-for-id needs --name");
      assistKey(io, keyFor, values.name, values.apply, values.replace);
      return 0;
    }
    const owner = id(values["owner-id"], "--owner-id");
    const member = id(values["member-id"], "--member-id");
    if (owner === undefined || member === undefined) {
      throw new Refused("usage: --owner-id <n> --member-id <n> [--adopt-from-id <n>] [--apply]  |  --assist-key-for-id <n> --name <text> [--apply] [--replace]");
    }
    activateHouseholds(io, owner, member, id(values["adopt-from-id"], "--adopt-from-id"), values.apply);
    return 0;
  } catch (e) {
    if (e instanceof Refused || e instanceof HouseholdError) {
      io.err(`refused: ${e.message}\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Not `openDb`: that would migrate, and a dry run must not change the file. The server has
  // already brought the schema up to date by the time this runs.
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA foreign_keys = ON");
  installSeal(db);
  db.exec("PRAGMA busy_timeout = 5000");
  const ready = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'household_member'").get() !== undefined;
  if (!ready) {
    process.stderr.write("error: no households in this database yet; start the app once so it migrates, then run this again\n");
    process.exitCode = 1;
  } else {
    process.exitCode = activate(process.argv.slice(2), {
      db,
      now: nowIso(),
      out: (s) => process.stdout.write(s),
      err: (s) => process.stderr.write(s),
    });
  }
  db.close();
}
