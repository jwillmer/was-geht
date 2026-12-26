import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistKey } from "../core/household.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE } from "./devices.ts";
import {
  ASSIST_TOKEN, bearer, deviceCookieFor, GOOGLE, openTestDb, PUBLIC, READ_TOKEN, sessionCookieFor, startApp,
} from "./test-server.ts";

/**
 * WHO MAY DO WHAT, in one table: every kind of caller against one route of every class, with
 * sign-in off, on, and on with guests let in.
 *
 * The order of the checks in `route` IS the security model, so this pins the outcome rather than
 * the order. A cell is the status, then `reason` when the answer names one, or where a redirect
 * goes. A changed cell is a decision about who may do what; it is never "just a refactoring".
 */

const CALLERS = ["nobody", "person", "device", "read", "assist", "key", "deadSession", "deadDevice", "wrongBearer"] as const;
type Caller = (typeof CALLERS)[number];

const ROUTES: ReadonlyArray<readonly [name: string, method: string, path: string]> = [
  ["a page", "GET", "/heute"],
  ["an app module", "GET", "/js/app.js"],
  ["a public asset", "GET", "/app.css"],
  ["the sign-in page", "GET", "/login"],
  ["a legal page", "GET", "/impressum"],
  ["the pairing page", "GET", "/koppeln"],
  ["health", "GET", "/healthz"],
  ["a picture", "GET", "/media/abcdef12-480.webp"],
  ["the map", "GET", "/tiles/region.pmtiles"],
  ["the open data", "GET", "/api/public/v1/places"],
  ["the corpus push", "POST", "/api/sync/hello"],
  ["who am I", "GET", "/auth/me"],
  ["sign-in start", "GET", "/auth/google/start?hier=1"],
  ["sign out by link", "GET", "/auth/logout"],
  ["corpus, tokens too", "GET", "/api/events"],
  ["corpus, no tokens", "GET", "/api/meta"],
  ["household read", "GET", "/api/people"],
  ["person's read", "GET", "/api/discarded"],
  ["person-only screen", "GET", "/api/household"],
  ["device write", "POST", "/api/favourites"],
  ["person's write", "POST", "/api/outings/unsnooze-all"],
  ["person's change", "PATCH", "/api/people/999"],
  ["person's delete", "DELETE", "/api/people/999"],
  ["a visit taken back", "DELETE", "/api/visits/999"],
  ["a list renamed", "PATCH", "/api/collections/999"],
  ["a list deleted", "DELETE", "/api/collections/999"],
  ["devices", "DELETE", "/api/devices/999"],
  ["photo review", "GET", "/api/photos/pending"],
  ["guest import", "POST", "/api/guest/import"],
  ["assistant's write", "POST", "/api/assist/unsnooze"],
  ["unknown API", "GET", "/api/gibt-es-nicht"],
];

/**
 * One column per caller, in the order of `CALLERS`:
 * nobody | person | device | read token | assist token | household key | dead session | dead device | wrong bearer.
 */
