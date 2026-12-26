import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { deleteAccount, type DeletedAccount } from "../core/household.ts";
import { defaultDirs, privatePath, type SubmissionDirs } from "../core/submissions.ts";
import { DB_PATH, HOUSEHOLD_USER_ID, nowIso, tx, type Db } from "./index.ts";
import { installSeal } from "./seal.ts";

/**
 * Deletes one account, when somebody asks for it (the privacy page names the address to write to):
 *
 *   node src/db/account-delete.ts <email> [--apply]
 *   node src/db/account-delete.ts --id <n> [--apply]
 *
 * What stays with the other members of a shared household and what goes: `deleteAccount` in
 * core/household.ts. Without `--apply` nothing changes: the work runs in a transaction that is
 * rolled back, so the counts printed are exactly what the real run would do. The output names ids
 * and counts only, never the address. Exit codes: 0 done, 2 refused, 1 error.
 */

export type DeleteIo = { db: Db; dirs: SubmissionDirs; now: string; out: (s: string) => void; err: (s: string) => void };

class Refused extends Error {}
class DryRun extends Error {}

const USAGE = "usage: <email> [--apply]  |  --id <n> [--apply]";

function accountId(db: Db, email: string | undefined, id: string | undefined): number {
  if ((email === undefined) === (id === undefined)) throw new Refused(USAGE);
  if (id !== undefined && !/^[1-9][0-9]*$/.test(id)) throw new Refused("--id must be a positive whole number");
  const found = (
    id !== undefined
      ? db.prepare("SELECT id FROM app_user WHERE id = ?").all(Number(id))
      : db.prepare("SELECT id FROM app_user WHERE lower(unseal(email)) = ? ORDER BY id").all(email!.trim().toLowerCase())
  ) as Array<{ id: number }>;
  if (found.length === 0) throw new Refused("no such account");
  // Google may give an address to somebody else after an account there was closed.
  if (found.length > 1) throw new Refused(`accounts ${found.map((r) => r.id).join(" and ")} share this address; choose one with --id`);
  const userId = found[0]!.id;
  if (userId === HOUSEHOLD_USER_ID) throw new Refused("this is the built-in household account, which the app needs");
  return userId;
}

const listed = (counts: Record<string, number>): string =>
  Object.entries(counts).filter(([, n]) => n > 0).map(([table, n]) => `${table} ${n}`).join(", ") || "nothing";

/** The whole command, testable: returns the exit code. */
export async function deleteCommand(argv: string[], io: DeleteIo): Promise<number> {
  const { db, out } = io;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        options: { id: { type: "string" }, apply: { type: "boolean", default: false } },
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      throw new Refused((e as Error).message);
    }
    const { values, positionals } = parsed;
    if (positionals.length > 1) throw new Refused(USAGE);
    const userId = accountId(db, positionals[0], values.id);

    // What is deleted is overwritten in the file, not only marked as free space.
    db.exec("PRAGMA secure_delete = ON");
    let done: DeletedAccount | undefined;
    try {
      tx(db, () => {
        done = deleteAccount(db, userId, io.now);
        if (!values.apply) throw new DryRun();
      });
    } catch (e) {
      if (!(e instanceof DryRun)) throw e;
    }
    const { stays, goes, goesOfOthers, membersLeft, pendingPhotos } = done!;

    out(values.apply ? `account ${userId} deleted\n` : `dry run for account ${userId}: nothing is changed\n`);
    out(membersLeft === 0 ? "household: it was alone, the household goes too\n" : `household: ${membersLeft} other member(s) stay\n`);
    out(`goes: ${listed(goes)}\n`);
    if (goesOfOthers > 0) out(`of these, recorded by former members of the household: ${goesOfOthers}\n`);
    out(`stays with others, now under their household's owner: ${listed(stays)}\n`);
    out(`unreviewed photo files: ${pendingPhotos.length}\n`);
    if (!values.apply) {
      out("add --apply to do it\n");
      return 0;
    }
    let failed = 0;
    for (const stem of pendingPhotos) {
      try {
        await rm(privatePath(io.dirs, stem), { force: true });
      } catch (e) {
        failed++;
        io.err(`error: the account is deleted, but a photo file is not: ${(e as Error).message}\n`);
      }
    }
    return failed === 0 ? 0 : 1;
  } catch (e) {
    if (e instanceof Refused) {
      io.err(`refused: ${e.message}\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Not `openDb`: that would migrate, and a dry run must not change the file.
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA foreign_keys = ON");
  installSeal(db);
  db.exec("PRAGMA busy_timeout = 5000");
  process.exitCode = await deleteCommand(process.argv.slice(2), {
    db,
    dirs: defaultDirs(),
    now: nowIso(),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
  db.close();
}
