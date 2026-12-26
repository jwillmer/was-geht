import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_GOOGLE_SUB, HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import {
  admit,
  allowedEmailsFrom,
  type AuthConfig,
  authFromEnv,
  beginFlow,
  type Claims,
  claimsFromIdToken,
  completeFlow,
  cookieFrom,
  deniedCookie,
  FLOW_COOKIE,
  openSession,
  publicModeFrom,
  sessionCookie,
  SignInError,
  viewerFor,
} from "./auth.ts";
import { createInvite, join as joinHousehold, leave } from "../core/household.ts";
import { createPerson } from "../core/people.ts";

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

const CLIENT = "1234.apps.googleusercontent.com";
const NOW = "2026-11-26T10:00:00.000Z";

/** A JWT with a real structure and a junk signature — nothing here verifies the signature. */
function idToken(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64(claims)}.notasignature`;
}

const good = {
  iss: "https://accounts.google.com",
  aud: CLIENT,
  sub: "11223344",
  email: "jemand@example.com",
  email_verified: true,
  name: "Jemand",
  exp: Math.floor(Date.now() / 1000) + 600,
};

test("off is the default, so a laptop with no credentials still runs", () => {
  const cfg = authFromEnv({}, "http://localhost:8735");
  assert.equal(cfg.mode, "off");
  assert.equal(cfg.clientId, "");
});

test("google mode REFUSES to start half-configured", () => {
  // The failure this guards against is a container that believes it is locked and is not.
  assert.throws(
    () => authFromEnv({ WASGEHT_AUTH: "google", APP_ORIGIN: "https://example.de" }, undefined),
    /GOOGLE_CLIENT_ID/,
  );
});

test("a typo in the mode is an error, not a silent fallback to off", () => {
  assert.throws(() => authFromEnv({ WASGEHT_AUTH: "gogle" }), /must be 'off' or 'google'/);
});

test("the redirect URI is derived, so it cannot drift from APP_ORIGIN", () => {
  const cfg = authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: CLIENT,
    GOOGLE_CLIENT_SECRET: "s",
    APP_ORIGIN: "https://wasgeht.example.de/",
    WASGEHT_ALLOWED_EMAILS: "jan@example.com",
  });
  assert.equal(cfg.redirectUri, "https://wasgeht.example.de/auth/google/callback");
  assert.equal(cfg.secureCookie, true);
});

test("a plain-http origin does not get a Secure cookie it could never send", () => {
  const cfg = authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: CLIENT,
    GOOGLE_CLIENT_SECRET: "s",
    APP_ORIGIN: "http://localhost:8735",
  });
  assert.equal(cfg.secureCookie, false);
  assert.ok(!sessionCookie(cfg, "abc").includes("Secure"));
});

test("claims are read from a well-formed token", () => {
  const c = claimsFromIdToken(idToken(good), CLIENT);
  assert.equal(c.sub, "11223344");
  assert.equal(c.email, "jemand@example.com");
  assert.equal(c.emailVerified, true);
});

test("a token minted for ANOTHER client is refused", () => {
  // Valid, Google-issued, and not ours: the classic audience-confusion mistake.
  assert.throws(
    () => claimsFromIdToken(idToken({ ...good, aud: "9999.apps.googleusercontent.com" }), CLIENT),
    /another client/,
  );
});

test("a token from another issuer is refused", () => {
  assert.throws(() => claimsFromIdToken(idToken({ ...good, iss: "evil.example" }), CLIENT), /issuer/);
});

test("an expired token is refused", () => {
  assert.throws(
    () => claimsFromIdToken(idToken({ ...good, exp: Math.floor(Date.now() / 1000) - 5 }), CLIENT),
    /expired/,
  );
});

test("an unverified address is reported as unverified, not quietly accepted", () => {
  // Google hands over unverified addresses for some account types, and an address anyone can
  // claim is not an identity. `completeFlow` turns this flag into a refusal.
  const c = claimsFromIdToken(idToken({ ...good, email_verified: false }), CLIENT);
  assert.equal(c.emailVerified, false);
});

test("one cookie is read out of many, and a suffix does not match", () => {
  assert.equal(cookieFrom("a=1; wg_session=tok3n; b=2", "wg_session"), "tok3n");
  // `my_wg_session` must not answer for `wg_session`.
  assert.equal(cookieFrom("my_wg_session=nope", "wg_session"), null);
  assert.equal(cookieFrom(undefined, "wg_session"), null);
  assert.equal(cookieFrom("wg_session=", "wg_session"), null);
});

test("a cookie that cannot be percent-decoded is refused, not thrown over", () => {
  // `%E0%A4%A` is a truncated escape, and `decodeURIComponent` raises URIError on it. Thrown
  // from here it propagates out of `viewerFor` and turns one mangled cookie into a 500 for
  // every request that carries it. It is not a token we issued, so it simply does not match.
  assert.doesNotThrow(() => cookieFrom("wg_session=%E0%A4%A", "wg_session"));
  assert.equal(cookieFrom("wg_session=%E0%A4%A", "wg_session"), "%E0%A4%A");
  assert.equal(cookieFrom("wg_session=%", "wg_session"), "%");
});

test("a junk WASGEHT_SESSION_DAYS falls back to the default in BOTH modes", () => {
  // The guard used to live only on the google path, so with auth off this produced NaN and
  // `sessionCookie` then emitted `Max-Age=NaN`.
  const off = authFromEnv({ WASGEHT_SESSION_DAYS: "abc" });
  assert.equal(off.sessionDays, 90);
  assert.doesNotMatch(sessionCookie(off, "abc"), /NaN/);

  const on = authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: CLIENT,
    GOOGLE_CLIENT_SECRET: "s",
    APP_ORIGIN: "https://wasgeht.example.de",
    WASGEHT_ALLOWED_EMAILS: "jan@example.com",
    WASGEHT_SESSION_DAYS: "0",
  });
  assert.equal(on.sessionDays, 90, "zero days is not a session, it is a bug");
});

// ── the household row, and who inherits it ────────────────────────────────────────

const claimsFor = (sub: string, email: string): Claims => ({
  sub,
  email,
  emailVerified: true,
  name: "Jan",
  picture: null,
});

test("a sign-in creates its OWN account and never claims the sentinel", () => {
  // An earlier design had the first sign-in adopt the `local:household` row, so that whatever
  // predated accounts followed whoever opened the app first. It was a one-way door — the first
  // arrival silently inherited the household and `is_owner`, a test account included — and the
  // history it was protecting turned out to be 1 visit, 1 list and 4 roster entries. Gone.
  const db = freshDb();
  const cfg = authFromEnv({});

  const before = db
    .prepare("SELECT count(*) AS n FROM person WHERE user_id = ?")
    .get(HOUSEHOLD_USER_ID) as { n: number };
  assert.equal(before.n, 4, "the roster migration 0006 seeded, sitting on the sentinel");

  const { userId } = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);

  assert.notEqual(userId, HOUSEHOLD_USER_ID, "a new row, not the sentinel");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM app_user").get() as { n: number }).n,
    2,
    "the sentinel and the new account, side by side",
  );

  const sentinel = db
    .prepare("SELECT unseal(google_sub) AS google_sub, is_owner FROM app_user WHERE id = ?")
    .get(HOUSEHOLD_USER_ID) as { google_sub: string; is_owner: number };
  assert.equal(sentinel.google_sub, HOUSEHOLD_GOOGLE_SUB, "untouched, still unclaimed");
  assert.equal(sentinel.is_owner, 1, "and it keeps the only owner flag there is");

  const row = db
    .prepare("SELECT unseal(google_sub) AS google_sub, unseal(email) AS email, is_owner FROM app_user WHERE id = ?")
    .get(userId) as { google_sub: string; email: string; is_owner: number };
  assert.equal(row.google_sub, "11223344");
  assert.equal(row.email, "jan@example.com");
  assert.equal(row.is_owner, 0, "no signed-in account curates the corpus");

  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM person WHERE user_id = ?").get(userId) as { n: number })
      .n,
    0,
    "an account starts with an empty roster: nobody else's family is handed to it",
  );
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM person WHERE user_id = ?").get(HOUSEHOLD_USER_ID) as {
      n: number;
    }).n,
    4,
    "and what was on the sentinel stays on the sentinel",
  );
});

test("every further sign-in is its own account too, with nothing shared", () => {
  const db = freshDb();
  const cfg = authFromEnv({});

  const first = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  const second = openSession(db, cfg, claimsFor("55667788", "test@example.invalid"), null);

  assert.notEqual(second.userId, first.userId);
  for (const id of [first.userId, second.userId]) {
    assert.equal(
      (db.prepare("SELECT is_owner FROM app_user WHERE id = ?").get(id) as { is_owner: number })
        .is_owner,
      0,
      "neither of them owns the corpus",
    );
  }
  // A test account is only meaningful if it cannot reach the real data, and there is now no
  // ordering in which it could have: both start with nobody on their roster.
  for (const id of [first.userId, second.userId]) {
    assert.equal(
      (db.prepare("SELECT count(*) AS n FROM person WHERE user_id = ?").get(id) as {
        n: number;
      }).n,
      0,
    );
  }
});

test("signing in again finds the same account rather than making another", () => {
  const db = freshDb();
  const cfg = authFromEnv({});

  const first = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  const again = openSession(db, cfg, claimsFor("11223344", "jan.neu@example.com"), null);

  assert.equal(again.userId, first.userId);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM app_user").get() as { n: number }).n,
    2,
    "the sentinel plus the one account, still",
  );
  assert.equal(
    (db.prepare("SELECT unseal(email) AS email FROM app_user WHERE id = ?").get(first.userId) as { email: string })
      .email,
    "jan.neu@example.com",
    "a renamed mailbox is followed, because the subject is the key",
  );
});

/** A browser's cookie jar after `beginFlow`: the header it would send back, and the state Google returns. */
const started = (cfg: AuthConfig, redirectTo: string | null = null) => {
  const { url, cookie } = beginFlow(cfg, redirectTo);
  return { state: new URL(url).searchParams.get("state")!, cookies: cookie.split(";")[0]!, setCookie: cookie };
};

/** Google's token endpoint: hands out an account for any code, and counts how often it was asked. */
function fakeGoogle(sub = "11223344", email = "jan@example.com") {
  const asked: URLSearchParams[] = [];
  const impl = (async (_url: string, init: RequestInit) => {
    asked.push(init.body as URLSearchParams);
    const claims = { iss: "https://accounts.google.com", aud: "id", exp: 4_000_000_000, sub, email, email_verified: true };
    const idToken = `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
    return new Response(JSON.stringify({ id_token: idToken }));
  }) as unknown as typeof fetch;
  return { fetch: impl, asked };
}

