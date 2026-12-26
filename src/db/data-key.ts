import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DB_PATH } from "./index.ts";
import { dataKey } from "./seal.ts";
import { checkDataKey, countValues, rotateKey, unsealAll } from "./seal-state.ts";

/**
 * The key the personal values are sealed with, by hand:
 *
 *   node src/db/data-key.ts status             sealed or not, and how many values
 *   node src/db/data-key.ts unseal [--apply]   everything back in plain, before an older release
 *   node src/db/data-key.ts rotate [--apply]   from WASGEHT_DATA_KEY to WASGEHT_DATA_KEY_NEW
 *
 * Without `--apply` nothing changes, but every value is opened, so a damaged one shows up. Sealing
 * needs no command: `openDb` does it when a key is set. STOP THE SERVER before `--apply`: it holds
 * the old key in memory and would go on writing with it, and those values could not be read later.
 * The output names tables and counts only. Exit codes: 0 done, 2 refused, 1 error.
 */

export type DataKeyIo = {
  path: string;
  env: Record<string, string | undefined>;
  out: (s: string) => void;
  err: (s: string) => void;
};

class Refused extends Error {}

const USAGE = "usage: status  |  unseal [--apply]  |  rotate [--apply]";

/**
 * Other processes that have the file open. An idle server holds no lock, so SQLite cannot tell;
 * Linux can, for the processes this account may look into. Elsewhere the answer is "none known".
 */
function openedBy(path: string): number[] {
  const file = statSync(path);
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const isFile = (fd: string): boolean => {
    try {
      const s = statSync(fd);
      return s.ino === file.ino && s.dev === file.dev;
    } catch {
      return false;
    }
  };
  return list("/proc")
    .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid)
    .filter((pid) => list(`/proc/${pid}/fd`).some((fd) => isFile(`/proc/${pid}/fd/${fd}`)))
    .map(Number);
}

function newKey(env: DataKeyIo["env"]): Buffer {
  let key: Buffer | null;
  try {
    key = dataKey({ WASGEHT_DATA_KEY: env["WASGEHT_DATA_KEY_NEW"] });
  } catch (e) {
    throw new Refused((e as Error).message.replace("WASGEHT_DATA_KEY", "WASGEHT_DATA_KEY_NEW"));
  }
  if (key === null) throw new Refused("WASGEHT_DATA_KEY_NEW is not set: make one with `openssl rand -base64 32`");
  return key;
}

/** The whole command, testable: returns the exit code. */
export function dataKeyCommand(argv: string[], io: DataKeyIo): number {
  const { path, env, out } = io;
  let db: DatabaseSync | undefined;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        options: { apply: { type: "boolean", default: false } },
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      throw new Refused((e as Error).message);
    }
    const [command, ...rest] = parsed.positionals;
    const { apply } = parsed.values;
    if (rest.length > 0 || !["status", "unseal", "rotate"].includes(command ?? "")) throw new Refused(USAGE);
    if (statSync(path, { throwIfNoEntry: false }) === undefined) throw new Refused(`no database at ${path}`);

    const key = dataKey(env);
    if (command === "status") {
      db = new DatabaseSync(path, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000");
      let state: string;
      try {
        state = checkDataKey(db, key)
          ? "sealed, and WASGEHT_DATA_KEY opens it"
          : `not sealed${key === null ? "" : "; the next start with this key does it"}`;
      } catch (e) {
        state = `sealed, but ${(e as Error).message}`;
      }
      out(`${state}\n`);
      for (const [table, c] of Object.entries(countValues(db))) out(`  ${table}: ${c.sealed} sealed, ${c.plain} not\n`);
      return 0;
    }

    const to = command === "rotate" ? newKey(env) : null;
    if (apply) {
      const pids = openedBy(path);
      if (pids.length > 0) throw new Refused(`the database is open in process ${pids.join(", ")}: stop the server first`);
    }
    db = new DatabaseSync(path, { readOnly: !apply });
    db.exec("PRAGMA busy_timeout = 5000");
    if (apply) db.exec("PRAGMA secure_delete = ON");
    if (!checkDataKey(db, key)) throw new Refused("this database is not sealed");
    if (to?.equals(key!)) throw new Refused("WASGEHT_DATA_KEY_NEW is the key already in use");

    const n = to === null ? unsealAll(db, key!, apply) : rotateKey(db, key!, to, apply);
    if (!apply) {
      out(`dry run: ${n} values would be ${to === null ? "unsealed" : "sealed with the new key"}, all of them can be read\n`);
      out("stop the server, then add --apply to do it\n");
    } else if (to === null) {
      out(`${n} values unsealed. Take WASGEHT_DATA_KEY out of the settings now: a start with it seals them again.\n`);
      out("Keep the key as long as there are backups sealed with it.\n");
    } else {
      out(`${n} values sealed with the new key. Set WASGEHT_DATA_KEY to it now and take WASGEHT_DATA_KEY_NEW out.\n`);
      out("Keep the old key as long as there are backups sealed with it.\n");
    }
    return 0;
  } catch (e) {
    const busy = (e as { errcode?: number }).errcode === 5;
    if (e instanceof Refused || busy) {
      io.err(`refused: ${busy ? "the database is in use: stop the server first" : (e as Error).message}\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    db?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = dataKeyCommand(process.argv.slice(2), {
    path: DB_PATH,
    env: process.env,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}
