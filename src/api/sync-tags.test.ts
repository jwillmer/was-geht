import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import type { Db } from "../db/index.ts";
import { openDb } from "../db/index.ts";
import { pushCorpus } from "../sync/push.ts";
import type { SyncGate } from "../sync/token.ts";
import { routeSync } from "./sync.ts";

/**
 * A laptop still carrying tags from the old clustering rule pushes them. The server must end
 * up with the tags the CURRENT rule derives, without anybody remembering to run `tags:repair`,
 * and a tag a person set must survive.
 */
const TOKEN = "3f9a2b7c14d6e58097a1b3c5d7e9f0a2b4c6d8e0";
const GATE: SyncGate = { on: true, token: TOKEN };
const NOW = "2026-11-26T10:00:00Z";

let dir = "";
let target: Db;
let source: Db;
let server: Server;
let base = "";

function seed(db: Db): void {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         look_at_only, created_at, updated_at)
     VALUES (1, 'heimatmuseum', 'Heimatmuseum Eningen', 'heimatmuseum eningen', 48.47, 9.23,
             'u0v9abc', 'published', 'anchor', 0, ?, ?)`,
  ).run(NOW, NOW);
  const poi = db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, ?, ?, 9.23, 'u0v9abc', ?, 1, '{}', 'ODbL', 'OSM', ?, ?)`,
  );
  poi.run(1, "n1", "Heimatmuseum Eningen", "heimatmuseum eningen", 48.47, "museum", NOW, NOW);
  poi.run(2, "n2", null, null, 48.47 + 381 / 111_000, "hist_tower", NOW, NOW);
  db.prepare(`INSERT INTO outing_poi VALUES (1, 1, 'anchor', 0), (1, 2, 'payoff', 381)`).run();
  db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT 1, id, 70, 'kind/name evidence at clustering' FROM tag WHERE key IN ('klettern', 'aussicht')`,
  ).run();
  db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT 1, id, 100, NULL FROM tag WHERE key = 'tiere'`,
  ).run();
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "wasgeht-sync-tags-"));
  target = openDb(join(dir, "target.db"));
  source = openDb(join(dir, "source.db"));
  seed(source);
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    routeSync(path, req, res, target, GATE).catch((err: unknown) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  target.close();
  source.close();
  await rm(dir, { recursive: true, force: true });
});

it("a push of old-rule tags leaves the server with the current rule's tags, hand-set kept", async () => {
  await pushCorpus({ to: base, token: TOKEN, db: source, media: false, onProgress: () => {} });
  const keys = (
    target
      .prepare(
        `SELECT t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id = 1 ORDER BY t.key`,
      )
      .all() as Array<{ key: string }>
  ).map((r) => r.key);
  assert.deepEqual(keys, ["tiere"], "the borrowed tower tags are gone, the hand-set one stays");
  const look = target.prepare("SELECT look_at_only FROM outing WHERE id = 1").get() as {
    look_at_only: number;
  };
  assert.equal(look.look_at_only, 0, "a hand-set payoff keeps it on the deck");
});

it("the laptop repairs before it sends, so a second push sends nothing for outing or outing_tag", async () => {
  const fresh = openDb(join(dir, "fresh-source.db"));
  seed(fresh);
  const first = await pushCorpus({ to: base, token: TOKEN, db: fresh, media: false, onProgress: () => {} });
  const tagsOnLaptop = (
    fresh.prepare(`SELECT t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id ORDER BY t.key`).all() as Array<{
      key: string;
    }>
  ).map((r) => r.key);
  assert.deepEqual(tagsOnLaptop, ["tiere"], "the laptop's own tags follow the rule before sending");
  assert.ok(first.tables.length > 0);
  const second = await pushCorpus({ to: base, token: TOKEN, db: fresh, media: false, onProgress: () => {} });
  for (const name of ["outing", "outing_tag"]) {
    const t = second.tables.find((x) => x.table === name);
    assert.equal(t?.sent, 0, `${name}: nothing to send`);
    assert.equal(t?.removed, 0, `${name}: nothing to remove`);
  }
  fresh.close();
});