test("a sign-in finishes in the browser that started it, and returns to the page it came from", async () => {
  const cfg = withList(undefined, "http://localhost:8735");
  const google = fakeGoogle();
  const mine = started(cfg, "/liste/wandern");

  const { claims, redirectTo } = await completeFlow(cfg, "code", mine.state, `other=1; ${mine.cookies}`, google.fetch);
  assert.equal(claims.email, "jan@example.com");
  assert.equal(redirectTo, "/liste/wandern");
  assert.ok((google.asked[0]!.get("code_verifier") ?? "").length >= 43, "the PKCE half went along");

  assert.ok(started(cfg, `/${"a".repeat(5000)}`).setCookie.length < 4096, "a long path never outgrows the cookie");
});

test("a callback link from somebody else's sign-in signs nobody in", async () => {
  const cfg = withList(undefined, "http://localhost:8735");
  const google = fakeGoogle();
  const theirs = started(cfg);
  const mine = started(cfg);
  const [payload, mac] = mine.cookies.slice(`${FLOW_COOKIE}=`.length).split(".") as [string, string];
  const forged = Buffer.from(JSON.stringify({ state: theirs.state, verifier: "v", redirectTo: "//evil.example", expires: 4e12 }))
    .toString("base64url");

  for (const [what, cookies] of [
    ["a browser that never started one", undefined],
    ["a browser in the middle of its own", mine.cookies],
    ["a cookie this server did not sign", `${FLOW_COOKIE}=${forged}.${mac}`],
    ["a cookie without its signature", `${FLOW_COOKIE}=${payload}`],
    ["a cookie that is not one", `${FLOW_COOKIE}=...`],
    ["an empty one", `${FLOW_COOKIE}=`],
  ] as const) {
    await assert.rejects(
      completeFlow(cfg, "code", theirs.state, cookies, google.fetch),
      (err: unknown) => err instanceof SignInError && err.reason === "abgelaufen",
      what,
    );
  }
  assert.equal(google.asked.length, 0, "and Google is never asked");
});

