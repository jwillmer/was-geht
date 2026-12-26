import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openTestDb, startServer } from "./test-server.ts";

/**
 * A wrong request is answered as one: 400, 404 or 413 with a sentence a parent can read. The
 * phone keeps an entry it could not deliver while the server is broken (5xx), so an entry the
 * server will never take must not look like that.
 */

function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO collection (id, user_id, household_id, name, slug, kind, created_at)
     VALUES (1, 1, 1, 'Sommer', 'sommer', 'list', ?)`,
  ).run(now);
  db.close();
}

/** Raw HTTP, because `fetch` tidies an address before it sends it. */
function send(origin: string, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  const at = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: at.hostname, port: at.port, method, path, headers: body === undefined ? {} : { "content-type": "application/json" } },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d: string) => (text += d)).on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const visit = (over: Record<string, unknown>): string => JSON.stringify({ outingId: 9001, ...over });

const CASES: ReadonlyArray<readonly [what: string, status: number, method: string, path: string, body?: string]> = [
  ["broken JSON", 400, "POST", "/api/visits", '{"note":"Geheimnis der Familie'],
  ["null for a body", 400, "POST", "/api/visits", "null"],
  ["a list for a body", 400, "POST", "/api/people", "[]"],
  ["broken JSON in a change", 400, "PATCH", "/api/outings/9001/facts", "{"],
  ["a body over 1 MB", 413, "POST", "/api/visits", visit({ note: "x".repeat(1_100_000) })],
  ["a visit to no place", 400, "POST", "/api/visits", "{}"],
  ["a visit to an unknown place", 404, "POST", "/api/visits", visit({ outingId: 424242 })],
  ["six stars", 400, "POST", "/api/visits", visit({ rating: 6 })],
  ["stars in words", 400, "POST", "/api/visits", visit({ rating: "abc" })],
  ["a day in words", 400, "POST", "/api/visits", visit({ visitedOn: "gestern" })],
  ["a day that does not exist", 400, "POST", "/api/visits", visit({ visitedOn: "2026-02-30" })],
  ["days in words", 400, "POST", "/api/outings/9001/snooze", '{"days":"x"}'],
  ["more days than time has", 400, "POST", "/api/outings/9001/snooze", '{"days":1e300}'],
  ["laying an unknown place aside", 404, "POST", "/api/outings/424242/snooze", "{}"],
  ["an unknown place on a list", 404, "POST", "/api/collections/1/items", '{"outingId":424242}'],
  ["no place on a list", 400, "POST", "/api/collections/1/items", "{}"],
  ["an endless number of days", 400, "GET", "/api/hosts?days=1e400"],
  ["days in words, hosts", 400, "GET", "/api/hosts?days=morgen"],
  ["half a place", 400, "GET", "/api/outings?limit=1.5"],
  ["half an event", 400, "GET", "/api/events?limit=1.5"],
  ["half a discarded place", 400, "GET", "/api/discarded?limit=1.5"],
  ["a broken address", 400, "GET", "/%zz"],
  ["a broken place address", 400, "GET", "/api/outings/%zz"],
  ["an address of slashes", 400, "GET", "//"],
];

test("bad input is told apart from a broken server, in plain words", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  seed(app.dbPath);
  for (const [what, status, method, path, body] of CASES) {
    const res = await send(app.origin, method, path, body);
    assert.equal(res.status, status, `${what}: ${res.text}`);
    const { error } = JSON.parse(res.text) as { error: string };
    assert.match(error, /^[A-ZÄÖÜ„].*\.$/, `${what}: a sentence, not ${JSON.stringify(error)}`);
    assert.doesNotMatch(error, /JSON\.parse|token|constraint|datatype|Invalid|must|required|no such/i, what);
  }
  assert.ok(!app.output().includes("Geheimnis"), "what the family wrote stays out of the log");

  // The honest versions of the same requests still go through.
  assert.equal((await send(app.origin, "POST", "/api/visits", visit({ rating: 5, visitedOn: "2026-02-28" }))).status, 201);
  assert.equal((await send(app.origin, "POST", "/api/visits", visit({ rating: null }))).status, 201);
  assert.equal((await send(app.origin, "POST", "/api/outings/9001/snooze", "")).status, 200, "no body is no wish");
  assert.equal((await send(app.origin, "GET", "/api/outings?limit=5&maxDrive=45.5&days=")).status, 200);
});

test("a fault of our own is a 500 that says nothing, and the log says which request it was", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  const db = openTestDb(app.dbPath);
  db.exec("DROP TABLE person");
  db.close();
  const res = await send(app.origin, "GET", "/api/people?q=Familienname");
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.text), { error: "Da ist etwas schiefgelaufen. Bitte gleich noch einmal versuchen." });
  // The answer can arrive before the child's stderr does.
  for (let i = 0; i < 1000 && !app.output().includes("request failed"); i++) await new Promise((r) => setTimeout(r, 20));
  assert.match(app.output(), /request failed: GET \/api\/people .*no such table: person/);
  assert.ok(!app.output().includes("Familienname"), "the query stays out of the log");
});
