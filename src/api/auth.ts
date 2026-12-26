import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
import { DEVICE_COOKIE, deviceCookie, deviceViewer } from "./devices.ts";
import { createHouseholdOfOne } from "../core/household.ts";

/**
 * Google sign-in, and the switch that turns it off.
 *
 * ADR 0003 chose no authentication, on the grounds that one household on one wifi has nothing to
 * protect from itself. Two things changed: a second adult wants their own lists and searches, and
 * a TEST ACCOUNT should be able to poke at the app without editing the household's real record.
 *
 * WHO MAY SIGN IN IS GOOGLE'S ANSWER, NOT OURS. The OAuth consent screen is configured External /
 * Testing with each person added under Test users; anyone else is refused by Google before the
 * browser ever comes back here. There is deliberately no allowlist in `.env`: two lists answering
 * one question is how a stale copy eventually wins an argument it should not have been in.
 *
 * The 100-test-user cap is irrelevant at household scale, and the seven-day refresh-token expiry
 * that makes Testing mode painful for real integrations does not apply to us — it is waived when
 * the requested scopes are a subset of name, email and profile, which is all a login needs.
 *
 * WHY THE ID TOKEN IS NOT SIGNATURE-CHECKED. The code is exchanged by this server, directly with
 * `oauth2.googleapis.com`, over TLS. OIDC says a token fetched that way needs no separate
 * signature validation: the channel already establishes who sent it. Verifying it anyway would
 * mean fetching and caching Google's JWKS and hand-rolling RSA verification for a guarantee TLS
 * has already given. The claims are still checked — issuer, audience, expiry, `email_verified` —
 * because those say something TLS does not.
 */

/** Off by default, so `pnpm api` on a laptop keeps working exactly as it does today. */
export type AuthMode = "off" | "google";

export type AuthConfig = {
  mode: AuthMode;
  clientId: string;
  clientSecret: string;
  /** Absolute, and must match a redirect URI registered in the Google console byte for byte. */
  redirectUri: string;
  sessionDays: number;
  /** Secure cookies over TLS; a plain-http localhost dev server cannot set them. */
  secureCookie: boolean;
  /** Addresses allowed to sign in, or null when the list is unset. See `allowedEmailsFrom`. */
  allowedEmails: ReadonlySet<string> | null;
  /**
   * `WASGEHT_PUBLIC=on`: anonymous guests may read the corpus (`routes.ts`, `anon`), and any
   * verified Google account may sign up. Only ever true with sign-in on; absent means off.
   * See `publicModeFrom`.
   */
  publicMode?: boolean;
};

/**
 * Why a sign-in did not finish, in the vocabulary the login page speaks.
 *
 * The callback used to decide this by matching substrings of an Error message
 * (`why.includes("verified address")`), which meant the sentence shown to the family was
 * coupled to the exact English of a throw several functions away. Renaming a message would
 * have silently downgraded a specific screen to the generic one. The reason is now carried,
 * not inferred.
 *
 * `nicht_freigegeben` is the one that also carries an `email`: it is the only refusal where
 * the family can act on knowing WHICH account was refused — almost always the wrong one of
 * two Google accounts on the same phone.
 */
export type SignInReason = "abgelaufen" | "keine_adresse" | "nicht_freigegeben" | "fehler";

export class SignInError extends Error {
  reason: SignInReason;
  /** The verified address that was refused, when there is one. Never a guess. */
  email: string | null;

  constructor(reason: SignInReason, message: string, email: string | null = null) {
    super(message);
    this.name = "SignInError";
    this.reason = reason;
    this.email = email;
  }
}

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

/** Name, address, and the `sub` that identifies the account. Nothing else is asked for. */
const SCOPES = "openid email profile";

export const SESSION_COOKIE = "wg_session";
/** Long on purpose: being logged out on the Alb with no signal is the failure to design against. */
const DEFAULT_SESSION_DAYS = 90;
/** A round trip through Google that takes longer than this was abandoned. */
const FLOW_TTL_MINUTES = 15;

/** How stale a session row's `last_seen_at` may get before the sliding expiry writes again. */
const REFRESH_AFTER_MS = 5 * 60_000;

