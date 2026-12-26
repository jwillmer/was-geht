import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { normalizeName } from "../lib/geo.ts";
import { handlePublicMcp } from "../mcp/public.ts";
import { handlePublic } from "./public.ts";
import { installSeal } from "../db/seal.ts";

/**
 * What a program that answers a parent gets from the open data, over the HTTP API and over MCP
 * from one corpus: filters that hold or are named as not applied, unknowns that stay unknown, and
 * an empty answer that says why.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = new Date("2026-12-26T10:00:00Z");
const ORIGIN = "https://was-geht.example";

const db = new DatabaseSync(":memory:");
installSeal(db);
let server: Server;
let base = "";
let client: Client;

type Place = { slug?: string; town?: string; drive?: number | null; tags?: string[]; indoor?: number; cost?: number; summary?: string };

function place(name: string, o: Place = {}): number {
  const norm = normalizeName(name);
  const slug = o.slug ?? norm.replaceAll(" ", "-");
  const id = Number(
    db
      .prepare(
        `INSERT INTO outing (slug, name, name_norm, summary, municipality, lat, lon, geohash7, status, discovery,
                             drive_minutes, field_layers, extras, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', ?, '{}', '{}',
                 '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      )
      .run(slug, name, norm, o.summary ?? null, o.town ?? "Sonnenbühl", o.drive === undefined ? 20 : o.drive)
      .lastInsertRowid,
  );
  for (const key of o.tags ?? []) {
    const done = db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = ?").run(id, key);
    assert.equal(Number(done.changes), 1, `tag ${key}`);
  }
  if (o.indoor !== undefined || o.cost !== undefined) {
    db.prepare("INSERT INTO outing_facts (outing_id, indoor, cost_adult_cents) VALUES (?, ?, ?)").run(id, o.indoor ?? null, o.cost ?? null);
  }
  return id;
}

function event(title: string, starts: string, ends: string | null = null, allDay = 0): number {
  return Number(
    db
      .prepare(
        `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary, starts_at, ends_at,
                            all_day, lat, lon, coord_precision, drive_minutes, family_ok, first_seen_at, last_seen_at)
         VALUES ('kommone_ics', ?, 'Beuren', ?, ?, 'Für Kinder', ?, ?, ?, 48.57, 9.4, 'municipality', 25, 1,
                 '2026-12-01', '2026-12-01')`,
      )
      .run(`${title}${starts}`, title, title.toLowerCase(), starts, ends, allDay).lastInsertRowid,
  );
}

before(async () => {
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  place("Karls- und Bärenhöhle", { slug: "karls-und-baerenhoehle", tags: ["hoehle"], drive: 25, indoor: 1, cost: 450 });
  place("Nebelhöhle", { slug: "nebelhoehle", tags: ["hoehle"], drive: 18 });
  place("Fernhöhle", { slug: "fernhoehle", tags: ["hoehle"], drive: 55, indoor: 1 });
  place("Freie Höhle", { slug: "freie-hoehle", tags: ["hoehle", "klettern"], drive: 28, indoor: 0, cost: 0 });
  place("Höhle ohne Fahrzeit", { slug: "hoehle-ohne-fahrzeit", tags: ["hoehle"], drive: null });
  place("Bachspielplatz", { town: "Beuren", tags: ["spielen", "wasser"], summary: `Am Bach ${"und im Sand ".repeat(40)}` });
  place("Museum", { slug: "123", town: "Beuren", indoor: 1 });
  for (const n of [1, 2]) place("Grillplatz", { slug: `grillplatz-${n}`, tags: ["feuer"], drive: 40 + n });
  for (let i = 0; i < 30; i++) place(`Aussicht ${i}`, { slug: `aussicht-${i}`, tags: ["aussicht"], drive: 58 });

  event("Kasperletheater", "2026-12-27T14:00:00Z", "2026-12-27T15:00:00Z");
  event("Sommertheater", "2027-01-10T14:00:00", null);
  event("Bastelkurs", "2027-01-05T15:00:00+01:00");
  event("Bastelkurs", "2027-01-12T15:00:00+01:00");
  event("Kindertag", "2027-01-15T23:00:00.000Z", "2027-01-16T22:59:59.000Z", 1);
  event("Datumsexport", "2027-01-17T23:00:00Z", "2027-01-18T23:00:00Z");
  event("Laternenfest", "2027-01-20");
  event("Silvesterparty", "2026-12-31T19:00:00Z", "2026-12-31T23:00:00Z");

  server = createServer((req, res) => {
    void handlePublicMcp(req, res, { db, origin: ORIGIN, now: NOW }).then((done) => {
      if (!done) handlePublic(req, res, { db, origin: ORIGIN, dumpsDir: "/nonexistent", now: NOW });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  client = new Client({ name: "test", version: "0" });
  // The SDK's own transport, typed without `exactOptionalPropertyTypes` in mind.
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)) as Parameters<Client["connect"]>[0]);
});

after(async () => {
  await client.close();
  server.closeAllConnections();
  server.close();
  db.close();
});

async function api(path: string): Promise<any> {
  const res = await fetch(`${base}/api/public/v1${path}`);
  return { status: res.status, ...((await res.json()) as object) };
}

async function mcp(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; error: boolean; note?: string; data?: any }> {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = r.content[0]!.text;
  return { text, error: r.isError === true, ...(r.isError ? {} : JSON.parse(text)) };
}

const names = (page: { items: Array<{ name?: string; title?: string }> }) => page.items.map((i) => i.name ?? i.title);

test("an argument a tool does not have is refused by name, with the valid ones", async () => {
  for (const [tool, args, unknown, valid] of [
    ["search_places", { q: "Höhle", age: 3 }, "age", "max_drive_minutes"],
    ["search_events", { max_price: 5 }, "max_price", "town"],
    ["get_place", { id_or_slug: "nebelhoehle", lang: "de" }, "lang", "id_or_slug"],
    ["list_tags", { kind: "payoff" }, "kind", "no arguments"],
  ] as const) {
    const r = await mcp(tool, args);
    assert.equal(r.error, true, tool);
    assert.ok(r.text.includes(`"${unknown}"`) && r.text.includes(valid), r.text);
  }
});

test("the JSON API answers an unknown parameter and says that it did not filter by it", async () => {
  const r = await api("/places?q=nebel&max_drive=30&utm_source=x");
  assert.equal(r.status, 200);
  assert.deepEqual(r.ignored, ["max_drive", "utm_source"]);
  assert.equal(r.data.total, 1);
  assert.deepEqual((await api("/tags?town=Beuren")).ignored, ["town"]);
  assert.ok(!("ignored" in (await api("/places?q=nebel&tag=hoehle&max_drive_minutes=30&limit=5"))));
  const geo = (await (await fetch(`${base}/api/public/v1/events?format=geojson&age=3`)).json()) as { ignored: string[] };
  assert.deepEqual(geo.ignored, ["age"]);
});

test("drive time, several tags and indoor hold together, and what has no record is counted, not guessed", async () => {
  for (const [args, query, expected, notRecorded] of [
    [{ tags: ["hoehle"], max_drive_minutes: 30 }, "tag=hoehle&max_drive_minutes=30",
      ["Nebelhöhle", "Karls- und Bärenhöhle", "Freie Höhle"], { drive_minutes: 1 }],
    // Both tags, not either.
    [{ tags: ["spielen", "wasser"] }, "tag=spielen,wasser", ["Bachspielplatz"], undefined],
    [{ tags: ["hoehle", "klettern"] }, "tag=hoehle&tag=klettern", ["Freie Höhle"], undefined],
    // Recorded as indoors only: neither the recorded "no" nor the two nobody looked at.
    [{ tags: ["hoehle"], indoor: true }, "tag=hoehle&indoor=true", ["Karls- und Bärenhöhle", "Fernhöhle"], { indoor: 2 }],
    [{ q: "Höhle", indoor: true, max_drive_minutes: 30 }, "q=H%C3%B6hle&indoor=true&max_drive_minutes=30",
      ["Karls- und Bärenhöhle"], { indoor: 1, drive_minutes: 0 }],
  ] as const) {
    const [viaMcp, viaApi] = [(await mcp("search_places", args)).data, (await api(`/places?${query}`)).data];
    for (const page of [viaMcp, viaApi]) {
      assert.deepEqual(names(page), expected, query);
      assert.equal(page.total, expected.length, query);
      assert.deepEqual(page.not_recorded, notRecorded, query);
    }
  }
  assert.equal((await api("/places?indoor=false")).status, 400, "the data cannot tell outdoors from unknown");
});

test("a search answer is short: ten items, 25 at most, known facts only; the record has the rest", async () => {
  const page = (await mcp("search_places")).data;
  assert.equal(page.items.length, 10);
  assert.match(page.note, /unknown/);
  assert.equal((await mcp("search_places", { limit: 25 })).data.items.length, 25);
  assert.equal((await mcp("search_places", { limit: 26 })).error, true);
  assert.equal((await api("/places")).data.items.length, 39, "the API keeps its page size");

  const short = Object.fromEntries((await mcp("search_places", { tags: ["hoehle"] })).data.items.map((p: any) => [p.name, p]));
  assert.ok(!("cost" in short["Nebelhöhle"]) && !("facts" in short["Nebelhöhle"]), "unknown is left out, not shown as no");
  assert.deepEqual(short["Freie Höhle"].cost, { adult_cents: 0 });
  assert.deepEqual(short["Freie Höhle"].facts, { indoor: false });
  assert.deepEqual(short["Karls- und Bärenhöhle"].facts, { indoor: true });

  const cut = (await mcp("search_places", { q: "Bachspielplatz" })).data.items[0].summary;
  assert.ok(cut.length <= 201 && cut.endsWith("…"));
  assert.ok((await mcp("get_place", { id_or_slug: "bachspielplatz" })).data.summary.length > 201);
});

test("an unknown cost is described as unknown, and a cave comes with the advice to check it", async () => {
  const r = await mcp("get_place", { id_or_slug: "nebelhoehle" });
  assert.deepEqual(r.data.cost, { adult_cents: null, child_cents: null, note: null });
  assert.match(r.note!, /unknown, never no, free/);
  assert.match(r.note!, /check access, season and safety/);
  assert.match((await mcp("search_places", { q: "Höhle" })).data.note, /check access, season and safety/);
  assert.doesNotMatch((await mcp("search_places", { q: "Bachspielplatz" })).data.note, /Caves/);
});

test("a name leads to its record, or to the closest ones when it is not exact or not unique", async () => {
  assert.equal((await mcp("get_place", { id_or_slug: "Nebelhöhle" })).data.slug, "nebelhoehle");
  for (const [asked, first] of [
    ["Bärenhöhle", "Karls- und Bärenhöhle"],
    ["Nebelhöle", "Nebelhöhle"],
    ["Karlshöhle und Bärenhöhle", "Karls- und Bärenhöhle"],
  ] as const) {
    const { data } = await mcp("get_place", { id_or_slug: asked });
    assert.equal(data.found, false, asked);
    assert.equal(data.matches[0].name, first, asked);
    assert.ok(data.matches[0].app_url, asked);
  }
  const twins = (await mcp("get_place", { id_or_slug: "Grillplatz" })).data;
  assert.equal(twins.total, 2, "two of that name: neither is picked for the caller");
  assert.match(twins.message, /2 places are called/);
  assert.equal((await mcp("get_place", { id_or_slug: "Xylophonqwertz" })).error, true);

  assert.equal((await mcp("get_event", { id: "kasperletheater" })).data.starts_local, "2026-12-27T15:00");
  const course = (await mcp("get_event", { id: "Bastelkurs" })).data;
  assert.deepEqual(course.matches.map((e: any) => e.starts_local), ["2027-01-05T15:00", "2027-01-12T15:00"]);
  assert.equal((await mcp("get_event", { id: "Kasperle-Theater" })).data.matches[0].title, "Kasperletheater");
});

test("an everyday word finds places, and the answer says what it was read as", async () => {
  const expected = { matched: "synonym", read_as: [{ word: "regen", as: "als drinnen erfasst" }] };
  const q = "Wo kann man bei Regen hin?";
  const viaApi = await api(`/places?q=${encodeURIComponent(q)}`);
  assert.deepEqual(names(viaApi.data), ["Museum", "Karls- und Bärenhöhle", "Fernhöhle"]);
  assert.deepEqual(viaApi.data.search, expected);
  assert.deepEqual((await api(`/places?format=geojson&q=${encodeURIComponent(q)}`)).search, expected);
  const viaMcp = (await mcp("search_places", { q })).data;
  assert.deepEqual(names(viaMcp), names(viaApi.data));
  assert.deepEqual(viaMcp.search, expected);

  assert.deepEqual((await api("/places?q=Nebelh%C3%B6hle")).data.search, { matched: "name" });
  assert.ok(!("search" in (await api("/places?limit=1")).data), "no q, no remark");
});

test("a cancelled, postponed or withdrawn event is in no answer of the API or the tools", async () => {
  const day = "from=2027-01-24&to=2027-01-24";
  event("Puppenspiel findet statt", "2027-01-24T15:00:00+01:00");
  const off = {
    "Puppenspiel im Schnee": "source_cancelled = 1",
    "Puppenspiel am Fluss": "withdrawn_at = '2026-12-20T02:30:00Z'",
    "Puppenspiel entfällt": "signup = NULL",
    "Puppenspiel am See": "signup = 'Die Veranstaltung wird verschoben.'",
  };
  const ids = Object.entries(off).map(([title, set]) => {
    const id = event(title, "2027-01-24T15:00:00+01:00");
    db.prepare(`UPDATE event SET ${set} WHERE id = ?`).run(id);
    return [title, id] as const;
  });

  const list = await api(`/events?${day}`);
  assert.deepEqual([list.data.total, names(list.data)], [1, ["Puppenspiel findet statt"]]);
  const geo = await api(`/events?${day}&format=geojson`);
  assert.deepEqual(geo.features.map((f: any) => f.properties.title), ["Puppenspiel findet statt"]);
  const found = (await mcp("search_events", { q: "Puppenspiel" })).data;
  assert.deepEqual([found.total, names(found)], [1, ["Puppenspiel findet statt"]]);
  for (const [title, id] of ids) {
    assert.equal((await api(`/events/${id}`)).status, 404, title);
    assert.equal((await mcp("get_event", { id })).error, true, title);
    const closest = (await mcp("get_event", { id: title })).data;
    assert.deepEqual([closest.found, names({ items: closest.matches })], [false, ["Puppenspiel findet statt"]], title);
  }
  db.exec("DELETE FROM event WHERE title LIKE 'Puppenspiel%'");
});

test("an empty answer says why and what would find something", async () => {
  for (const [args, query, expected] of [
    [{ q: "Höhle für einen Dreijährigen bei Regen" }, "q=H%C3%B6hle+f%C3%BCr+einen+Dreij%C3%A4hrigen+bei+Regen", /"höhle" 5, "dreijährigen" 0, "regen" 3/],
    [{ tags: ["gibtsnicht"] }, "tag=gibtsnicht", /No place has the tag "gibtsnicht"\. Tags in use: .*hoehle/],
    [{ town: "Atlantis" }, "town=Atlantis", /no place in "Atlantis"/],
    [{ tags: ["hoehle"], max_drive_minutes: 5 }, "tag=hoehle&max_drive_minutes=5", /one filter is left out: max_drive_minutes 5/],
  ] as const) {
    assert.match((await mcp("search_places", args)).data.hint, expected, query);
    assert.match((await api(`/places?${query}`)).hint, expected, query);
  }
  for (const [args, query, expected] of [
    [{ town: "Reutlingen" }, "town=Reutlingen", /"Reutlingen" is not among our event sources.*left out: 8\./],
    [{ town: "Beuren", from: "2027-02-01", to: "2027-02-02" }, "town=Beuren&from=2027-02-01&to=2027-02-02", /there may still be some/],
    [{ from: "2026-05-01", to: "2026-05-02" }, "from=2026-05-01&to=2026-05-02", /over: today is 2026-12-26/],
    [{ host: "gemeinde:atlantis" }, "host=gemeinde:atlantis", /no organiser with the id "gemeinde:atlantis"/],
    [{ q: "Theater Weihnachten" }, "q=Theater+Weihnachten", /"theater" 2, "weihnachten" 0/],
  ] as const) {
    assert.match((await mcp("search_events", args)).data.hint, expected, query);
    assert.match((await api(`/events?${query}`)).hint, expected, query);
  }
  assert.ok(!("hint" in (await api("/places"))), "only on an empty list");
});

test("a Termin has its German time, a bare date where no time is known, and a link into the app", async () => {
  const items = (await api("/events")).data.items as Array<Record<string, any>>;
  const stamps = Object.fromEntries(items.map((e) => [e.title, [e.starts_local, e.ends_local]]));
  assert.deepEqual(stamps["Kasperletheater"], ["2026-12-27T15:00", "2026-12-27T16:00"]);
  assert.deepEqual(stamps["Sommertheater"], ["2027-01-10T14:00", null], "a time without a zone is Berlin's already");
  assert.deepEqual(stamps["Kindertag"], ["2027-01-16", "2027-01-16"]);
  assert.deepEqual(stamps["Datumsexport"], ["2027-01-18", "2027-01-18"], "midnight to midnight is a day, not 00:00");
  assert.deepEqual(stamps["Laternenfest"], ["2027-01-20", null]);
  assert.deepEqual(stamps["Silvesterparty"], ["2026-12-31T20:00", "2027-01-01T00:00"]);
  for (const e of items) assert.equal(e.app_url, `${ORIGIN}/termine/${e.id}`);
  assert.equal(items[0]!.drive_minutes_from_eningen, 25);
  assert.equal((await mcp("search_events")).data.today, "2026-12-26");
});

test("a place links by slug, and by id where the slug would be read as an id", async () => {
  const url = async (q: string) => (await api(`/places?q=${q}`)).data.items[0];
  assert.equal((await url("nebel")).app_url, `${ORIGIN}/ort/nebelhoehle`);
  const museum = await url("museum");
  assert.equal(museum.slug, "123");
  assert.equal(museum.app_url, `${ORIGIN}/ort/${museum.id}`);
});

test("list_tags leaves out tags no place carries; the API still lists them", async () => {
  const listed = (await mcp("list_tags")).data as Array<{ key: string; places: number }>;
  assert.ok(listed.length > 0 && listed.every((t) => t.places > 0));
  assert.ok((await api("/tags")).data.some((t: { places: number }) => t.places === 0));
});