test("a sign-in left lying for more than fifteen minutes has to be started again", async (t) => {
  const cfg = withList(undefined, "http://localhost:8735");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-09-12T10:00:00Z") });
  const mine = started(cfg);
  t.mock.timers.setTime(Date.parse("2026-09-12T10:15:01Z"));
  await assert.rejects(
    completeFlow(cfg, "code", mine.state, mine.cookies, fakeGoogle().fetch),
    (err: unknown) => err instanceof SignInError && err.reason === "abgelaufen",
  );
});

test("the sign-in cookie survives the return from Google and is seen by nothing else", () => {
  const secure = started(withList("jan@example.com")).setCookie;
  for (const attr of ["HttpOnly", "SameSite=Lax", "Path=/auth/google/callback", "Max-Age=900", "Secure"]) {
    assert.ok(secure.split("; ").includes(attr), attr);
  }
  // A Secure cookie would be dropped on a plain-http development machine.
  assert.doesNotMatch(started(withList(undefined, "http://localhost:8735")).setCookie, /Secure/);
});

test("logging out sends an immediately-expiring cookie", () => {
  const cfg = authFromEnv({});
  assert.match(sessionCookie(cfg, null), /Max-Age=0/);
});

test("the session cookie is HttpOnly and SameSite=Lax", () => {
  // Lax rather than Strict on purpose: the browser arrives on a top-level redirect FROM Google,
  // and Strict would withhold the cookie on exactly that navigation.
  const c = sessionCookie(authFromEnv({}), "abc");
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Lax/);
});