/**
 * Read the configuration, and refuse to half-start.
 *
 * A container that boots with `WASGEHT_AUTH=google` and no client id would serve the app wide
 * open while the operator believes it is locked. That is the one failure mode here worth being
 * loud about, so it throws rather than falling back to `off`.
 */
export function authFromEnv(env: NodeJS.ProcessEnv = process.env, appOrigin?: string): AuthConfig {
  const mode = (env["WASGEHT_AUTH"] ?? "off").trim().toLowerCase();
  if (mode !== "off" && mode !== "google") {
    throw new Error(`WASGEHT_AUTH must be 'off' or 'google', not '${mode}'`);
  }

  const origin = (env["APP_ORIGIN"] ?? appOrigin ?? "").replace(/\/+$/, "");
  // Validated once, before the branch. It used to be checked only on the `google` path, so
  // `WASGEHT_SESSION_DAYS=abc` with auth off produced NaN and `sessionCookie` then emitted
  // `Max-Age=NaN` — a cookie a browser is entitled to discard, on the path whose whole job is
  // to behave predictably.
  const asked = Number(env["WASGEHT_SESSION_DAYS"] ?? DEFAULT_SESSION_DAYS);
  const sessionDays = Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_SESSION_DAYS;

  const publicAsked = publicModeFrom(env["WASGEHT_PUBLIC"]);

  if (mode === "off") {
    if (publicAsked) {
      // With sign-in off everybody already reads AND writes as the household; a "public" switch
      // on top would suggest a guest mode that does not exist. Said, not thrown: nothing is
      // opened by ignoring it.
      console.error(
        "[auth] WASGEHT_PUBLIC=on is ignored with WASGEHT_AUTH=off: without sign-in there are no " +
          "guests, everybody is the household. Turn sign-in on for public mode.",
      );
    }
    return {
      mode, clientId: "", clientSecret: "", redirectUri: "", sessionDays, secureCookie: false,
      // Nothing to gate: with no sign-in there is no address to check one against.
      allowedEmails: null,
      publicMode: false,
    };
  }

  const clientId = (env["GOOGLE_CLIENT_ID"] ?? "").trim();
  const clientSecret = (env["GOOGLE_CLIENT_SECRET"] ?? "").trim();
  const missing = [
    clientId ? null : "GOOGLE_CLIENT_ID",
    clientSecret ? null : "GOOGLE_CLIENT_SECRET",
    origin ? null : "APP_ORIGIN",
  ].filter((m): m is string => m !== null);
  if (missing.length > 0) {
    throw new Error(
      `WASGEHT_AUTH=google needs ${missing.join(", ")}. ` +
        `Set them in .env, or set WASGEHT_AUTH=off to run without a login.`,
    );
  }

  const allowedEmails = allowedEmailsFrom(env["WASGEHT_ALLOWED_EMAILS"]);

  // A PUBLISHED DEPLOYMENT MAY NOT RUN WITHOUT THE LIST.
  //
  // `maySignIn` reads an unset list as "anyone Google admits", which is the right default on a
  // laptop and the wrong one on `https://wohin.<domain>`: it leaves the whole gate resting on
  // Google's test-user list, which is edited in a browser somewhere else and which this process
  // cannot read. The day that consent screen is published — or Google moves it out of Testing
  // on its own — every Google account on the internet completes the flow, gets an account, and
  // is handed the corpus and `/media/`. Nothing would refuse and nothing would look wrong.
  //
  // So on an https origin the variable is required, and its absence is a refusal to start
  // rather than a warning nobody reads. The container stops with this sentence in its log,
  // which is a visible failure; the alternative is an invisible one. On http — the laptop,
  // `localhost`, a plain-http box on the home wifi — nothing changes, because a Secure cookie
  // cannot be set there and the sign-in cannot complete anyway.
  //
  // To deliberately run an https deployment open to every Google test user, put the addresses
  // in. There is no override flag: a flag would be the thing somebody sets once to get past a
  // deploy and never removes.
  //
  // PUBLIC MODE IS THAT DECISION, TAKEN ON PURPOSE. `WASGEHT_PUBLIC=on` says "anyone may sign
  // up", so the list has nothing left to guard and is not required; a list that is set anyway
  // is ignored (`maySignIn`), and `serve` says so at boot. A new account still gets its own
  // empty household of one (`openSession`) and sees nobody else's data.
  if (allowedEmails === null && origin.startsWith("https://") && !publicAsked) {
    throw new Error(
      "WASGEHT_AUTH=google on an https APP_ORIGIN needs WASGEHT_ALLOWED_EMAILS: a " +
        "comma-separated list of the addresses allowed to sign in. Without it the only thing " +
        "deciding who gets in is Google's test-user list, which this app cannot see. " +
        "Set it, or set WASGEHT_AUTH=off to run without a login.",
    );
  }

  return {
    mode,
    clientId,
    clientSecret,
    redirectUri: `${origin}/auth/google/callback`,
    sessionDays,
    secureCookie: origin.startsWith("https://"),
    allowedEmails,
    publicMode: publicAsked,
  };
}

