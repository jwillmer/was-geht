import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * The only thing standing between the internet and a write endpoint that can replace the corpus.
 *
 * Every other route in this app either reads, or writes one household row at a time; this one
 * can retire every card and delete every photograph in a single request. It is the most
 * dangerous surface in the project, so it is gated the way the dangerous thing deserves rather
 * than the way the rest of the app is:
 *
 *   - OFF UNLESS CONFIGURED, and off means 404, not 401. An endpoint that answers 401 tells a
 *     stranger it exists and invites them to keep guessing; a 404 says the same thing as every
 *     other path that is not a route. This mirrors `WASGEHT_AUTH=off`, which likewise makes
 *     sign-in cease to exist rather than making it optional.
 *   - NEVER A DEFAULT VALUE. There is no fallback token, no "changeme", nothing that could ship.
 *   - A MINIMUM LENGTH, because the one weak token that ever gets configured is the one somebody
 *     typed by hand at 23:00 to test something.
 *   - CONSTANT TIME. `===` on a secret leaks its prefix to anyone willing to measure, and this
 *     endpoint is reachable from the public hostname that Traefik already serves.
 */

/**
 * 32 characters, which is what `openssl rand -hex 16` or `node -e "crypto.randomUUID()"` gives
 * without trying. It is not an entropy measurement — nothing here can measure entropy — it is a
 * floor low enough that no reasonable generator trips it and high enough that a hand-typed word
 * does.
 */
export const MIN_SYNC_TOKEN_LENGTH = 32;

export type SyncGate =
  | { readonly on: false; readonly why: "unset" | "too-short" }
  | { readonly on: true; readonly token: string };

/**
 * Read the gate out of the environment.
 *
 * A token that is set but too short leaves the endpoint OFF. That is the safe direction — the
 * push fails loudly at the client with a 404 and nothing is exposed — but it is also the
 * confusing one, so `syncStartupLine` says it out loud at boot. It deliberately does NOT throw
 * the way `authFromEnv` does for a half-configured Google login: there, refusing to boot
 * protects a server that believes it is locked and is not, whereas here the failure is already
 * closed and a container that will not start is the larger harm.
 */
export function syncGateFrom(env: NodeJS.ProcessEnv): SyncGate {
  return gateFrom(env["WASGEHT_SYNC_TOKEN"]);
}

/**
 * `WASGEHT_READ_TOKEN`, under exactly the same rules: no default, the same floor, and too short
 * means off rather than a refusal to boot. It opens three read-only routes for another service
 * on the home network; `api/config.ts` owns which.
 */
export function readGateFrom(env: NodeJS.ProcessEnv): SyncGate {
  return gateFrom(env["WASGEHT_READ_TOKEN"]);
}

/**
 * `WASGEHT_ASSIST_TOKEN`, under exactly the same rules. It opens what the read token opens plus a
 * handful of household writes for the voice assistant; `api/config.ts` and `api/assist.ts` own which.
 */
export function assistGateFrom(env: NodeJS.ProcessEnv): SyncGate {
  return gateFrom(env["WASGEHT_ASSIST_TOKEN"]);
}

function gateFrom(raw: string | undefined): SyncGate {
  if (raw === undefined || raw.trim() === "") return { on: false, why: "unset" };
  const token = raw.trim();
  if (token.length < MIN_SYNC_TOKEN_LENGTH) return { on: false, why: "too-short" };
  return { on: true, token };
}

/** One line for the boot log, so the state of this endpoint is never something to guess at. */
export function syncStartupLine(gate: SyncGate): string {
  if (gate.on) return "sync: corpus push enabled at /api/sync/ (bearer token required)";
  if (gate.why === "too-short") {
    return (
      `sync: DISABLED — WASGEHT_SYNC_TOKEN is shorter than ${MIN_SYNC_TOKEN_LENGTH} characters. `
      + "The endpoint answers 404 until it is replaced with a long random one."
    );
  }
  return "sync: disabled — set WASGEHT_SYNC_TOKEN to a long random string to enable it";
}

/** `Authorization: Bearer <token>`, or undefined. Nothing else is accepted, not a query string. */
export function bearerFrom(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const m = /^Bearer[ ]+(\S+)$/.exec(header);
  return m?.[1];
}

/**
 * Constant-time comparison of what arrived against what is configured.
 *
 * `timingSafeEqual` throws on a length mismatch, which would leak the length of the real token
 * through the difference between a 500 and a 401 — so both sides are hashed first and the
 * comparison is always over 32 bytes. That also means a presented token of any length is
 * answered in the same time as a nearly-correct one.
 */
export function tokenAccepted(presented: string | undefined, expected: string): boolean {
  if (presented === undefined || presented === "") return false;
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * What goes in the log when a request is turned away.
 *
 * The presented token is never printed — not truncated, not fingerprinted. A log file is read by
 * more people and more tools than a database is, and a secret that reaches one has leaked. Its
 * LENGTH is printed, because "the deploy script sent an empty header" and "the deploy script
 * sent the wrong token" need telling apart and the length is what tells them apart.
 */
export function refusalLine(path: string, presented: string | undefined, why: string): string {
  const shape = presented === undefined ? "no bearer header" : `bearer of ${presented.length} chars`;
  return `[sync] refused ${path}: ${why} (${shape})`;
}
