import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { robotsAllows } from "../pipeline/stages/harvest-events.ts";
import { GOOGLE, openTestDb, PUBLIC, startApp } from "./test-server.ts";

/** What a search engine or an assistant finds by itself: site map, robots.txt, /llms.txt, the home page without scripts. */

const KI = fileURLToPath(new URL("../../public/ki.html", import.meta.url));
const ORIGIN = "https://wohin.example.de";
const dayIn = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const place = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, municipality, created_at, updated_at)
     VALUES (?, ?, ?, 'x', 48.5, 9.2, 'u0v9abc', ?, 'anchor', 'Testhausen', '2026-09-01', '2026-09-01')`,
  );
  place.run(9001, "wasserfall", "Wasser<fall>", "published");
  place.run(9002, "verworfen", "Verworfen", "rejected");
  place.run(9003, "mit & zeichen", "Mit Zeichen", "published");
  const event = db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at, family_ok, drive_minutes,
                        first_seen_at, last_seen_at, source_cancelled)
     VALUES (?, 'test', ?, 'Testhausen', ?, 't', ?, ?, 12, '2026-09-01', '2026-09-01', ?)`,
  );
  event.run(71, "a", "Laternenlauf", dayIn(5), 1, 0);
  event.run(72, "b", "Abgesagt", dayIn(5), 1, 1);
  event.run(73, "c", "Vorbei", dayIn(-5), 1, 0);
  event.run(74, "d", "Weinprobe", dayIn(5), 0, 0);
  db.close();
}

test("the site map lists every page there is, and every address in it answers", async () => {
  const app = await startApp({ ...PUBLIC, APP_ORIGIN: ORIGIN });
  seed(app.dbPath);
  const res = await fetch(`${app.origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /^application\/xml/);
  const urls = [...(await res.text()).matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!);
  assert.deepEqual(urls, ["/", "/daten", ...(existsSync(KI) ? ["/ki"] : []), "/ausfluege", "/ausfluege/termine", "/ort/wasserfall", "/ort/9003", "/termine/71"].map((p) => ORIGIN + p));
  for (const url of urls) {
    assert.equal((await fetch(url.replace(ORIGIN, app.origin))).status, 200, url);
  }
  const robots = await (await fetch(`${app.origin}/robots.txt`)).text();
  assert.match(robots, new RegExp(`^Sitemap: ${ORIGIN}/sitemap\\.xml$`, "m"));
  for (const path of ["/", "/ort/wasserfall", "/termine/71", "/api/public/v1/places"]) assert.ok(robotsAllows(robots, path), path);
  assert.ok(!robotsAllows(robots, "/api/people"));
});

test("the home page can be read without scripts, and leads on", async () => {
  const app = await startApp({ ...PUBLIC, APP_ORIGIN: ORIGIN });
  seed(app.dbPath);
  const html = await (await fetch(`${app.origin}/`)).text();
  const text = /<noscript>([^]*?)<\/noscript>/.exec(html)![1]!;
  assert.match(text, /href="https:\/\/wohin\.example\.de\/ort\/wasserfall">Wasser&lt;fall&gt;, Testhausen</);
  assert.match(text, /href="https:\/\/wohin\.example\.de\/termine\/71">[^<]*: Laternenlauf, Testhausen</);
  assert.ok(!/Abgesagt|Vorbei|Weinprobe|Verworfen/.test(text));
  assert.equal(html.match(/<noscript>/g)?.length, 1);
  assert.match(html, /<main id="view"[^>]*><\/main>/, "the app's first screen is untouched");
});

test("without guests there is no site map and no list, and /llms.txt still names the open data", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  assert.equal((await fetch(`${app.origin}/sitemap.xml`, { redirect: "manual" })).status, 404);
  assert.ok(!(await (await fetch(`${app.origin}/robots.txt`)).text()).includes("Sitemap"));
  assert.equal((await fetch(`${app.origin}/`, { redirect: "manual" })).status, 302);

  const res = await fetch(`${app.origin}/llms.txt`, { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /^text\/plain/);
  const text = await res.text();
  assert.match(text, /\/mcp\)/);
  assert.match(text, /\/api\/public\/v1\/openapi\.json/);
  assert.match(text, /Unknown is unknown/);
  assert.ok(!/sitemap\.xml|ausfluege/.test(text));
});
