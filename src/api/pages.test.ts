import { test } from "node:test";
import assert from "node:assert/strict";
import { GOOGLE, openTestDb, PUBLIC, sessionCookieFor, startApp } from "./test-server.ts";

/**
 * The pages behind a shared link, `/ort/:slug` and `/termine/:id`: what a preview, a search engine
 * or an assistant reads, before and without the app. Dates are counted from now, so the test does
 * not age.
 */

const ORIGIN = "https://wohin.example.de";
const SHARED = { ...PUBLIC, APP_ORIGIN: ORIGIN };
const APP_TITLE = "<title>Wohin heute?</title>";
const EVIL = `Turm "Eins" & <img src=x onerror=alert(1)> </script><script>alert(2)</script>`;

const dayIn = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const place = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status, discovery, municipality, drive_minutes,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', ?, 'anchor', 'Testhausen', 17, '2026-09-01', '2026-09-01')`,
  );
  place.run(9001, "wasserfall", "Wasserfall", "wasserfall", "Ein Wasserfall im Wald.", "published");
  place.run(9002, "boese", EVIL, "boese", EVIL, "published");
  place.run(9003, "verworfen", "Geheimer Steinbruch", "geheimer steinbruch", null, "rejected");
  place.run(9004, "freibad", "Freibad", "freibad", null, "published");
  place.run(9005, "wiese", "Wiese", "wiese", null, "published");
  const facts = db.prepare("INSERT INTO outing_facts (outing_id, cost_adult_cents, cost_child_cents, toilets) VALUES (?, ?, ?, ?)");
  facts.run(9004, 550, 300, 1);
  facts.run(9005, 0, 0, null);
  const image = db.prepare(
    `INSERT INTO image (outing_id, tier, url, local_path, licence, attribution, author, source_url, rights, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-09-01')`,
  );
  image.run(9001, "web", "https://netfund.example/a.jpg", "deadbeefdeadbeef", null, null, "Geheimer Fotograf", null, "unverified");
  image.run(9001, "wikimedia", "https://commons.example/b.jpg", "cafebabecafebabe", "CC BY 4.0", "© Freie Autorin · Archiv", "Freie Autorin",
    "https://commons.example/b", "free");
  image.run(9004, "web", "https://netfund.example/c.jpg", "deadbeefdeadbee1", null, null, "Geheimer Fotograf", null, "unverified");

  const event = db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, summary, venue_text, url, starts_at, ends_at,
                        price, outing_id, family_ok, drive_minutes, first_seen_at, last_seen_at, source_cancelled)
     VALUES (?, 'test', ?, 'Testhausen', ?, 't', ?, ?, ?, ?, ?, ?, ?, ?, 12, '2026-09-01', '2026-09-01', ?)`,
  );
  event.run(71, "a", "Laternenlauf", "Mit Punsch.", "Marktplatz", "https://termine.example/71", `${dayIn(5)}T17:00:00`, `${dayIn(5)}T19:00:00`, "2 € pro Kind", 9001, 1, 0);
  event.run(72, "b", EVIL, EVIL, EVIL, "javascript:alert(3)", dayIn(6), null, null, 9003, 2, 0);
  event.run(73, "c", "Abgesagter Lauf", null, null, null, dayIn(5), null, null, null, 1, 1);
  event.run(74, "d", "Vorbei", null, null, null, dayIn(-5), null, null, null, 1, 0);
  event.run(75, "e", "Weinprobe", null, null, null, dayIn(5), null, null, null, 0, 0);
  event.run(76, "f", "Verdreht", null, null, null, `${dayIn(5)}T17:00:00`, `${dayIn(3)}T19:00:00`, null, null, 1, 0);
  db.close();
}

type Page = { status: number; html: string; ld: Record<string, any> | null; text: string };
async function read(origin: string, path: string, headers: Record<string, string> = {}): Promise<Page> {
  const res = await fetch(`${origin}${path}`, { headers, redirect: "manual" });
  const html = await res.text();
  const ld = /<script type="application\/ld\+json">([^]*?)<\/script>/.exec(html)?.[1];
  const block = /<main[^>]*id="view"[^>]*>([^]*?)<\/main>/.exec(html)?.[1] ?? "";
  return { status: res.status, html, ld: ld === undefined ? null : JSON.parse(ld), text: block.replace(/<[^>]+>/g, " ") };
}
const meta = (html: string, key: string): string[] =>
  [...html.matchAll(new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)">`, "g"))].map((m) => m[1]!);