test("a new account starts with an empty roster, and signing in again neither fills nor touches it", () => {
  const db = freshDb();
  const cfg = authFromEnv({});
  const roster = (uid: number) =>
    (db.prepare(
      `SELECT unseal(name) AS name FROM person
        WHERE household_id = (SELECT household_id FROM household_member WHERE user_id = ?)
        ORDER BY id`,
    ).all(uid) as { name: string }[]).map((p) => p.name);

  const { userId } = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  assert.deepEqual(roster(userId), [], "nobody on it: the family adds its own people");

  openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  assert.deepEqual(roster(userId), [], "and a later sign-in does not fill it either");

  // A roster the household has written is its own, and sign-in leaves it exactly as it is.
  createPerson(db, userId, { name: "Anna", role: "adult" });
  createPerson(db, userId, { name: "Ben", role: "kid", bornYear: 2021 });
  openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  assert.deepEqual(roster(userId), ["Anna", "Ben"]);
});

test("leaving a household starts a new one with an empty roster, also after the next sign-in", () => {
  const db = freshDb();
  const cfg = authFromEnv({});
  const count = (uid: number) =>
    (db.prepare(
      `SELECT count(*) AS n FROM person
        WHERE household_id = (SELECT household_id FROM household_member WHERE user_id = ?)`,
    ).get(uid) as { n: number }).n;

  const anna = openSession(db, cfg, claimsFor("11223344", "anna@example.com"), null).userId;
  const ben = openSession(db, cfg, claimsFor("55667788", "ben@example.com"), null).userId;
  createPerson(db, anna, { name: "Carla", role: "kid", bornYear: 2022 });
  joinHousehold(db, ben, createInvite(db, anna, NOW).code, NOW);
  assert.equal(count(ben), 1, "Ben now shares Anna's roster");

  leave(db, ben, NOW);
  assert.equal(count(ben), 0, "the household Ben leaves to has nobody on it");
  openSession(db, cfg, claimsFor("55667788", "ben@example.com"), null);
  assert.equal(count(ben), 0, "and signing in again does not seed one");
  assert.equal(count(anna), 1, "the household Ben left keeps its roster");
});

