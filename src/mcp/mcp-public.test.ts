import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addVisit, snooze } from "../core/outings.ts";
import { createPerson } from "../core/people.ts";
import { setFacts } from "../core/facts.ts";
import { handlePublicMcp } from "./public.ts";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../db/migrations");
const NOW = new Date("2026-09-12T10:00:00Z");
const ORIGIN = "https://was-geht.example";

/** Household and unverified-photo strings that must never reach a tool result. */
const SECRETS = ["Theodora", "Nieselregen", "Wilhelmine", "Haushalt-Notiz", "Schlafmütze", "netfund", "Geheimer Fotograf", "deadbeef"];

let db: DatabaseSync;
let http: Server;
let url: URL;
let placeId: number;
let eventId: number;

function seed(): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  installSeal(d);
  d.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    d.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  placeId = Number(
    d
      .prepare(
        `INSERT INTO outing (slug, name, name_norm, summary, lat, lon, geohash7, status, discovery,
                             drive_minutes, field_layers, extras, created_at, updated_at)
         VALUES ('burgruine', 'Burgruine', 'burgruine', 'Eine Ruine', 48.49, 9.25, 'u0v9abc', 'published',
                 'anchor', 10, '{}', '{}', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  d.prepare(
    `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes,
                         field_layers, extras, created_at, updated_at)
     VALUES ('abgelehnt', 'Abgelehnt', 'abgelehnt', 48.49, 9.25, 'u0v9abd', 'rejected', 'anchor', 10,
             '{}', '{}', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
  ).run();
  d.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = 'burg'").run(placeId);
  const image = d.prepare(
    `INSERT INTO image (outing_id, tier, url, local_path, licence, attribution, author, rights, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
  );
  image.run(placeId, "web", "https://netfund.example/secret.jpg", "deadbeefdeadbeef", null, null, "Geheimer Fotograf", "unverified");
  image.run(placeId, "wikimedia", "https://commons.example/ok.jpg", "cafebabecafebabe", "CC BY-SA 4.0", "Foto: Freie Autorin", "Freie Autorin", "free");

  addVisit(d, HOUSEHOLD_USER_ID, { outingId: placeId, rating: 5, note: "Theodora war begeistert", weather: "Nieselregen" });
  createPerson(d, HOUSEHOLD_USER_ID, { name: "Wilhelmine", role: "kid", bornYear: 2021 });
  setFacts(d, HOUSEHOLD_USER_ID, placeId, { cost_note: "Haushalt-Notiz" });
  snooze(d, HOUSEHOLD_USER_ID, placeId, 7, "Schlafmütze");

  eventId = Number(
    d
      .prepare(
        `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                            starts_at, lat, lon, coord_precision, drive_minutes, outing_id,
                            family_ok, family_verdict, first_seen_at, last_seen_at)
         VALUES ('jsonld', 'x1', 'Eningen unter Achalm', 'Burgfest', 'burgfest', 'Basteln für Kinder',
                 '2026-09-13T14:00:00+02:00', 48.49, 9.26, 'municipality', 8, ?, 1, 'names children: Kinder',
                 '2026-09-01', '2026-09-01')`,
      )
      .run(placeId).lastInsertRowid,
  );
  return d;
}

before(async () => {
  db = seed();
  http = createServer((req, res) => {
    void handlePublicMcp(req, res, { db, origin: ORIGIN, now: NOW }).then((handled) => {
      if (!handled) res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
});

after(() => {
  http.close();
  db.close();
});

async function connect(): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  // The SDK's own transport, typed without `exactOptionalPropertyTypes` in mind.
  await client.connect(new StreamableHTTPClientTransport(url) as Parameters<Client["connect"]>[0]);
  return client;
}

type Text = { content: Array<{ type: string; text: string }>; isError?: boolean };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Text> {
  return (await client.callTool({ name, arguments: args })) as Text;
}

/** A successful result's `data`, after checking it carries the licence and no secret. */
function data(r: Text): any {
  assert.ok(!r.isError, r.content[0]?.text);
  const text = r.content[0]!.text;
  for (const s of SECRETS) assert.ok(!text.includes(s), `found ${s}`);
  const body = JSON.parse(text);
  assert.equal(body.licence.id, "ODbL-1.0");
  assert.match(body.licence.attribution, /OpenStreetMap/);
  return body.data;
}

test("the server names itself, says it is read-only and ODbL, and lists exactly the seven tools", async () => {
  const client = await connect();
  try {
    assert.equal(client.getServerVersion()?.name, "was-geht");
    assert.equal(client.getServerVersion()?.title, "Wohin heute?", "the name a user knows the app by");
    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /read-only/);
    assert.match(instructions, /ODbL-1\.0/);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["dataset_info", "get_event", "get_place", "list_hosts", "list_tags", "search_events", "search_places"],
    );
    for (const t of tools) {
      assert.equal(t.annotations?.readOnlyHint, true, t.name);
      assert.ok(t.title, t.name);
      assert.ok(t.description!.length < 2048, `${t.name}: a client may cut the rest`);
    }
    assert.ok(instructions.length < 2048);
  } finally {
    await client.close();
  }
});

test("every tool answers from the public model, with the licence and no household or unverified data", async () => {
  const client = await connect();
  try {
    const places = data(await call(client, "search_places", { q: "burg", limit: 5 }));
    assert.equal(places.total, 1);
    assert.equal(places.limit, 5);
    assert.equal(places.items[0].id, placeId);
    assert.equal(data(await call(client, "search_places", { tags: ["burg"] })).total, 1);
    assert.equal(data(await call(client, "search_places", { bbox: [9.0, 48.0, 9.1, 48.1] })).total, 0);

    const full = data(await call(client, "get_place", { id_or_slug: "burgruine" }));
    assert.equal(full.id, placeId);
    assert.deepEqual(full.photos.map((p: { url: string }) => p.url), [`${ORIGIN}/media/cafebabecafebabe-1080.webp`]);
    assert.equal(data(await call(client, "get_place", { id_or_slug: placeId })).name, "Burgruine");

    const events = data(await call(client, "search_events", {}));
    assert.deepEqual(events.items.map((e: { id: number }) => e.id), [eventId]);
    assert.ok(!JSON.stringify(events).includes("names children"), "the raw verdict is not published");
    assert.equal(data(await call(client, "get_event", { id: eventId })).title, "Burgfest");

    assert.ok(Array.isArray(data(await call(client, "list_hosts"))));
    const tags = data(await call(client, "list_tags"));
    assert.equal(tags.find((t: { key: string }) => t.key === "burg").places, 1);

    const info = data(await call(client, "dataset_info"));
    assert.deepEqual(info.counts.places, 1);
    assert.equal(info.counts.events_next_60_days, 1);
    assert.equal(info.licence.id, "ODbL-1.0");
    assert.equal(info.api, `${ORIGIN}/api/public/v1`);
    assert.equal(info.downloads.places_geojson_gz, `${ORIGIN}/api/public/v1/dumps/places-latest.geojson.gz`);
  } finally {
    await client.close();
  }
});

test("not found, bad input and over-limit come back as tool errors, not protocol failures", async () => {
  const client = await connect();
  try {
    for (const [name, args] of [
      ["get_place", { id_or_slug: "abgelehnt" }],
      ["get_place", { id_or_slug: 99999 }],
      ["get_event", { id: 99999 }],
      ["search_places", { bbox: [9.3, 48.4, 9.2, 48.5] }],
      ["search_events", { from: "2026-09-12" }],
      ["search_places", { limit: 26 }],
      ["search_places", { indoor: false }],
      ["get_event", { id: "Gibt es nicht" }],
    ] as const) {
      const r = await call(client, name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
      for (const s of [...SECRETS, "Abgelehnt"]) assert.ok(!r.content[0]!.text.includes(s), `found ${s}`);
    }
  } finally {
    await client.close();
  }
});

test("HTTP: GET and DELETE are 405, preflight is open to any origin, other paths fall through, oversize is refused", async () => {
  for (const method of ["GET", "DELETE"]) {
    const r = await fetch(url, { method, headers: { accept: "text/event-stream" } });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
  }
  const pre = await fetch(url, { method: "OPTIONS", headers: { origin: "https://elsewhere.example" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /mcp-protocol-version/);

  const post = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(post.status, 200);
  assert.equal(post.headers.get("access-control-allow-origin"), "*");
  assert.equal(post.headers.get("mcp-session-id"), null, "stateless: no session");

  const slash = await fetch(new URL("/mcp/", url), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(slash.status, 200, "a pasted trailing slash is the same address");

  assert.equal((await fetch(new URL("/mcp/x", url))).status, 404);
  const big = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: "x".repeat(100_000),
  });
  assert.equal(big.status, 413);
  // Without a content-length the cap is found mid-stream; the 413 still arrives.
  const chunked = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: new ReadableStream({
      start(c) {
        for (let i = 0; i < 20; i++) c.enqueue(new TextEncoder().encode("x".repeat(10_000)));
        c.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  assert.equal(chunked.status, 413);
  const bad = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: "{not json",
  });
  assert.equal(bad.status, 400);
});

test("public.ts reads only the public model: no household, curation or writing module", () => {
  const src = readFileSync(join(here, "public.ts"), "utf8");
  const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1]!);
  assert.ok(imports.includes("../core/public.ts"), "sanity: the import scan sees the imports");
  const local = imports.filter((s) => s.startsWith("."));
  assert.deepEqual(
    local.filter((s) => !["../core/public.ts", "../core/public-types.ts", "../db/index.ts"].includes(s)),
    [],
    "only the public model, its types and the Db type",
  );
  for (const forbidden of [/server\.ts/, /exclusions/, /household/, /outings/, /interactions/, /bookmarks/, /people/, /facts/, /submissions/, /guest/]) {
    assert.ok(!local.some((s) => forbidden.test(s)), `imports ${forbidden}`);
  }
  for (const word of [/\baddVisit\b/, /\bsnooze\b/, /\bdiscard\b/, /\bopenDb\b/, /\.exec\(/, /\.prepare\(/, /\bINSERT\b/, /\bUPDATE\b/, /DELETE FROM/]) {
    assert.ok(!word.test(src), `uses ${word}`);
  }
  assert.match(src, /import type \{ Db \} from "\.\.\/db\/index\.ts"/, "the db module only as a type");
});