test("a shared place says what it is, with its picture and credit, and starts the same app", async () => {
  const app = await startApp(SHARED);
  seed(app.dbPath);
  const page = await read(app.origin, "/ort/wasserfall");
  assert.equal(page.status, 200);
  assert.equal(page.html.match(/<title>/g)?.length, 1);
  assert.match(page.html, /<title>Wasserfall, Testhausen \| Wohin heute\?<\/title>/);
  assert.match(page.html, new RegExp(`<link rel="canonical" href="${ORIGIN}/ort/wasserfall">`));
  assert.deepEqual(meta(page.html, "og:title"), ["Wasserfall, Testhausen"]);
  assert.deepEqual(meta(page.html, "og:url"), [`${ORIGIN}/ort/wasserfall`]);
  assert.deepEqual(meta(page.html, "og:image"), [`${ORIGIN}/media/cafebabecafebabe-1080.webp`]);
  assert.match(meta(page.html, "og:description")[0]!, /^Ein Wasserfall im Wald\. Testhausen\. 17 Minuten .* Foto: © Freie Autorin · Archiv, CC BY 4\.0$/);
  assert.equal(meta(page.html, "description").length, 1);
  assert.match(page.text, /Ein Wasserfall im Wald\./);
  assert.match(page.text, /© Freie Autorin · Archiv, CC BY 4\.0/);

  // The app starts from it exactly as from its own page.
  const own = await read(app.origin, "/");
  const scripts = (html: string) => [...html.matchAll(/<script\b(?! type="application\/ld)[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(scripts(page.html), scripts(own.html));
  assert.ok(!page.html.includes("%IMPORT_MAP%") && !page.html.includes("%APP_ORIGIN%"));

  // By its number too, which old tablet links carry; the slug stays the one address.
  assert.match((await read(app.origin, "/ort/9001/")).html, new RegExp(`rel="canonical" href="${ORIGIN}/ort/wasserfall"`));
  const res = await fetch(`${app.origin}/ort/wasserfall`);
  assert.equal(res.headers.get("cache-control"), "no-cache");
  const again = await fetch(`${app.origin}/ort/wasserfall`, { headers: { "if-none-match": res.headers.get("etag")! } });
  assert.equal(again.status, 304);
});

test("what nobody has recorded is named as not known, in words and in the structured data", async () => {
  const app = await startApp(SHARED);
  seed(app.dbPath);
  const unknown = await read(app.origin, "/ort/wasserfall");
  assert.match(unknown.text, /Nicht bekannt: Eintritt, Öffnungszeiten, Geeignetes Alter, Mit dem Kinderwagen, Toiletten, Drinnen oder draußen\./);
  assert.ok(!/kostenlos/i.test(unknown.text));
  assert.equal(unknown.ld!["@type"], "TouristAttraction");
  assert.ok(!("isAccessibleForFree" in unknown.ld!));

  const paid = await read(app.origin, "/ort/freibad");
  assert.match(paid.text, /Eintritt: Erwachsene 5,50 €, Kinder 3,00 €/);
  assert.match(paid.text, /Toiletten: ja/);
  assert.ok(!("isAccessibleForFree" in paid.ld!));
  // An unverified picture leaves no trace; the preview shows the app's own.
  assert.deepEqual(meta(paid.html, "og:image"), [`${ORIGIN}/icons/share.png`]);
  for (const p of [paid, unknown]) assert.ok(!/netfund|Geheimer|deadbeef/.test(p.html));

  const free = await read(app.origin, "/ort/wiese");
  assert.match(free.text, /Eintritt: kostenlos/);
  assert.equal(free.ld!["isAccessibleForFree"], true);
});

test("a shared Termin says when, where and what is open, and invents no end", async () => {
  const app = await startApp(SHARED);
  seed(app.dbPath);
  const page = await read(app.origin, "/termine/71");
  assert.equal(page.status, 200);
  assert.deepEqual(meta(page.html, "og:title"), ["Laternenlauf"]);
  assert.match(page.text, /17:00 bis 19:00 Uhr\./);
  assert.match(page.text, /Wo: Marktplatz, Testhausen/);
  assert.match(page.text, /Preis: 2 € pro Kind/);
  assert.match(page.text, /Nicht bekannt: Veranstalter, Anmeldung\./);
  assert.match(page.html, /href="\/termine\/71\.ics"/);
  // Its picture is the place's, and says so.
  assert.match(page.text, /Foto des Orts Wasserfall: *© Freie Autorin/);
  assert.match(meta(page.html, "og:description")[0]!, /Mit Punsch\. Foto des Orts Wasserfall: © Freie Autorin/);
  assert.equal(page.ld!["@type"], "Event");
  assert.match(page.ld!["startDate"], new RegExp(`^${dayIn(5)}T17:00:00\\+0[12]:00$`));
  assert.match(page.ld!["endDate"], new RegExp(`^${dayIn(5)}T19:00:00\\+0[12]:00$`));
  assert.ok(!("image" in page.ld!) && !("offers" in page.ld!));

  const dated = await read(app.origin, "/termine/72");
  assert.equal(dated.ld!["startDate"], dayIn(6));
  assert.match(dated.text, /Nicht bekannt: Veranstalter, Uhrzeit, Preis, Anmeldung\./);
  assert.ok(!("endDate" in dated.ld!));
  const wrongEnd = await read(app.origin, "/termine/76");
  assert.ok(!("endDate" in wrongEnd.ld!), "an end before the start is none");
  assert.match(wrongEnd.text, /Nicht bekannt: Veranstalter, Ende/);
});

test("a name full of markup stays a name", async () => {
  const app = await startApp(SHARED);
  seed(app.dbPath);
  for (const path of ["/ort/boese", "/termine/72"]) {
    const page = await read(app.origin, path);
    assert.equal(page.status, 200);
    assert.ok(!page.html.includes("<img src=x"), path);
    assert.ok(!page.html.includes("<script>alert"), path);
    assert.ok(!page.html.includes("javascript:"), path);
    assert.equal(page.ld!["name"], EVIL, "the structured data still parses, and is whole");
    assert.match(page.html, /<h1>Turm &quot;Eins&quot; &amp; &lt;img/);
  }
  // The rejected venue of that Termin is not named.
  assert.ok(!(await read(app.origin, "/termine/72")).html.includes("Geheimer"));
});

test("unknown, hidden, called off or over: the app's own page, as a 404 nobody indexes", async () => {
  const app = await startApp(SHARED);
  seed(app.dbPath);
  for (const path of ["/ort/gibt-es-nicht", "/ort/verworfen", "/ort/9003", "/termine/73", "/termine/74", "/termine/75", "/termine/999"]) {
    const page = await read(app.origin, path);
    assert.equal(page.status, 404, path);
    assert.ok(page.html.includes(APP_TITLE), path);
    assert.ok(page.html.includes('<meta name="robots" content="noindex">'), path);
    assert.ok(page.html.includes("/js/app.js?v="), "the app still starts");
    assert.equal(page.ld, null);
    assert.ok(!/Geheimer|Abgesagter|Vorbei|Weinprobe/.test(page.html), path);
  }
});

test("without guests these pages say nothing: strangers are asked to sign in, members get the app as before", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  for (const path of ["/ort/wasserfall", "/ort/gibt-es-nicht", "/termine/71"]) {
    const stranger = await read(app.origin, path);
    assert.equal(stranger.status, 302, path);
    assert.equal(stranger.html, "");
    const member = await read(app.origin, path, { cookie: sessionCookieFor(app.dbPath, 1) });
    assert.equal(member.status, 200, path);
    assert.ok(member.html.includes(APP_TITLE) && !member.html.includes("Wasserfall"));
  }
});
