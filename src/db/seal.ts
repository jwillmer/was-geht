import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { Db } from "./index.ts";

/**
 * What people wrote about themselves, unreadable in the file.
 *
 * Names, e-mail addresses and notes are sealed with AES-256-GCM under `WASGEHT_DATA_KEY`, which is
 * kept with the server's settings and never in the database. Whoever gets hold of the file or of a
 * backup reads places and dates, and not whose they are. It does not protect against somebody who
 * is on the running server: there the key is in reach.
 *
 * SQL does the work, through three functions every connection gets from `installSeal`:
 *
 *   seal(x)       what to write. Different every time, so equal values cannot be told.
 *   seal_same(x)  the same text for the same value, for a column that is looked up by `=` or is
 *                 UNIQUE. Always compare the column with `seal_same(?)`.
 *   unseal(x)     what to read. A value that is not sealed comes back as it is.
 *
 * NULL stays NULL. Without a key all three hand back what they were given, so a laptop and the
 * test suite need none; a sealed value without its key is an error and never shown as text.
 */

export const SEALED = "enc1:";
const IV = 12;
const TAG = 16;

export type Sealer = { seal(text: string): string; sealSame(text: string): string; unseal(value: string): string };

/** The key from the environment, or null for none. Throws on one that cannot be meant. */
export function dataKey(env: Record<string, string | undefined> = process.env): Buffer | null {
  const raw = env["WASGEHT_DATA_KEY"]?.trim();
  if (!raw) return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("WASGEHT_DATA_KEY must be 32 random bytes in base64: make one with `openssl rand -base64 32`");
  }
  return key;
}

const part = (key: Buffer, use: string): Buffer => Buffer.from(hkdfSync("sha256", key, "", `was-geht ${use}`, 32));

export function sealer(key: Buffer | null): Sealer {
  if (key === null) {
    // Somebody may type the mark itself: kept as it is, it would be taken for a sealed value.
    const open = (text: string): string => (text.startsWith(SEALED) ? ` ${text}` : text);
    return {
      seal: open,
      sealSame: open,
      unseal: (value) => {
        if (value.startsWith(SEALED)) throw new Error("a personal value is sealed and WASGEHT_DATA_KEY is not set");
        return value;
      },
    };
  }
  // Two keys, so that a nonce drawn at random and one derived from the text can never meet.
  const random = part(key, "random");
  const same = part(key, "same");
  const nonce = part(key, "nonce");
  const close = (k: Buffer, mark: "r" | "s", iv: Buffer, text: string): string => {
    const c = createCipheriv("aes-256-gcm", k, iv);
    const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return `${SEALED}${mark}${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url")}`;
  };
  return {
    seal: (text) => close(random, "r", randomBytes(IV), text),
    sealSame: (text) => close(same, "s", createHmac("sha256", nonce).update(text, "utf8").digest().subarray(0, IV), text),
    unseal: (value) => {
      if (!value.startsWith(SEALED)) return value;
      const mark = value[SEALED.length];
      const raw = Buffer.from(value.slice(SEALED.length + 1), "base64url");
      if ((mark !== "r" && mark !== "s") || raw.length < IV + TAG) throw new Error("a sealed value is damaged");
      const d = createDecipheriv("aes-256-gcm", mark === "r" ? random : same, raw.subarray(0, IV), { authTagLength: TAG });
      d.setAuthTag(raw.subarray(IV, IV + TAG));
      try {
        return Buffer.concat([d.update(raw.subarray(IV + TAG)), d.final()]).toString("utf8");
      } catch {
        throw new Error("a personal value cannot be read: WASGEHT_DATA_KEY is not the key it was sealed with, or the value is damaged");
      }
    },
  };
}

/** Gives a connection the three functions. Call it on every connection that touches a sealed column. */
export function installSeal(db: Db, key: Buffer | null = dataKey()): void {
  const s = sealer(key);
  const text = (fn: (t: string) => string) => (v: unknown) => (v === null || v === undefined ? null : fn(String(v)));
  db.function("seal", { directOnly: true }, text(s.seal) as never);
  db.function("seal_same", { directOnly: true, deterministic: true }, text(s.sealSame) as never);
  db.function("unseal", { directOnly: true, deterministic: true }, text(s.unseal) as never);
}

/**
 * Every column that is sealed. `same` marks the ones compared by `=` or held UNIQUE. `where` limits
 * it to some rows, as SQL on the table's own columns: the pipeline's exclusions are work on the
 * places and no person's words, and a push carries them to databases with another key.
 * What is left open: which place, which day, which stars, and the ids that tie them together.
 */
export const SEALED_COLUMNS: ReadonlyArray<{ table: string; columns: readonly string[]; same?: readonly string[]; where?: string }> = [
  { table: "app_user", columns: ["email", "display_name", "picture_url"], same: ["google_sub"] },
  { table: "session", columns: ["user_agent"] },
  { table: "household", columns: ["name"] },
  { table: "person", columns: ["name", "born_year", "likes", "note"] },
  { table: "visit", columns: ["note", "kids_ages"] },
  { table: "snooze", columns: ["reason"] },
  { table: "exclusion", columns: ["note"], where: "decided_by <> 'pipeline'" },
  { table: "collection", columns: ["name"], same: ["slug"] },
  { table: "device", columns: ["name"] },
  { table: "assist_key", columns: ["name"] },
  { table: "push_subscription", columns: ["p256dh", "auth", "device_label"], same: ["endpoint"] },
];