/**
 * `WASGEHT_PUBLIC`: `on` turns public mode on; unset, empty or `off` leaves it off.
 *
 * Anything else is a typo, and a typo must not open the app to the internet: it is reported as
 * an error and read as off. Not thrown — a deployment that meant "off" keeps running.
 */
export function publicModeFrom(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "on") return true;
  if (v !== "" && v !== "off") {
    console.error(`[auth] WASGEHT_PUBLIC must be 'on' or 'off', not ${JSON.stringify(v)}; reading it as off.`);
  }
  return false;
}

/**
 * Who may sign in, as a set of addresses, or null for "whoever Google lets through".
 *
 * `WASGEHT_ALLOWED_EMAILS` is a comma-separated list. Addresses are compared lowercased and
 * trimmed, because that is how people type them into a `.env` and not how Google returns
 * them; empty entries are dropped, so a trailing comma is not a rule that matches nothing.
 *
 * NULL RATHER THAN AN EMPTY SET WHEN IT IS UNSET, and the difference matters: an empty set
 * would refuse everybody, which on a deployment that forgot the variable — or typo'd its
 * name — locks the family out of their own app with no way back in but a shell on the host.
 * Unset therefore means what it meant before this existed: Google's own test-user list is
 * the gate. `serve` says which of the two is in force at boot, so "I set it and nothing
 * changed" is answerable without reading the process environment.
 *
 * ONLY EXACT ADDRESSES. Not domains, not patterns. `@gmail.com` as an entry matches nothing
 * and is not silently read as "everyone at gmail" — a rule that cannot tell two cases apart
 * must decline both, and an allowlist that quietly means more than it says is the wrong place
 * to be clever.
 */
