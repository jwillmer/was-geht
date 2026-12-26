import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { openTestDb, PUBLIC, startApp } from "./test-server.ts";
import { writeDumps } from "../pipeline/dumps.ts";

/**
 * A place that remembers violence is not proposed to a family, by any list a program reads out. It
 * is no secret either: whoever asks for it by name gets it, with a plain word about what it is.
 */

const ORIGIN = "https://wohin.example.de";

async function setUp() {
  const app = await startApp({ ...PUBLIC, APP_ORIGIN: ORIGIN });
  const db = openTestDb(app.dbPath);
  const place = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, municipality, look_at_only, drive_minutes,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 'Hayingen', ?, 20, '2026-09-01', '2026-09-01')`,
  );
  const poi = db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, kind, name, name_norm, lat, lon, tags, geohash7, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, 'castle', 'x', 'x', 48.5, 9.2, ?, 'u0v9abc', 'ODbL-1.0', 'x', '2026-09-01', '2026-09-01')`,
  );
  const anchor = db.prepare("INSERT INTO outing_poi (outing_id, poi_id, role) VALUES (?, ?, ?)");
  const tag = db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = 'aussicht'");
  db.exec("INSERT OR IGNORE INTO tag (key, label, kind) VALUES ('aussicht', 'Aussicht', 'payoff')");
  const add = (id: number, slug: string, name: string, norm: string, tags: object, role = "anchor", memorial = 0) => {
    place.run(id, slug, name, norm, memorial);
    poi.run(id, `node/${id}`, JSON.stringify(tags));
    anchor.run(id, id, role);
    tag.run(id);
  };
  add(9001, "grafeneck", "Tötungsanstalt Grafeneck", "toetungsanstalt grafeneck", {}, "anchor", 1);
  add(9002, "ehrenhain", "Ehrenhain Hayingen", "ehrenhain hayingen", { historic: "memorial", memorial: "war_memorial" }, "anchor", 1);
  add(9003, "burg", "Burg Hayingen", "burg hayingen", { historic: "castle" });
  // Next to a playground a war memorial says nothing about the playground.
  add(9004, "spielplatz", "Spielplatz", "spielplatz", { memorial: "war_memorial" }, "supporting");
  // Renamed by hand; what it is built on still says what it is.
  add(9005, "schlossberg", "Schlossberg", "schlossberg", {}, "anchor", 1);
  db.exec("UPDATE poi SET name = 'Kriegerdenkmal Schloss' WHERE id = 9005");
  add(9006, "kz", "KZ Hayingen", "kz hayingen", {}, "anchor", 1);
  db.close();
  return app;
}

type Item = { id: number; memorial?: boolean };
const OUTINGS = [9003, 9004];
const ids = (items: Item[]) => items.map((i) => i.id).sort();

async function mcp(origin: string, name: string, args: object): Promise<{ note?: string; data: any }> {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = (await res.json()) as { result: { content: [{ text: string }] } };
  return JSON.parse(result.content[0].text);
}

test("no list for families names a memorial of violence: the app, the open API, the assistants' search, the home page", async () => {
  const app = await setUp();
  for (const path of ["/api/outings?limit=50", "/api/outings?limit=50&maxDriveMinutes=60", "/api/outings?limit=50&payoff=aussicht"]) {
    assert.deepEqual(ids(((await (await fetch(app.origin + path)).json()) as { items: Item[] }).items), OUTINGS, path);
  }
  for (const query of ["", "?tag=aussicht", "?max_drive_minutes=60", "?town=Hayingen", "?q=Hayingen", "?q=Aussicht", "?q=Burg", "?bbox=9,48,10,49"]) {
    const { data } = (await (await fetch(`${app.origin}/api/public/v1/places${query}`)).json()) as { data: { items: Item[]; total: number } };
    assert.ok(data.items.length > 0 && data.items.every((i) => OUTINGS.includes(i.id)), query);
    assert.equal(data.total, data.items.length, query);
  }
  for (const args of [{}, { tags: ["aussicht"] }, { max_drive_minutes: 60 }, { town: "Hayingen" }, { q: "Aussicht" }]) {
    assert.deepEqual(ids((await mcp(app.origin, "search_places", args)).data.items), OUTINGS, JSON.stringify(args));
  }
  const tags = (await mcp(app.origin, "list_tags", {})).data as Array<{ key: string; places: number }>;
  assert.equal(tags.find((t) => t.key === "aussicht")?.places, 2, "the count is what a search for it finds");
  assert.ok(!/grafeneck|ehrenhain/i.test(await (await fetch(app.origin)).text()));
});