const MODES: ReadonlyArray<{ mode: string; env: Record<string, string>; expected: Record<string, string> }> = [
  {
    mode: "sign-in off",
    env: { WASGEHT_AUTH: "off" },
    expected: {
      "a page": "all 200",
      "an app module": "all 200",
      "a public asset": "all 200",
      "the sign-in page": "all 200",
      "a legal page": "all 200",
      "the pairing page": "all 200",
      "health": "all 200",
      "a picture": "all 404",
      "the map": "all 200",
      "the open data": "all 200",
      "the corpus push": "all 404",
      "who am I": "all 200",
      "sign-in start": "all 404",
      "sign out by link": "all 405",
      "corpus, tokens too": "all 200",
      "corpus, no tokens": "all 200",
      "household read": "all 200",
      "person's read": "all 200",
      "person-only screen": "all 403 user",
      "device write": "all 200",
      "person's write": "all 200",
      "person's change": "all 404",
      "person's delete": "all 404",
      "a visit taken back": "all 404",
      "a list renamed": "all 400",
      "a list deleted": "all 404",
      "devices": "all 403",
      "photo review": "all 200",
      "guest import": "all 403 user",
      "assistant's write": "404 | 404 | 404 | 401 | 400 | 401 | 404 | 404 | 401",
      "unknown API": "all 404",
    },
  },
  {
    mode: "sign-in on",
    env: GOOGLE,
    expected: {
      "a page": "302 /login | 200 | 200 | 302 /login | 302 /login | 302 /login | 302 /login | 302 /koppeln | 302 /login",
      "an app module": "302 /login | 200 | 200 | 302 /login | 302 /login | 302 /login | 302 /login | 302 /koppeln | 302 /login",
      "a public asset": "all 200",
      "the sign-in page": "all 200",
      "a legal page": "all 200",
      "the pairing page": "all 200",
      "health": "all 200",
      "a picture": "401 | 404 | 404 | 401 | 401 | 401 | 401 | 401 | 401",
      "the map": "401 | 200 | 200 | 401 | 401 | 401 | 401 | 401 | 401",
      "the open data": "all 200",
      "the corpus push": "all 404",
      "who am I": "all 200",
      "sign-in start": "302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 403 | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth",
      "sign out by link": "405 | 405 | 403 | 405 | 405 | 405 | 405 | 405 | 405",
      "corpus, tokens too": "401 | 200 | 200 | 200 | 200 | 200 | 401 | 401 | 401",
      "corpus, no tokens": "401 | 200 | 200 | 401 | 401 | 401 | 401 | 401 | 401",
      "household read": "401 | 200 | 200 | 401 | 401 | 401 | 401 | 401 | 401",
      "person's read": "401 | 200 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "person-only screen": "401 | 200 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "device write": "401 | 200 | 200 | 401 | 401 | 401 | 401 | 401 | 401",
      "person's write": "401 | 200 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "person's change": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "person's delete": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "a visit taken back": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "a list renamed": "401 | 400 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "a list deleted": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "devices": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "photo review": "401 | 200 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "guest import": "401 | 400 version | 403 | 401 | 401 | 401 | 401 | 401 | 401",
      "assistant's write": "401 | 404 | 403 | 401 | 403 | 400 | 401 | 401 | 401",
      "unknown API": "401 | 404 | 403 | 401 | 401 | 401 | 401 | 401 | 401",
    },
  },
  {
    mode: "guests let in",
    env: PUBLIC,
    expected: {
      "a page": "200 | 200 | 200 | 302 /login | 302 /login | 302 /login | 200 | 302 /koppeln | 302 /login",
      "an app module": "200 | 200 | 200 | 302 /login | 302 /login | 302 /login | 200 | 302 /koppeln | 302 /login",
      "a public asset": "all 200",
      "the sign-in page": "all 200",
      "a legal page": "all 200",
      "the pairing page": "all 200",
      "health": "all 200",
      "a picture": "404 | 404 | 404 | 401 | 401 | 401 | 404 | 401 | 401",
      "the map": "200 | 200 | 200 | 401 | 401 | 401 | 200 | 401 | 401",
      "the open data": "all 200",
      "the corpus push": "all 404",
      "who am I": "all 200",
      "sign-in start": "302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 403 | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth | 302 /o/oauth2/v2/auth",
      "sign out by link": "405 | 405 | 403 | 405 | 405 | 405 | 405 | 405 | 405",
      "corpus, tokens too": "200 | 200 | 200 | 200 | 200 | 200 | 200 | 401 | 401",
      "corpus, no tokens": "200 | 200 | 200 | 401 | 401 | 401 | 200 | 401 | 401",
      "household read": "401 guest | 200 | 200 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "person's read": "401 guest | 200 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "person-only screen": "401 guest | 200 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "device write": "401 guest | 200 | 200 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "person's write": "401 guest | 200 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "person's change": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "person's delete": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "a visit taken back": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "a list renamed": "401 guest | 400 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "a list deleted": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "devices": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "photo review": "401 guest | 200 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "guest import": "401 guest | 400 version | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
      "assistant's write": "401 guest | 404 | 403 | 401 | 403 | 400 | 401 guest | 401 | 401",
      "unknown API": "401 guest | 404 | 403 | 401 | 401 | 401 | 401 guest | 401 | 401",
    },
  },
];

for (const { mode, env, expected } of MODES) {
  test(`who may do what: ${mode}`, async () => {
    const app = await startApp({ ...env, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN, WASGEHT_PHOTO_UPLOADS: "on" });
    mkdirSync(join(app.dir, "tiles"), { recursive: true });
    writeFileSync(join(app.dir, "tiles", "region.pmtiles"), Buffer.concat([Buffer.from("PMTiles"), Buffer.alloc(57, 3)]));
    const db = openTestDb(app.dbPath);
    const made = createAssistKey(db, 1, "Küche", new Date().toISOString());
    db.close();

    const headers: Record<Caller, Record<string, string>> = {
      nobody: {},
      person: { cookie: sessionCookieFor(app.dbPath) },
      device: { cookie: deviceCookieFor(app.dbPath) },
      read: bearer(READ_TOKEN),
      assist: bearer(ASSIST_TOKEN),
      key: bearer(made.key),
      deadSession: { cookie: `${SESSION_COOKIE}=nothing-answers-to-this` },
      deadDevice: { cookie: `${DEVICE_COOKIE}=nothing-answers-to-this` },
      wrongBearer: bearer("9".repeat(64)),
    };

    const actual: Record<string, string> = {};
    for (const [name, method, path] of ROUTES) {
      const cells: string[] = [];
      for (const caller of CALLERS) {
        const res = await fetch(`${app.origin}${path}`, {
          method,
          redirect: "manual",
          headers: {
            accept: path === "/heute" ? "text/html" : "*/*",
            ...(method === "GET" ? {} : { "content-type": "application/json" }),
            ...headers[caller],
          },
          ...(method === "GET" ? {} : { body: "{}" }),
        });
        const text = await res.text();
        const goes = res.headers.get("location");
        const reason = /"reason":"([a-z_-]+)"/.exec(text)?.[1];
        cells.push([res.status, goes ? new URL(goes, app.origin).pathname : undefined, reason].filter((v) => v !== undefined).join(" "));
      }
      // The same answer for everybody reads as one cell.
      actual[name] = new Set(cells).size === 1 ? `all ${cells[0]}` : cells.join(" | ");
    }
    assert.deepEqual(actual, expected);
  });
}