export function allowedEmailsFrom(raw: string | undefined): ReadonlySet<string> | null {
  // Commas are what the documentation asks for, but a semicolon and a pasted-in newline are
  // what people type, and splitting on the comma alone turns either of those into ONE entry
  // that matches nobody — locking the whole household out with a boot line that reads
  // "1 address(es) allowed" and looks perfectly correct. Whitespace is a separator too, since
  // no address contains any.
  const entries = (raw ?? "")
    .split(/[,;\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);

  // A word with no @ in it is not an address, and the count alone cannot show that: the
  // addresses are deliberately never logged, so this is the only place a typo can be caught.
  // Named, so it is greppable, and NOT thrown — one bad entry should not stop the app when
  // the good ones still name the family.
  for (const entry of entries) {
    if (entry.split("@").length !== 2) {
      console.warn(
        `[auth] WASGEHT_ALLOWED_EMAILS entry ${JSON.stringify(entry)} is not an address. ` +
          "It will match nobody. Separate addresses with commas.",
      );
    }
  }
  return entries.length > 0 ? new Set(entries) : null;
}

/**
 * True when this address may sign in. An unset allowlist admits every verified account, and so
 * does public mode, whatever the list says: in public mode anyone may sign up.
 */
export const maySignIn = (cfg: AuthConfig, email: string): boolean =>
  cfg.publicMode === true || cfg.allowedEmails === null || cfg.allowedEmails.has(email.trim().toLowerCase());

/** base64url without padding, which is what both PKCE and an opaque token want. */
const b64url = (b: Buffer): string => b.toString("base64url");
const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const challengeFor = (verifier: string): string =>
  b64url(createHash("sha256").update(verifier).digest());

/** Holds one sign-in in progress, in the browser that started it. See `beginFlow`. */
export const FLOW_COOKIE = "wg_login";

/** The longest path remembered across the sign-in: a cookie holds 4 KB at most. */
const MAX_REDIRECT_LENGTH = 1_000;

type Flow = { state: string; verifier: string; redirectTo: string | null; expires: number };

/**
 * The signature on the flow cookie. Keyed off the Google client secret, so there is no further
 * setting and a restart in the middle of a sign-in does not break it.
 */
const flowMac = (cfg: AuthConfig, payload: string): Buffer =>
  createHmac("sha256", `was-geht sign-in flow\n${cfg.clientSecret}`).update(payload).digest();

/** The flow a cookie value carries, or null when this server did not write it. */
function readFlow(cfg: AuthConfig, value: string | null): Flow | null {
  const [payload, mac, ...rest] = (value ?? "").split(".");
  if (!payload || !mac || rest.length > 0) return null;
  const given = Buffer.from(mac, "base64url");
  const wanted = flowMac(cfg, payload);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Flow;
}

/**
 * The Set-Cookie for a flow, or the one that clears it (`null`).
 *
 * HttpOnly, because no script needs it. SameSite=Lax, because Google sends the browser back with
 * a top-level navigation from its own site, and Strict would withhold the cookie on exactly that
 * request. Sent to the callback only, and gone after the flow's own lifetime.
 */
export function flowCookie(cfg: AuthConfig, value: string | null): string {
  const attrs = [
    `${FLOW_COOKIE}=${value ?? ""}`,
    "Path=/auth/google/callback",
    "HttpOnly",
    "SameSite=Lax",
    value === null ? "Max-Age=0" : `Max-Age=${FLOW_TTL_MINUTES * 60}`,
  ];
  if (cfg.secureCookie) attrs.push("Secure");
  return attrs.join("; ");
}

/**
 * Where to send the browser, and the cookie that remembers the sign-in until it comes back.
 *
 * IN THE BROWSER THAT STARTED IT, NOT ON THE SERVER. The `state` used to be stored in `auth_flow`
 * and accepted from any browser. So somebody could start a sign-in with their own account, stop
 * before the callback and send that link to somebody else, who was then signed in to the sender's
 * account and would have put their own children and visits into it. Now the callback has to come
 * from the browser holding this cookie. And as `/auth/google/start` is open to everybody, the
 * table needed a ceiling, which let anybody push everybody else's sign-in out of it; with nothing
 * stored there is nothing to fill.
 *
 * The cookie is signed so that nothing but this server's own flows is accepted: neither another
 * page to land on nor a longer life. A second sign-in started in the same browser replaces the
 * first, whose callback then asks for another try. (`auth_flow` is still in the schema, unused.)
 */
export function beginFlow(cfg: AuthConfig, redirectTo: string | null): { url: string; cookie: string } {
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(32));
  const flow: Flow = {
    state,
    verifier,
    redirectTo: redirectTo !== null && redirectTo.length <= MAX_REDIRECT_LENGTH ? redirectTo : null,
    expires: Date.now() + FLOW_TTL_MINUTES * 60_000,
  };
  const payload = b64url(Buffer.from(JSON.stringify(flow), "utf8"));
  const cookie = flowCookie(cfg, `${payload}.${b64url(flowMac(cfg, payload))}`);

  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: "code",
    scope: SCOPES,
    state,
    code_challenge: challengeFor(verifier),
    code_challenge_method: "S256",
    // The app asks nothing of Google after the login, so it wants no refresh token: `online`
    // keeps us out of the offline-access consent copy and out of refresh-token expiry entirely.
    access_type: "online",
    prompt: "select_account",
  });
  return { url: `${AUTH_ENDPOINT}?${q.toString()}`, cookie };
}

export type Claims = {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
};