// ---- the allowlist -------------------------------------------------------------------

const claims = (email: string, verified = true): Claims => ({
  sub: "11223344",
  email,
  emailVerified: verified,
  name: "Jan",
  picture: null,
});

const withList = (list: string | undefined, origin = "https://wohin.example"): AuthConfig =>
  authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "secret",
    APP_ORIGIN: origin,
    ...(list === undefined ? {} : { WASGEHT_ALLOWED_EMAILS: list }),
  });

/** An https origin now REQUIRES the list, so "no list" has to be tested on the laptop shape. */
const withoutList = (): AuthConfig => withList(undefined, "http://localhost:8735");

test("an unset allowlist is null, not an empty set", () => {
  // The difference is the whole safety of this feature. An empty set refuses everybody, so a
  // deployment that forgot the variable — or typed its name wrong — would lock the family out
  // of their own app with no way back in except a shell on the host.
  assert.equal(allowedEmailsFrom(undefined), null);
  assert.equal(allowedEmailsFrom(""), null);
  assert.equal(allowedEmailsFrom("   "), null);
  assert.equal(allowedEmailsFrom(",,  ,"), null, "a list of nothing is not a list of nobody");
});

test("addresses are read the way people actually type them into a .env", () => {
  const set = allowedEmailsFrom("  Erste.Person@Example.com , zweite@example.org ,");
  assert.deepEqual([...set!].sort(), ["erste.person@example.com", "zweite@example.org"]);
});

test("with no allowlist, any verified account is admitted", () => {
  const cfg = withoutList();
  assert.equal(cfg.allowedEmails, null);
  assert.doesNotThrow(() => admit(cfg, claims("wer.auch.immer@example.com")));
});

test("with an allowlist, only the addresses on it get in", () => {
  const cfg = withList("jens@example.com, celestine@example.com");

  assert.doesNotThrow(() => admit(cfg, claims("jens@example.com")));
  // Google returns the address in whatever case the account holds; the list is hand-typed.
  assert.doesNotThrow(() => admit(cfg, claims("Celestine@Example.COM")));

  assert.throws(
    () => admit(cfg, claims("fremder@example.com")),
    (err: unknown) => err instanceof SignInError && err.reason === "nicht_freigegeben",
  );
});

test("a refusal carries the address, so the page can name the account", () => {
  const cfg = withList("jens@example.com");
  try {
    admit(cfg, claims("Fremder@Example.com"));
    assert.fail("should have refused");
  } catch (err) {
    assert.ok(err instanceof SignInError);
    // As Google spelled it, not as the allowlist would have. This is shown to a person who is
    // trying to work out which of two accounts on their phone they used.
    assert.equal(err.email, "Fremder@Example.com");
    assert.equal(err.reason, "nicht_freigegeben");
  }
});

test("an unverified address is refused before the allowlist is consulted", () => {
  // Otherwise anyone who can set a Google profile address to a listed one walks in: the
  // allowlist would be checked against a string Google has not confirmed belongs to them.
  const cfg = withList("jens@example.com");
  assert.throws(
    () => admit(cfg, claims("jens@example.com", false)),
    (err: unknown) => err instanceof SignInError && err.reason === "keine_adresse",
  );
});

test("no allowlist means no address is a special case, including an empty one", () => {
  const cfg = withoutList();
  assert.throws(
    () => admit(cfg, claims("", false)),
    (err: unknown) => err instanceof SignInError && err.reason === "keine_adresse",
  );
});

test("only whole addresses match — a domain entry is not a wildcard", () => {
  // A rule that cannot tell two cases apart must decline both. "@gmail.com" as an entry has to
  // mean nothing rather than quietly meaning everyone with a gmail address.
  const cfg = withList("@gmail.com");
  assert.throws(
    () => admit(cfg, claims("irgendwer@gmail.com")),
    (err: unknown) => err instanceof SignInError && err.reason === "nicht_freigegeben",
  );
});

