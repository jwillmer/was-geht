import { createHash, randomBytes } from "node:crypto";

/**
 * One-time codes a person reads off one screen and types into another: a device's pairing code
 * (`devices.ts`) and a household invite (`core/household.ts`).
 *
 * A code is 10 Crockford base32 characters (50 bits), shown as `XXXXX-XXXXX`. Only its sha256 is
 * ever stored. Nothing here logs.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10;

export const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Ten uniformly random Crockford characters: 256 is a multiple of 32, so `& 31` has no bias. */
export function newCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let out = "";
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

export const shown = (code: string): string => `${code.slice(0, 5)}-${code.slice(5)}`;

/**
 * A code as somebody typed it, in the canonical form that was hashed, or null.
 *
 * Crockford's reading rules: case does not matter, `O` is `0`, `I` and `L` are `1`, and the
 * separator is decoration. Anything else that is not in the alphabet is not a code we issued.
 */
export function canonicalCode(typed: unknown): string | null {
  if (typeof typed !== "string" || typed.length > 32) return null;
  const s = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replaceAll("O", "0")
    .replace(/[IL]/g, "1");
  if (s.length !== CODE_LENGTH) return null;
  for (const c of s) if (!CROCKFORD.includes(c)) return null;
  return s;
}
