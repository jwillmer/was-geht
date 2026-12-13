import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  bearerFrom,
  MIN_SYNC_TOKEN_LENGTH,
  readGateFrom,
  refusalLine,
  syncGateFrom,
  tokenAccepted,
} from "./token.ts";

/**
 * The token is the only thing between the public hostname and an endpoint that can retire every
 * card in the app. These pin the three ways it is allowed to fail: unset, too short, and wrong.
 */

const GOOD = "b8f0c1d2e3a4f5061728394a5b6c7d8e9f0a1b2c"; // 40 chars, the shape `openssl rand -hex 20` gives

describe("sync token — when the endpoint exists at all", () => {
  it("is off when nothing is configured, and there is no default to fall back to", () => {
    assert.deepEqual(syncGateFrom({}), { on: false, why: "unset" });
    assert.deepEqual(syncGateFrom({ WASGEHT_SYNC_TOKEN: "" }), { on: false, why: "unset" });
    assert.deepEqual(syncGateFrom({ WASGEHT_SYNC_TOKEN: "   " }), { on: false, why: "unset" });
  });

  it("is off when the token is short enough to have been typed by a person", () => {
    const short = "x".repeat(MIN_SYNC_TOKEN_LENGTH - 1);
    assert.deepEqual(syncGateFrom({ WASGEHT_SYNC_TOKEN: short }), { on: false, why: "too-short" });
    // And on at exactly the floor, so the boundary is stated rather than implied.
    const atFloor = "x".repeat(MIN_SYNC_TOKEN_LENGTH);
    assert.deepEqual(syncGateFrom({ WASGEHT_SYNC_TOKEN: atFloor }), { on: true, token: atFloor });
  });

  it("trims, because a value pasted into an .env file carries whitespace", () => {
    assert.deepEqual(syncGateFrom({ WASGEHT_SYNC_TOKEN: ` ${GOOD}\n` }), { on: true, token: GOOD });
  });
});

describe("read token — the same rules, under its own name", () => {
  it("is off unless WASGEHT_READ_TOKEN itself is set, and never borrows the sync token", () => {
    assert.deepEqual(readGateFrom({}), { on: false, why: "unset" });
    assert.deepEqual(readGateFrom({ WASGEHT_SYNC_TOKEN: GOOD }), { on: false, why: "unset" });
    assert.deepEqual(syncGateFrom({ WASGEHT_READ_TOKEN: GOOD }), { on: false, why: "unset" });
  });

  it("is off when too short, on at the floor, and trimmed", () => {
    const short = "x".repeat(MIN_SYNC_TOKEN_LENGTH - 1);
    assert.deepEqual(readGateFrom({ WASGEHT_READ_TOKEN: short }), { on: false, why: "too-short" });
    const atFloor = "x".repeat(MIN_SYNC_TOKEN_LENGTH);
    assert.deepEqual(readGateFrom({ WASGEHT_READ_TOKEN: atFloor }), { on: true, token: atFloor });
    assert.deepEqual(readGateFrom({ WASGEHT_READ_TOKEN: ` ${GOOD}\n` }), { on: true, token: GOOD });
  });
});

describe("sync token — the comparison", () => {
  it("accepts only the exact token", () => {
    assert.equal(tokenAccepted(GOOD, GOOD), true);
  });

  it("refuses a token of the wrong length, in both directions", () => {
    // The wrong LENGTH is the case that would throw if the two buffers went into
    // timingSafeEqual unhashed, and a throw is a 500 where a 401 belongs — which is itself a
    // signal about how long the real token is.
    assert.equal(tokenAccepted(GOOD.slice(0, -1), GOOD), false);
    assert.equal(tokenAccepted(`${GOOD}0`, GOOD), false);
    assert.equal(tokenAccepted("", GOOD), false);
    assert.equal(tokenAccepted(undefined, GOOD), false);
  });

  it("refuses a token of the right length and the wrong value", () => {
    const wrong = `${GOOD.slice(0, -1)}f`;
    assert.equal(wrong.length, GOOD.length);
    assert.notEqual(wrong, GOOD);
    assert.equal(tokenAccepted(wrong, GOOD), false);

    // A prefix that is right for all but the last character must be no more accepted than one
    // that shares nothing at all.
    assert.equal(tokenAccepted("f".repeat(GOOD.length), GOOD), false);
  });
});

describe("sync token — reading it off a request", () => {
  const req = (headers: Record<string, string>) => ({ headers }) as never;

  it("takes a bearer header and nothing else", () => {
    assert.equal(bearerFrom(req({ authorization: `Bearer ${GOOD}` })), GOOD);
    assert.equal(bearerFrom(req({ authorization: `Bearer   ${GOOD}` })), GOOD);
    assert.equal(bearerFrom(req({})), undefined);
    assert.equal(bearerFrom(req({ authorization: GOOD })), undefined);
    assert.equal(bearerFrom(req({ authorization: `Basic ${GOOD}` })), undefined);
  });
});

describe("sync token — what reaches the log", () => {
  it("never echoes the presented token", () => {
    const line = refusalLine("/api/sync/rows", GOOD, "bad or missing token");
    assert.ok(!line.includes(GOOD), line);
    // The length is there on purpose: "sent nothing" and "sent the wrong thing" are different
    // bugs in a deploy script and the length is what tells them apart.
    assert.ok(line.includes("40 chars"), line);
    assert.ok(refusalLine("/api/sync/rows", undefined, "no token").includes("no bearer header"));
  });
});