test("with sign-in off there is no allowlist to apply", () => {
  const cfg = authFromEnv({ WASGEHT_ALLOWED_EMAILS: "jens@example.com" });
  assert.equal(cfg.mode, "off");
  assert.equal(cfg.allowedEmails, null, "nothing to gate: no sign-in, no address");
});

test("the refused address rides in a short cookie, never in the URL", () => {
  const cfg = withList("jens@example.com");
  const header = deniedCookie(cfg, "fremder+test@example.com");

  // Readable by login.js, which is the entire point of it — so no HttpOnly, and therefore
  // nothing but the address may ever go in it.
  assert.doesNotMatch(header, /HttpOnly/i);
  assert.match(header, /^wg_abgelehnt=/);
  assert.match(header, /Path=\/login/, "never sent to any other route");
  assert.match(header, /Max-Age=120/, "long enough for the redirect, short enough to forget");
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Secure/, "the origin is https, so the cookie says so");

  // A `+` in an address is legal and is what a browser would otherwise read as a space.
  assert.ok(header.includes(encodeURIComponent("fremder+test@example.com")));

  const cleared = deniedCookie(cfg, null);
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /^wg_abgelehnt=;/, "cleared means empty, not the word null");
});

test("without TLS the cookie does not claim Secure, or a dev login could not read it", () => {
  const plain = authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "secret",
    APP_ORIGIN: "http://localhost:8735",
  });
  assert.doesNotMatch(deniedCookie(plain, "jan@example.com"), /Secure/);
});

test("an https deployment refuses to start without the list, rather than starting open", () => {
  // The failure this prevents is invisible: with no list, the only thing deciding who gets in
  // is Google's test-user list, which this process cannot read. Publish that consent screen and
  // every Google account on the internet gets an account and the corpus, with nothing in any
  // log looking wrong. A container that will not start is a failure somebody sees.
  assert.throws(
    () => withList(undefined),
    /WASGEHT_ALLOWED_EMAILS/,
    "and the message names the variable to set",
  );
});

test("http keeps the old behaviour, because a Secure cookie could not be set there anyway", () => {
  // The laptop, localhost, a plain-http box on the home wifi. Requiring the list here would
  // break every dev run to protect a sign-in that cannot complete on that origin.
  assert.doesNotThrow(() => withoutList());
  assert.equal(withoutList().allowedEmails, null);
});

test("a semicolon or a newline separates too, and does not become one entry matching nobody", () => {
  // Measured cost of getting this wrong: both family members refused, and a boot line reading
  // "1 address(es) allowed" that looks exactly like success.
  const expected = ["celestine@example.com", "jens@example.com"];
  assert.deepEqual([...allowedEmailsFrom("jens@example.com;celestine@example.com")!].sort(), expected);
  assert.deepEqual([...allowedEmailsFrom("jens@example.com\ncelestine@example.com")!].sort(), expected);
  assert.deepEqual([...allowedEmailsFrom("jens@example.com celestine@example.com")!].sort(), expected);
});

test("the separator class does not eat letters out of the addresses themselves", () => {
  // A regression that was briefly real: `[,;s]+` instead of `[,;\s]+` splits on the letter s,
  // so this address became four entries and matched nothing.
  const set = allowedEmailsFrom("erste.person@example.com");
  assert.deepEqual([...set!], ["erste.person@example.com"]);
});

