import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { SEALED, SEALED_COLUMNS } from "../db/seal.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { GOOGLE, openTestDb, startApp, type Instance } from "./test-server.ts";

/**
 * With `WASGEHT_DATA_KEY` set the app answers as ever, and its file holds nothing readable.
 *
 * Everything goes in through the public routes. Every text is a made-up word that occurs nowhere
 * else, so finding one in the raw bytes means a statement wrote it without `seal`.
 */
process.env["WASGEHT_DATA_KEY"] = randomBytes(32).toString("base64");

type Account = { sub: string; email: string; name: string; picture: string };
const QUIRINA: Account = {
  sub: "908172635401", email: "zilpzalp@example.org", name: "Quirina Fuchsbergle", picture: "https://example.org/quittengelee.png",
};
const WENDELIN: Account = {
  sub: "908172635402", email: "wiedehopf@example.org", name: "Wendelin Dachsgrabner", picture: "https://example.org/wacholder.png",
};
const BROWSER = "Knarzbrowser/7";

/** Google's token endpoint, for whichever account signs in next. */
let signingIn = QUIRINA;
const others = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== "https://oauth2.googleapis.com/token") return others(input, init);
  const claims = { iss: "accounts.google.com", aud: GOOGLE.GOOGLE_CLIENT_ID, exp: 4_000_000_000, email_verified: true, ...signingIn };
  return new Response(JSON.stringify({ id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` }));
};

/** The whole sign-in: the `Cookie` header it leaves the browser with. */
async function signIn(app: Instance, account: Account): Promise<string> {
  signingIn = account;
  const start = await fetch(`${app.origin}/auth/google/start?hier=1`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const back = await fetch(`${app.origin}/auth/google/callback?code=c&state=${state}`, {
    redirect: "manual",
    headers: { cookie: start.headers.getSetCookie()[0]!.split(";")[0]!, "user-agent": BROWSER },
  });
  const cookie = back.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cookie, "signed in");
  return cookie.split(";")[0]!;
}

test("with a key every personal value is answered as it was given and sealed in the file", async () => {
  const app = await startApp(GOOGLE);
  const seed = openTestDb(app.dbPath);
  for (const [id, slug] of [[9001, "eins"], [9002, "zwei"], [9003, "drei"]] as const) {
    seed.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 9.2, 'u0v9abc', 'published', 'anchor', 10, '2026-09-02', '2026-09-02')`,
    ).run(id, slug, slug, slug, 48 + id / 10_000);
  }
  seed.close();

  const as = (cookie: string) => async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${app.origin}${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  // Twice: the first sign-in makes the account, the second finds and updates it.
  await signIn(app, QUIRINA);
  const quirina = as(await signIn(app, QUIRINA));
  const me = await quirina("GET", "/auth/me");
  assert.ok([QUIRINA.email, QUIRINA.name, QUIRINA.picture].every((v) => JSON.stringify(me).includes(v)), JSON.stringify(me));

  // ---- the roster
  await quirina("POST", "/api/people", { name: "Ottokarle", role: "adult" });
  const kid = await quirina("POST", "/api/people", { name: "Vorname", role: "kid", bornYear: 2020 });
  const wanted = { name: "Hagebuttina", bornYear: 2021, likes: ["schaukelpferdchen"], note: "mag Zwetschgenmus" };
  await quirina("PATCH", `/api/people/${kid.id}`, wanted);
  const roster = await quirina("GET", "/api/people");
  const people = (roster.people ?? roster) as Array<Record<string, unknown>>;
  assert.partialDeepStrictEqual(people.find((p) => p["id"] === kid.id), { ...wanted, age: new Date().getFullYear() - 2021 });

  // ---- a visit, a snooze, a discard
  await quirina("POST", "/api/visits", { outingId: 9001, visitedOn: "2026-09-05", rating: 4, note: "Hollerkuechle gegessen" });
  await quirina("POST", "/api/outings/9002/snooze", { reason: "Schnupfennase" });
  await quirina("POST", "/api/outings/9003/discard", { reason: "too_far", note: "Reisekrankheitle" });
  const [visit] = (await quirina("GET", "/api/outings/9001")).visitLog;
  assert.equal(visit.note, "Hollerkuechle gegessen");
  assert.equal(visit.kids_ages, JSON.stringify([new Date().getFullYear() - 2021]));
  assert.ok(JSON.stringify(await quirina("GET", "/api/discarded")).includes("Reisekrankheitle"));

  // ---- lists: a name is taken once, whatever its sealed form
  const list = await quirina("POST", "/api/collections", { name: "Pfuetzenspringen" });
  const again = await fetch(`${app.origin}/api/collections`, {
    method: "POST", headers: { cookie: await signIn(app, QUIRINA), "content-type": "application/json" }, body: JSON.stringify({ name: "pfuetzenspringen" }),
  });
  assert.equal(again.status, 409);
  await quirina("PATCH", `/api/collections/${list.id}`, { name: "Drachensteigen" });
  const star = await quirina("POST", "/api/favourites", {});
  assert.deepEqual(await quirina("POST", "/api/favourites", {}), star, "the star finds its list again");

  // ---- the tablet, the assistant's key, the phone
  await quirina("POST", "/api/devices", { name: "Kuechentablettle" });
  assert.ok(JSON.stringify(await quirina("GET", "/api/devices")).includes("Kuechentablettle"));
  await quirina("POST", "/api/household/assist-keys", { name: "Plappermaul" });
  const phone = {
    endpoint: "https://fcm.googleapis.com/fcm/send/klingelstreich",
    keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  await quirina("POST", "/api/push/subscribe", { ...phone, deviceLabel: "Altes Fonle" });
  await quirina("POST", "/api/push/subscribe", { ...phone, deviceLabel: "Hosentaschenfon" });
  // The page subscribes again at every load: the same row, and the label it had stays.
  await quirina("POST", "/api/push/subscribe", phone);
  const { subscriptions } = await quirina("GET", "/api/push/subscriptions");
  assert.equal(subscriptions.length, 1);
  assert.partialDeepStrictEqual(subscriptions[0], { endpoint: phone.endpoint, ...phone.keys, device_label: "Hosentaschenfon" });

  // ---- a guest's store, and a second person who brings a household along
  const wendelin = as(await signIn(app, WENDELIN));
  await wendelin("POST", "/api/guest/import", {
    version: 1, importId: "gast-1", favourites: [9001], lists: [{ id: -1, name: "Drachensteigen", items: [9001] }],
    visits: [{ clientRef: "g1", outingId: 9001, visitedOn: "2026-09-06", note: "Maultaschenpicknick", kidsAges: [3] }],
    snoozes: [], discards: [{ outingId: 9002, reason: "too_far", note: "Kurvenstreckle" }],
    people: [{ name: "Hagebuttina", role: "kid" }, { name: "Schlehdorna", role: "kid", bornYear: 2019, note: "schläft im Tragetuch" }],
    facts: [], bookmarks: [], recent: [],
  });
  await wendelin("POST", "/api/outings/9003/snooze", { reason: "Gummistiefelwetter" });
  const { code } = await quirina("POST", "/api/household/invites", {});
  await wendelin("POST", "/api/household/join", { code, confirm: true });

  const home = await wendelin("GET", "/api/household");
  assert.equal(home.name, "Quirina");
  assert.deepEqual(home.members.map((m: { name: string }) => m.name), ["Quirina", "Wendelin"]);
  assert.deepEqual(home.assistKeys.map((k: { name: string }) => k.name), ["Plappermaul"]);
  const merged = await wendelin("GET", "/api/people");
  assert.deepEqual(
    ((merged.people ?? merged) as Array<{ name: string }>).map((p) => p.name),
    ["Ottokarle", "Hagebuttina", "Schlehdorna"],
    "the child both have is there once",
  );
  assert.deepEqual(
    ((merged.people ?? merged) as Array<{ recordedBy: string | null }>).map((p) => p.recordedBy),
    ["Quirina", "Quirina", null],
  );
  const lists = await quirina("GET", "/api/collections");
  assert.deepEqual(
    ((lists.collections ?? lists) as Array<{ name: string; slug: string }>).map((l) => [l.name, l.slug]),
    [["Favoriten", "favoriten"], ["Drachensteigen", "drachensteigen"], ["Drachensteigen (Wendelin)", "drachensteigen-wendelin"]],
  );
  const log = (await quirina("GET", "/api/outings/9001")).visitLog as Array<{ note: string; recordedBy: string | null }>;
  assert.deepEqual(log.map((v) => [v.note, v.recordedBy]), [["Maultaschenpicknick", "Wendelin"], ["Hollerkuechle gegessen", null]]);

  // ---- what is in the file
  const db = openTestDb(app.dbPath);
  for (const { table, columns, same = [] } of SEALED_COLUMNS) {
    // The rows the migrations write are sealed when the server starts, not by the app's statements.
    const own = table === "app_user" || table === "household" ? "id <> 1" : table === "person" ? "user_id <> 1" : "1";
    // A push carries the pipeline's own notes, which stay open.
    const only = table === "exclusion" ? "decided_by <> 'pipeline'" : "1";
    for (const c of [...columns, ...same]) {
      const values = (db.prepare(`SELECT ${c} AS v FROM ${table} WHERE ${c} IS NOT NULL AND ${own} AND ${only}`).all() as Array<{ v: unknown }>)
        .map((r) => String(r.v));
      assert.ok(values.length > 0, `nothing in ${table}.${c}: this test has to write it`);
      assert.deepEqual(values.filter((v) => !v.startsWith(SEALED)), [], `${table}.${c} in plain`);
    }
  }
  assert.deepEqual(
    (db.prepare("SELECT unseal(reason) AS reason FROM snooze ORDER BY outing_id").all() as Array<{ reason: string }>).map((r) => r.reason),
    ["Schnupfennase", "Gummistiefelwetter"],
    "a reason copied into the joined household is sealed once",
  );
  db.close();

  const bytes = readFileSync(app.dbPath).toString("utf8").toLowerCase();
  assert.ok(bytes.includes("too_far"), "the file is being read");
  const personal = [
    ...[QUIRINA, WENDELIN].flatMap((a) => [a.sub, a.email, a.picture, ...a.name.split(" ")]), BROWSER,
    "Ottokarle", "Hagebuttina", "schaukelpferdchen", "Zwetschgenmus", "Schlehdorna", "Tragetuch",
    "Hollerkuechle", "Maultaschenpicknick", "Schnupfennase", "Gummistiefelwetter", "Reisekrankheitle", "Kurvenstreckle",
    "Pfuetzenspringen", "Drachensteigen", "Kuechentablettle", "Plappermaul", "Altes Fonle", "Hosentaschenfon", "klingelstreich", phone.keys.p256dh, phone.keys.auth,
  ];
  assert.deepEqual(personal.filter((word) => bytes.includes(word.toLowerCase())), []);
});
