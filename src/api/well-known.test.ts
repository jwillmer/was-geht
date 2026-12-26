import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SERVER_INFO } from "../mcp/public.ts";
import { GOOGLE as SIGN_IN, openTestDb, PUBLIC, startApp } from "./test-server.ts";

/** What a program finds on its own, with nothing but the site's address: every signpost must lead somewhere. */

const ORIGIN = "https://wohin.example.de";
const GOOGLE = { ...SIGN_IN, WASGEHT_ALLOWED_EMAILS: "a@example.de" };
const get = (origin: string, path: string, headers: Record<string, string> = {}) =>
  fetch(origin + path, { redirect: "manual", headers });

function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const place = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, municipality, summary, look_at_only, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 'Hayingen', ?, 0, 20, '2026-09-01', '2026-09-01')`,
  );
  const poi = db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, kind, name, name_norm, lat, lon, tags, geohash7, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, 'x', 'x', 48.5, 9.2, '{}', 'u0v9abc', 'ODbL-1.0', 'x', '2026-09-01', '2026-09-01')`,
  );
  const link = db.prepare("INSERT INTO outing_poi (outing_id, poi_id, role) VALUES (?, ?, ?)");
  const add = (id: number, slug: string, name: string, norm: string, kind: string, summary: string | null) => {
    place.run(id, slug, name, norm, summary);
    poi.run(id, `node/${id}`, kind);
    link.run(id, id, "anchor");
  };
  add(1, "tiefes-loch", "Tiefes <Loch>", "tiefes loch", "cave", "Kurz.");
  add(2, "waldspielplatz", "Waldspielplatz", "waldspielplatz", "playground", "Von hier sieht man eine Höhle.");
  add(3, "grafeneck", "Tötungsanstalt Grafeneck", "toetungsanstalt grafeneck", "palace", "Hier wurden 1940 Menschen ermordet.");
  // A cave next to the playground does not make the playground one.
  link.run(2, 1, "supporting");
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at, family_ok, drive_minutes, first_seen_at, last_seen_at)
     VALUES (71, 'test', 'a', 'Testhausen', 'Laternenlauf', 't', ?, 1, 12, '2026-09-01', '2026-09-01')`,
  ).run(new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
  db.close();
}

test("every address in /llms.txt answers, with guests or without", async () => {
  for (const env of [PUBLIC, GOOGLE]) {
    const app = await startApp({ ...env, APP_ORIGIN: ORIGIN });
    seed(app.dbPath);
    const text = await (await get(app.origin, "/llms.txt")).text();
    const urls = [...text.matchAll(/\]\((https?:[^)]+)\)/g)].map((m) => m[1]!).filter((u) => u.startsWith(ORIGIN));
    assert.ok(urls.length >= 8);
    for (const url of urls) {
      const path = url.slice(ORIGIN.length);
      const status = (await get(app.origin, path)).status;
      // The downloads exist once the nightly run has written one; an MCP server takes POST only.
      assert.equal(status, path === "/mcp" ? 405 : path.endsWith("/dumps") ? 404 : 200, path);
    }
  }
});

test("the catalogues lead to the API description and the MCP server card, for anybody", async () => {
  const app = await startApp({ ...GOOGLE, APP_ORIGIN: ORIGIN });
  const api = await get(app.origin, "/.well-known/api-catalog");
  assert.equal(api.status, 200);
  assert.match(api.headers.get("content-type")!, /^application\/linkset\+json/);
  const hrefs = JSON.stringify(await api.json()).match(/https:\/\/[^"]+/g)!;
  for (const url of [`${ORIGIN}/api/public/v1/openapi.json`, `${ORIGIN}/mcp/server-card`]) assert.ok(hrefs.includes(url), url);

  const ai = (await (await get(app.origin, "/.well-known/ai-catalog.json")).json()) as { entries: Array<{ url: string }> };
  const card = await get(app.origin, ai.entries[0]!.url.slice(ORIGIN.length));
  assert.equal(card.headers.get("access-control-allow-origin"), "*");
  assert.match(card.headers.get("content-type")!, /^application\/mcp-server-card\+json/);
  const { remotes } = (await card.json()) as { remotes: Array<{ url: string }> };
  assert.equal(remotes[0]!.url, `${ORIGIN}/mcp`);
  assert.equal((await get(app.origin, "/mcp/server-card", { "if-none-match": card.headers.get("etag")! })).status, 304);

  const guess = await get(app.origin, "/openapi.json");
  assert.equal(guess.headers.get("location"), `${ORIGIN}/api/public/v1/openapi.json`);
});

test("server.json, for the MCP registry, says what the server says and keeps to the registry's limits", () => {
  const listed = JSON.parse(readFileSync(new URL("../../server.json", import.meta.url), "utf8")) as Record<string, string>;
  for (const key of ["name", "title", "version", "description"] as const) assert.equal(listed[key], SERVER_INFO[key], key);
  assert.ok(SERVER_INFO.description.length <= 100);
});

test("the pages by kind hold what a place is, not what is near it, and the memorial stands apart", async () => {
  const app = await startApp({ ...PUBLIC, APP_ORIGIN: ORIGIN });
  seed(app.dbPath);
  const page = async (path: string) => (await get(app.origin, path)).text();
  const caves = await page("/ausfluege/hoehlen");
  assert.match(caves, /href="https:\/\/wohin\.example\.de\/ort\/tiefes-loch">Tiefes &lt;Loch&gt;, Hayingen</);
  assert.ok(!caves.includes("Waldspielplatz"));
  assert.match(caves, /Zugang, Saison und Sicherheit/);
  assert.ok(!(await page("/ausfluege/spielplaetze")).includes("Grafeneck"));
  assert.match(await page("/ausfluege/orte-des-gedenkens"), /Grafeneck[^]*Menschen ermordet/);
  assert.match(await page("/ausfluege/termine"), /Laternenlauf, Testhausen/);

  const all = await page("/ausfluege");
  assert.ok(all.includes("/ausfluege/hoehlen") && !all.includes("/ausfluege/museen"), "a kind without a place has no page");
  assert.equal((await get(app.origin, "/ausfluege/museen")).status, 404);
  assert.equal((await get(app.origin, "/ausfluege/schloesser")).status, 404, "a killing centre in a castle is not a castle to visit");

  const closed = await startApp(GOOGLE);
  assert.equal((await get(closed.origin, "/ausfluege")).status, 302, "without guests it is as closed as the app");
});