test("it is not left out in silence: the lists count it, a search for places of remembrance and the site map have it", async () => {
  const app = await setUp();
  const { data } = await mcp(app.origin, "search_places", { town: "Hayingen" });
  assert.equal(data.memorials_not_listed, 4);
  assert.equal((await mcp(app.origin, "search_places", { q: "Spielplatz" })).data.memorials_not_listed, undefined);
  for (const q of ["Gedenkstätte", "Gedenkstätten Nationalsozialismus", "Euthanasie"]) {
    const found = await mcp(app.origin, "search_places", { q });
    assert.ok(ids(found.data.items).includes(9001), q);
    assert.equal(found.data.memorials_not_listed, undefined, q);
    assert.deepEqual(found.data.items.find((i: Item) => i.id === 9001).tags, [], "nothing to climb and no view");
  }
  const inApp = (await (await fetch(`${app.origin}/api/outings?q=${encodeURIComponent("Gedenkstätte")}`)).json()) as { items: Item[] };
  assert.equal(inApp.items.find((i) => i.id === 9001)?.memorial, true);
  const own = (await (await fetch(`${app.origin}/api/outings/grafeneck`)).json()) as Item;
  assert.equal(own.memorial, true, "the app's page must not call it a place for an evening for two");
  assert.match(await (await fetch(`${app.origin}/sitemap.xml`)).text(), /\/ort\/grafeneck</);
});

test("asked for by name, it is found and said to be a memorial and not an outing with small children", async () => {
  const app = await setUp();
  const said = /memorial site.*not an outing with small children/;
  type Answer = { note?: string; data: Item & { items: Item[] } };
  const api = async (path: string) => (await (await fetch(`${app.origin}/api/public/v1/places${path}`)).json()) as Answer;

  for (const q of ["Grafeneck", "Tötungsanstalt Grafeneck"]) {
    const found = await api(`?q=${encodeURIComponent(q)}`);
    assert.deepEqual(ids(found.data.items), [9001], q);
    assert.equal(found.data.items[0]!.memorial, true);
    assert.match(found.note ?? "", said);
  }
  assert.deepEqual(ids((await api("?q=Ehrenhain")).data.items), [9002], "told by its OSM element, not by its name");
  assert.ok(ids((await api("?q=KZ%20Hayingen")).data.items).includes(9006), "its town is most of its name");
  assert.deepEqual(ids((await api("?q=Schlossberg")).data.items), [9005]);
  assert.deepEqual((await api("?q=Schloss")).data.items, [], "a word for any castle does not ask for it");
  for (const key of ["9001", "grafeneck"]) {
    const one = await api(`/${key}`);
    assert.equal(one.data.memorial, true);
    assert.match(one.note ?? "", said);
  }
  assert.equal((await api("/burg")).note, undefined);

  for (const key of ["grafeneck", "Grafeneck", "Tötungsanstalt Grafeneck", "KZ Hayingen"]) {
    const one = await mcp(app.origin, "get_place", { id_or_slug: key });
    assert.match(JSON.stringify(one), said, key);
  }
  const listed = await mcp(app.origin, "search_places", { q: "Grafeneck" });
  assert.equal(listed.data.items[0].memorial, true);
  assert.match(listed.data.note, said);

  const page = await fetch(`${app.origin}/ort/grafeneck`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /Ein Ort des Gedenkens, kein Ausflug mit kleinen Kindern\./);
  assert.ok(!html.includes("TouristAttraction") && !html.includes("Weitere Ausflüge"));
});

test("the bulk download keeps them, marked", async () => {
  const app = await setUp();
  const db = openTestDb(app.dbPath);
  const dir = join(app.dir, "copy");
  const { written } = await writeDumps(db, dir);
  db.close();
  const { features } = JSON.parse(gunzipSync(readFileSync(join(dir, written.find((f) => f.kind === "places")!.name))).toString()) as {
    features: Array<{ id: number; properties: { memorial: boolean } }>;
  };
  assert.deepEqual(features.map((f) => [f.id, f.properties.memorial]).sort(), [[9001, true], [9002, true], [9003, false], [9004, false], [9005, true], [9006, true]]);
});