/** The payload of a JWT, without verifying its signature — see the note at the top of this file. */
export function claimsFromIdToken(idToken: string, clientId: string): Claims {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("id_token is not a JWT");
  const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  if (typeof payload !== "object" || payload === null) throw new Error("id_token payload is not an object");
  const c = payload as Record<string, unknown>;

  if (!ISSUERS.has(String(c["iss"]))) throw new Error(`unexpected issuer ${String(c["iss"])}`);
  // An id_token minted for a DIFFERENT client is a valid Google token and still not ours.
  if (String(c["aud"]) !== clientId) throw new Error("id_token was issued for another client");
  if (Number(c["exp"] ?? 0) * 1000 < Date.now()) throw new Error("id_token has expired");

  const sub = String(c["sub"] ?? "");
  const email = String(c["email"] ?? "");
  if (sub === "" || email === "") throw new Error("id_token carries no subject or address");
  // Google will hand over an unverified address for some account types. Treating one as an
  // identity means anyone who can claim an address can claim the person.
  const emailVerified = c["email_verified"] === true || c["email_verified"] === "true";

  return {
    sub,
    email,
    emailVerified,
    name: typeof c["name"] === "string" ? c["name"] : null,
    picture: typeof c["picture"] === "string" ? c["picture"] : null,
  };
}

/**
 * Decides whether these claims may become a session. Throws, or returns.
 *
 * Separated from `completeFlow` because that function cannot run without Google on the other
 * end of a socket, and "who is allowed in" is the rule in this file most worth having tests
 * for. Nothing here reads the database or writes anything: a refused sign-in leaves no
 * account, no session and no row behind, so this is the whole of the decision.
 */
export function admit(cfg: AuthConfig, claims: Claims): void {
  // Unverified first, because an unverified address is not an identity: checking it against the
  // allowlist would let anyone who can set a Google profile address to a listed one walk in.
  if (!claims.emailVerified) {
    throw new SignInError("keine_adresse", "that Google account has no verified address");
  }

  // THE ALLOWLIST, AND WHY IT IS HERE AND NOT ONLY IN GOOGLE'S CONSOLE. Google's test-user list
  // already limits who can complete this flow, but it is edited in a browser somewhere else,
  // it applies to the OAuth client rather than to this deployment, and nothing in this repo can
  // see it — so "who can get in" was a question the code could not answer. It can now.
  //
  // The refusal happens after a successful exchange with Google, which is unavoidable: the
  // address only exists once the id_token is in hand. Nothing is written for a refused sign-in
  // — no account, no session, no row — so the whole visible effect is the screen it produces.
  if (!maySignIn(cfg, claims.email)) {
    throw new SignInError("nicht_freigegeben", "that address is not on WASGEHT_ALLOWED_EMAILS", claims.email);
  }
}

/**
 * Exchange the one-time code, for the browser that started this sign-in and no other.
 *
 * `cookieHeader` is the callback request's own. Google accepts a code once, so a replayed callback
 * gets no second session.
 */
