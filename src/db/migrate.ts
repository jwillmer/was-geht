import { rmSync } from "node:fs";
import { openDb, migrate, userVersion, DB_PATH } from "./index.ts";

const reset = process.argv.includes("--reset");

if (reset) {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${DB_PATH}${suffix}`, { force: true });
  }
  console.log(`dropped ${DB_PATH}`);
}

const db = openDb();
const applied = migrate(db); // openDb already migrated; this reports 0 on a warm db

const tables = db
  .prepare(
    `SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'
      ORDER BY name`,
  )
  .all() as Array<{ name: string }>;

const tagCount = (db.prepare("SELECT count(*) n FROM tag").get() as { n: number }).n;

console.log(`schema version ${userVersion(db)} (${applied} applied in this call)`);
console.log(`${tables.length} tables: ${tables.map((t) => t.name).join(", ")}`);
console.log(`${tagCount} tags seeded`);

db.close();