test("a new account is the owner of a household of one, and the viewer carries it on every request", () => {
  const db = freshDb();
  const cfg = withoutList();
  const { cookie, userId } = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  const member = db
    .prepare("SELECT household_id, role FROM household_member WHERE user_id = ?")
    .get(userId) as { household_id: number; role: string };
  assert.equal(member.role, "owner");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM household_member WHERE household_id = ?").get(member.household_id) as { n: number }).n,
    1,
    "alone in it",
  );

  // A second sign-in does not create a second household.
  openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  assert.equal((db.prepare("SELECT count(*) AS n FROM household").get() as { n: number }).n, 2, "the sentinel's and Jan's");

  const req = { headers: { cookie: `wg_session=${cookie}` } } as unknown as Parameters<typeof viewerFor>[2];
  const viewer = viewerFor(db, cfg, req);
  assert.equal(viewer?.householdId, member.household_id);
  assert.equal(viewer?.role, "owner");

  // Read per request, never remembered: a move shows on the very next one.
  db.prepare("UPDATE household_member SET household_id = ?, role = 'member' WHERE user_id = ?")
    .run(HOUSEHOLD_USER_ID, userId);
  const moved = viewerFor(db, cfg, req);
  assert.equal(moved?.householdId, HOUSEHOLD_USER_ID);
  assert.equal(moved?.role, "member");
});

test("an account found without a household gets one at sign-in, and its session works", () => {
  const db = freshDb();
  const cfg = withoutList();
  const { userId } = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  // However it happened (a hand edit, a failed write): the membership row is gone.
  db.prepare("DELETE FROM household_member WHERE user_id = ?").run(userId);

  const { cookie } = openSession(db, cfg, claimsFor("11223344", "jan@example.com"), null);
  const req = { headers: { cookie: `wg_session=${cookie}` } } as unknown as Parameters<typeof viewerFor>[2];
  const viewer = viewerFor(db, cfg, req);
  assert.equal(viewer?.userId, userId, "signed in, not sent back to the sign-in page");
  assert.equal(viewer?.role, "owner");
});

// ---- public mode (WASGEHT_PUBLIC) ------------------------------------------

const publicCfg = (extra: Record<string, string> = {}): AuthConfig =>
  authFromEnv({
    WASGEHT_AUTH: "google",
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "secret",
    APP_ORIGIN: "https://wohin.example",
    WASGEHT_PUBLIC: "on",
    ...extra,
  });

test("public mode is off unless it says exactly 'on', and a typo stays off", () => {
  assert.equal(publicModeFrom(undefined), false);
  assert.equal(publicModeFrom(""), false);
  assert.equal(publicModeFrom("off"), false);
  assert.equal(publicModeFrom(" ON "), true);
  assert.equal(publicModeFrom("yes"), false, "not a word that opens the app to the internet");
  assert.equal(publicModeFrom("1"), false);
  assert.equal(withList("jens@example.com").publicMode, false, "unset is off");
});

test("public mode on https starts without WASGEHT_ALLOWED_EMAILS, and admits any verified account", () => {
  const cfg = publicCfg();
  assert.equal(cfg.publicMode, true);
  assert.equal(cfg.allowedEmails, null);
  assert.doesNotThrow(() => admit(cfg, claims("irgendwer@example.com")));
});

test("public mode admits anyone even when a list is set", () => {
  const cfg = publicCfg({ WASGEHT_ALLOWED_EMAILS: "jens@example.com" });
  assert.doesNotThrow(() => admit(cfg, claims("fremd@example.com")));
});

test("public mode still refuses an unverified address", () => {
  assert.throws(
    () => admit(publicCfg(), claims("fremd@example.com", false)),
    (e: unknown) => e instanceof SignInError && e.reason === "keine_adresse",
  );
});

test("public mode is ignored with sign-in off", () => {
  const cfg = authFromEnv({ WASGEHT_PUBLIC: "on" });
  assert.equal(cfg.mode, "off");
  assert.equal(cfg.publicMode, false);
});

test("in public mode a new account gets its own household of one, and nothing of the owner's", () => {
  const db = freshDb();
  const { userId } = openSession(db, publicCfg(), claimsFor("99887766", "fremd@example.com"), null);
  assert.notEqual(userId, HOUSEHOLD_USER_ID);
  const hh = db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").all(userId) as {
    household_id: number;
  }[];
  assert.equal(hh.length, 1);
  const owners = db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(HOUSEHOLD_USER_ID) as
    | { household_id: number }
    | undefined;
  assert.notEqual(hh[0]!.household_id, owners?.household_id, "not the owner household");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM household_member WHERE household_id = ?").get(hh[0]!.household_id) as {
      n: number;
    }).n,
    1,
    "a household of one",
  );
});