export async function completeFlow(
  cfg: AuthConfig,
  code: string,
  state: string,
  cookieHeader: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<{ claims: Claims; redirectTo: string | null }> {
  const flow = readFlow(cfg, cookieFrom(cookieHeader, FLOW_COOKIE));
  if (flow === null || flow.state !== state) {
    throw new SignInError("abgelaufen", "this browser did not start that sign-in, or started another since");
  }
  if (flow.expires < Date.now()) throw new SignInError("abgelaufen", "sign-in took too long");

  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: "authorization_code",
      code_verifier: flow.verifier,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new SignInError("fehler", `Google refused the code exchange (${res.status})`);
  const body = (await res.json()) as { id_token?: string };
  if (typeof body.id_token !== "string") throw new SignInError("fehler", "no id_token in the token response");

  const claims = claimsFromIdToken(body.id_token, cfg.clientId);

  admit(cfg, claims);

  return { claims, redirectTo: flow.redirectTo };
}

/**
 * Find or create the account, and open a session.
 *
 * The FIRST account to sign in becomes the owner, because everything in the database predates
 * accounts and belongs to whoever set the household up. That is a one-time claim: the partial
 * unique index makes a second owner impossible rather than merely unlikely.
 *
 * NOBODY ADOPTS ANYTHING. Whoever Google lets in gets their own account and their own empty
 * app: their lists, their visits, their roster, their answers. There is no first-sign-in
 * special case and no way for one person's arrival to change what another person owns.
 *
 * An earlier version had the first sign-in CLAIM the `local:household` sentinel row, so that
 * whatever predated accounts would follow the person who set the app up. It was argued for on
 * the grounds that `visit` cannot be rebuilt by a pipeline run — true — and that years of it
 * were at stake, which was not: measured on the real database, the sentinel held 1 visit, 1
 * list with 1 item and 4 roster entries, and no snoozes, bookmarks or subscriptions at all.
 * That is minutes of re-entry against a one-way door that silently handed the household — and
 * `is_owner` with it — to whoever happened to open the app first, a test account included.
 *
 * The sentinel therefore stays exactly what it is: the identity used when `WASGEHT_AUTH=off`,
 * on a laptop, in the test suite and for the MCP server, so there is still ONE scoped code
 * path rather than one meaning "the household" and another meaning "whoever is signed in".
 * With sign-in on, no Google account ever becomes it.
 *
 * WHICH LEAVES THE CORPUS TO THE PIPELINE. `is_owner` is now held only by that sentinel, so
 * with sign-in on no signed-in user curates what everybody sees: a discard is private to the
 * person who made it. What is published, and what is ruled out for good, arrives through
 * `pnpm pipeline push` and its `WASGEHT_SYNC_TOKEN` — a channel with no browser in it.
 */
export function openSession(
  db: Db,
  cfg: AuthConfig,
  claims: Claims,
  userAgent: string | null,
): { cookie: string; userId: number } {
  const now = nowIso();
  const existing = db.prepare("SELECT id FROM app_user WHERE google_sub = ?").get(claims.sub) as
    | { id: number }
    | undefined;

  let userId: number;
  if (existing) {
    userId = existing.id;
    db.prepare(
      `UPDATE app_user SET email = ?, display_name = ?, picture_url = ?, last_login_at = ?
        WHERE id = ?`,
    ).run(claims.email, claims.name, claims.picture, now, userId);
    // Session and device lookups join `household_member`, so an account that somehow lost its
    // row would be sent back to sign in for ever. Idempotent: a member keeps their household.
    createHouseholdOfOne(db, userId, claims.name, now);
  } else {
    // is_owner is 0 for every account this creates. The sentinel row holds the only 1, and the
    // partial unique index would refuse a second anyway.
    // The account and its household of one (0028) land together or not at all: an account
    // without a household could not write anything, since every shared insert needs one.
    userId = tx(db, () => {
      const info = db
        .prepare(
          `INSERT INTO app_user (google_sub, email, display_name, picture_url, is_owner,
                                 created_at, last_login_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(claims.sub, claims.email, claims.name, claims.picture, now, now);
      const id = Number(info.lastInsertRowid);
      createHouseholdOfOne(db, id, claims.name, now);
      return id;
    });
  }

  // A new account, and so its new household of one, starts with NOBODY on its roster. There
  // is no starter family any more: every name in one would be somebody else's child.

  const raw = b64url(randomBytes(32));
  const expires = new Date(Date.now() + cfg.sessionDays * 86_400_000).toISOString();
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sha256hex(raw), userId, now, expires, now, userAgent);
  db.prepare("DELETE FROM session WHERE expires_at < ?").run(now);

  return { cookie: raw, userId };
}

export type Viewer = {
  /**
   * A person signed in with Google, or a paired device acting as one (`src/api/devices.ts`).
   * A device browses as `userId` but only inside `routes.ts`'s allow-list; `deviceMay` decides.
   */
  kind: "user" | "device";
  /** Set only for a device: its row id, which its writes carry as `via = 'device:<id>'`. */
  deviceId: number | null;
  deviceName: string | null;
  userId: number;
  email: string;
  name: string | null;
  picture: string | null;
  /**
   * Whether this is the account that inherited the household.
   *
   * The corpus — what is published, what has been ruled out for everybody — is the owner's to
   * curate; see the discard route in `server.ts`. Everything else in the app is per account
   * and asks nobody's permission.
   */
  isOwner: boolean;

  /**
   * The household this account belongs to (0028), and its part in it. Read from
   * `household_member` inside the same query as the session or device on every request, never
   * kept in the session: a join or a removal takes effect on the next request.
   */
  householdId: number;
  role: "owner" | "member";

  /**
   * Set when this request slid the session forward, so the caller re-issues the cookie.
   *
   * The database row and the BROWSER have to agree about the expiry, and only the row was
   * being moved. `Max-Age` is fixed at sign-in, so the phone discarded its cookie exactly
   * `sessionDays` after the login however heavily it had been used — the very thing sliding
   * expiry exists to prevent, and the DB row was then left behind as garbage the sweep could
   * not see. Re-issued on the same schedule as the UPDATE, not on every request.
   */
  renewed: boolean;
};

/**
 * Who is asking.
 *
 * With auth off this returns null and every caller carries on as before — that is what keeps
 * local development identical to today rather than a second code path pretending to be a user.
 */
export function viewerFor(db: Db, cfg: AuthConfig, req: IncomingMessage): Viewer | null {
  if (cfg.mode === "off") return null;
  // A user's own session wins over a device cookie on the same browser.
  return sessionViewer(db, cfg, req) ?? deviceCookieViewer(db, cfg, req);
}

/**
 * The paired device behind a `wg_device` cookie, acting as its user.
 *
 * No address and never the owner: a tablet on the wall is not told whose Google account it
 * browses as, and curating the corpus is not something a device can do (`routes.ts` refuses
 * those routes anyway; this is the second lock).
 */
function deviceCookieViewer(db: Db, cfg: AuthConfig, req: IncomingMessage): Viewer | null {
  const raw = cookieFrom(req.headers["cookie"], DEVICE_COOKIE);
  if (raw === null) return null;
  const device = deviceViewer(db, raw, new Date(), (email) => maySignIn(cfg, email));
  if (device === null) return null;
  return {
    kind: "device",
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    userId: device.userId,
    email: "",
    name: device.userName,
    picture: null,
    isOwner: false,
    householdId: device.householdId,
    role: device.role,
    renewed: device.renewed,
  };
}

function sessionViewer(db: Db, cfg: AuthConfig, req: IncomingMessage): Viewer | null {
  const raw = cookieFrom(req.headers["cookie"], SESSION_COOKIE);
  if (raw === null) return null;

  const row = db
    .prepare(
      `SELECT s.user_id, s.expires_at, s.last_seen_at, u.email, u.display_name, u.picture_url,
              u.is_owner, m.household_id, m.role
         FROM session s JOIN app_user u ON u.id = s.user_id
         JOIN household_member m ON m.user_id = s.user_id
        WHERE s.token = ?`,
    )
    .get(sha256hex(raw)) as
    | {
        user_id: number;
        expires_at: string;
        last_seen_at: string;
        email: string;
        display_name: string | null;
        picture_url: string | null;
        is_owner: number;
        household_id: number;
        role: "owner" | "member";
      }
    | undefined;
  if (row === undefined) return null;
  // Taken off the allowed list since signing in: the session stops opening anything at once,
  // compared exactly as at sign-in. The row stays; it expires on its own.
  if (!maySignIn(cfg, row.email)) return null;

  const now = nowIso();
  if (row.expires_at < now) {
    db.prepare("DELETE FROM session WHERE token = ?").run(sha256hex(raw));
    return null;
  }
  /**
   * Sliding expiry: a phone used every weekend never reaches the ninetieth day.
   *
   * Written at most once every few minutes, not on every request. This runs for EVERY request
   * now that there is a gate — the stylesheet, each font, each photograph — and one UPDATE per
   * asset is real write amplification on a rollback-journal database living on a Docker bind
   * mount. Nothing depends on the precision: the window is ninety days, and being a few
   * minutes stale inside it cannot change any answer.
   */
  const renewed = row.last_seen_at < new Date(Date.now() - REFRESH_AFTER_MS).toISOString();
  if (renewed) {
    db.prepare("UPDATE session SET last_seen_at = ?, expires_at = ? WHERE token = ?").run(
      now,
      new Date(Date.now() + cfg.sessionDays * 86_400_000).toISOString(),
      sha256hex(raw),
    );
  }
  return {
    kind: "user",
    deviceId: null,
    deviceName: null,
    userId: row.user_id,
    email: row.email,
    name: row.display_name,
    picture: row.picture_url,
    isOwner: row.is_owner === 1,
    householdId: row.household_id,
    role: row.role,
    renewed,
  };
}

/**
 * The Set-Cookie that puts the browser back in step with the row `viewerFor` just slid.
 *
 * Reads the token out of the request rather than taking it as an argument, so no caller has to
 * hold a live session token to do the right thing.
 */
export function renewedCookie(cfg: AuthConfig, req: IncomingMessage, kind: Viewer["kind"] = "user"): string | null {
  if (kind === "device") {
    const raw = cookieFrom(req.headers["cookie"], DEVICE_COOKIE);
    return raw === null ? null : deviceCookie(raw);
  }
  const raw = cookieFrom(req.headers["cookie"], SESSION_COOKIE);
  return raw === null ? null : sessionCookie(cfg, raw);
}

export function endSession(db: Db, req: IncomingMessage): void {
  const raw = cookieFrom(req.headers["cookie"], SESSION_COOKIE);
  if (raw !== null) db.prepare("DELETE FROM session WHERE token = ?").run(sha256hex(raw));
}

/**
 * One cookie out of a header, without a parser dependency and without matching a suffix.
 *
 * THE DECODE IS A COURTESY AND MUST NOT THROW. Our own token is base64url and never needs
 * decoding, but `decodeURIComponent` raises URIError on a truncated escape — `%E0%A4%A` is
 * enough — and an exception here propagates out of `viewerFor` and turns a request carrying
 * one mangled cookie into a 500 for the whole page. A value that will not decode is simply
 * not a value we issued, so the raw text is handed back and the session lookup then fails to
 * find it, which is the correct outcome by a route that cannot take the server down.
 */
export function cookieFrom(header: string | undefined, name: string): string | null {
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (value === "") return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export function sessionCookie(cfg: AuthConfig, value: string | null): string {
  const attrs = [
    `${SESSION_COOKIE}=${value ?? ""}`,
    "Path=/",
    "HttpOnly",
    // Lax rather than Strict: the browser arrives here on a top-level redirect FROM Google, and
    // Strict would withhold the cookie on exactly that navigation.
    "SameSite=Lax",
    value === null ? "Max-Age=0" : `Max-Age=${cfg.sessionDays * 86_400}`,
  ];
  if (cfg.secureCookie) attrs.push("Secure");
  return attrs.join("; ");
}

/** Read by login.js, so NOT HttpOnly — the one cookie here a script is meant to see. */
export const DENIED_COOKIE = "wg_abgelehnt";

/**
 * Hands the login page the address that was just refused, and nothing else.
 *
 * Deliberately not a query parameter. The denied screen has to name the account or it cannot
 * be acted on, but `/login?adresse=…` puts a family member's address in the browser history,
 * in every access log between here and the phone, and in the Referer of anything that page
 * loads afterwards. A cookie is read once and gone.
 *
 * Two minutes and `Path=/login`: long enough to survive the redirect, short enough that a
 * phone left on the login screen is not still carrying it, and never sent to any other route.
 * `login.js` expires it as soon as it has read it, so the normal lifetime is milliseconds.
 */
export function deniedCookie(cfg: AuthConfig, email: string | null): string {
  const attrs = [
    `${DENIED_COOKIE}=${email === null ? "" : encodeURIComponent(email)}`,
    "Path=/login",
    "SameSite=Lax",
    email === null ? "Max-Age=0" : "Max-Age=120",
  ];
  if (cfg.secureCookie) attrs.push("Secure");
  return attrs.join("; ");
}

export function redirect(res: ServerResponse, to: string, cookie?: string | string[]): void {
  const headers: Record<string, string | string[]> = { location: to };
  if (cookie !== undefined) headers["set-cookie"] = cookie;
  res.writeHead(302, headers);
  res.end();
}
