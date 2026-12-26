import assert from "node:assert/strict";

import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addVisit, snooze } from "./outings.ts";
import { createPerson } from "./people.ts";
import { setFacts } from "./facts.ts";
import { discard } from "../pipeline/exclusions.ts";
import {
  MAX_PUBLIC_LIMIT,
  PublicInputError,
  publicEvent,
  publicEvents,
  publicPlace,
  publicPlaces,
  publicTags,
  toGeoJson,
} from "./public.ts";
import { PUBLIC_KEYS_EVENT, PUBLIC_KEYS_PLACE } from "./public-types.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function place(
  db: DatabaseSync,
  name: string,
  opts: { lat?: number; lon?: number; status?: string; drive?: number; summary?: string } = {},
): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, summary, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'u0v9abc', ?, 'anchor', ?, '{"summary":"human"}', '{}',
               '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
    )
    .run(
      name.toLowerCase().replace(/\s+/g, "-"),
      name,
      name.toLowerCase(),
      opts.summary ?? null,
      opts.lat ?? 48.47,
      opts.lon ?? 9.23,
      opts.status ?? "published",
      opts.drive ?? 20,
    );
  return Number(res.lastInsertRowid);
}

function image(
  db: DatabaseSync,
  outingId: number | null,
  rights: "free" | "unverified",
  url: string,
  extra: { local?: string; author?: string; source?: string; eventId?: number } = {},
): void {
  db.prepare(
    `INSERT INTO image (outing_id, event_id, tier, url, local_path, licence, attribution, author,
                        source_url, rights, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
  ).run(
    outingId,
    extra.eventId ?? null,
    rights === "free" ? "wikimedia" : "web",
    url,
    extra.local ?? null,
    rights === "free" ? "CC BY-SA 4.0" : null,
    rights === "free" ? `Foto: ${extra.author ?? "x"}` : null,
    extra.author ?? null,
    extra.source ?? null,
    rights,
  );
}

const NOW = new Date("2026-09-12T10:00:00Z");

function event(db: DatabaseSync, title: string, outingId: number | null = null, starts = "2026-09-13T14:00:00+02:00"): number {
  const res = db
    .prepare(
      `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                          starts_at, lat, lon, coord_precision, drive_minutes, outing_id,
                          family_ok, family_verdict, first_seen_at, last_seen_at)
       VALUES ('jsonld', ?, 'Eningen unter Achalm', ?, ?, 'Basteln für Kinder', ?, 48.49, 9.26,
               'municipality', 8, ?, 1, 'names children: Kinder', '2026-09-01', '2026-09-01')`,
    )
    .run(title, title, title.toLowerCase(), starts, outingId);
  return Number(res.lastInsertRowid);
}

test("a place carries exactly the published keys, and an event exactly its own", () => {
  const db = freshDb();
  const id = place(db, "Wasserfall");
  event(db, "Bastelnachmittag", id);
  const p = publicPlace(db, id)!;
  assert.deepEqual(Object.keys(p).sort(), [...PUBLIC_KEYS_PLACE].sort());
  const listed = publicPlaces(db).items[0]!;
  assert.deepEqual(Object.keys(listed).sort(), [...PUBLIC_KEYS_PLACE].sort());
  const e = publicEvents(db, {}, { now: NOW }).items[0]!;
  assert.deepEqual(Object.keys(e).sort(), [...PUBLIC_KEYS_EVENT].sort());
  assert.equal(e.family, "accepted");
  assert.equal(e.outing_id, id);
  assert.deepEqual(Object.keys(publicEvent(db, e.id, { now: NOW })!).sort(), [...PUBLIC_KEYS_EVENT].sort());
});

test("an unverified picture leaves no trace: not its url, author or source", () => {
  const db = freshDb();
  const id = place(db, "Burgruine");
  image(db, id, "unverified", "https://netfund.example/secret.jpg", {
    author: "Geheimer Fotograf",
    source: "https://netfund.example/page",
    local: "deadbeefdeadbeef",
  });
  image(db, id, "free", "https://commons.example/ok.jpg", { author: "Freie Autorin", local: "cafebabecafebabe" });

  const p = publicPlace(db, id, { origin: "https://was-geht.example/" })!;
  assert.equal(p.photos.length, 1);
  assert.deepEqual(p.photos[0], {
    url: "https://was-geht.example/media/cafebabecafebabe-1080.webp",
    author: "Freie Autorin",
    licence: "CC BY-SA 4.0",
    attribution: "Foto: Freie Autorin",
    source_url: null,
  });
  const out = JSON.stringify([p, publicPlaces(db), toGeoJson([p])]);
  for (const trace of ["netfund", "Geheimer Fotograf", "deadbeef"]) {
    assert.ok(!out.includes(trace), `found ${trace}`);
  }

  // The same for a Termin, whose pictures reach its venue's.
  const e = event(db, "Burgfest", id);
  image(db, null, "unverified", "https://netfund.example/event.jpg", { eventId: e, author: "Geheimer Fotograf" });
  const ev = JSON.stringify([publicEvents(db, {}, { now: NOW }), publicEvent(db, e, { now: NOW })]);
  assert.ok(!ev.includes("netfund") && !ev.includes("Geheimer Fotograf"));
  assert.ok(ev.includes("cafebabecafebabe-1080.webp"), "the venue's free picture is kept");
});

test("a place that is rejected, a candidate, or discarded by the corpus is gone", () => {
  const db = freshDb();
  const ok = place(db, "Spielplatz");
  const rejected = place(db, "Abgelehnt", { status: "rejected" });
  const candidate = place(db, "Wartezimmer", { status: "candidate" });
  // A corpus discard against the row that never reached `status`.
  const discarded = place(db, "Verworfen");
  discard(db, { outingId: discarded, lat: 48.47, lon: 9.23, name: "Verworfen" }, "not_an_outing");

  for (const id of [rejected, candidate, discarded]) {
    assert.equal(publicPlace(db, id), null, `place ${id}`);
    assert.equal(publicPlace(db, String(id)), null);
  }
  assert.equal(publicPlace(db, "abgelehnt"), null, "by slug too");
  assert.equal(publicPlace(db, "spielplatz")?.id, ok, "a public place by slug");
  assert.equal(publicPlace(db, 99999), null);

  const listed = publicPlaces(db);
  assert.deepEqual(listed.items.map((p) => p.id), [ok]);
  assert.equal(listed.total, 1);
  assert.deepEqual(toGeoJson(listed.items).features.map((f) => f.id), [ok]);
  assert.equal(publicTags(db).reduce((n, t) => n + t.places, 0), 0);

  // A Termin at a place that is not public does not link to it, nor carry its pictures.
  image(db, candidate, "free", "https://commons.example/wartezimmer.jpg", { author: "Wartende" });
  const fest = event(db, "Fest im Wartezimmer", candidate);
  const ev = publicEvents(db, {}, { now: NOW }).items[0]!;
  assert.equal(ev.outing_id, null);
  assert.deepEqual(ev.photos, []);
  assert.deepEqual(publicEvent(db, fest, { now: NOW })!.photos, []);
});

test("a household's rows never leak: visits, notes, people, answers, snoozes, private discards", () => {
  const db = freshDb();
  const id = place(db, "Höhle", { summary: "Eine Tropfsteinhöhle" });
  const hidden = place(db, "Privat verworfen");
  db.prepare("INSERT INTO outing_facts (outing_id, stroller_ok, cost_note) VALUES (?, 0, 'Eintritt frei')").run(id);
  addVisit(db, HOUSEHOLD_USER_ID, { outingId: id, rating: 5, note: "Theodora war begeistert", weather: "Nieselregen" });
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Wilhelmine", role: "kid", bornYear: 2021 });
  setFacts(db, HOUSEHOLD_USER_ID, id, { stroller_ok: true, cost_note: "Haushalt-Notiz" });
  snooze(db, HOUSEHOLD_USER_ID, id, 7, "Schlafmütze");
  discard(db, { outingId: hidden, lat: 48.47, lon: 9.23, name: "Privat verworfen" }, "too_far", {
    userId: HOUSEHOLD_USER_ID,
  });

  const out = JSON.stringify([publicPlaces(db), publicPlace(db, id), toGeoJson(publicPlaces(db).items)]);
  for (const trace of ["Theodora", "Nieselregen", "Wilhelmine", "Haushalt-Notiz", "Schlafmütze", "human"]) {
    assert.ok(!out.includes(trace), `found ${trace}`);
  }
  const p = publicPlace(db, id)!;
  assert.equal(p.facts.stroller_ok, 0, "the corpus's value, not the household's answer");
  assert.equal(p.cost.note, "Eintritt frei");
  // A private discard is that household's; the corpus still publishes the place.
  assert.ok(publicPlace(db, hidden));
  assert.equal(publicPlaces(db).total, 2);
});

test("bbox, q, tag and town narrow the places; limit is capped and pages are stable", () => {
  const db = freshDb();
  const tue = place(db, "Schlossberg", { lat: 48.52, lon: 9.05, drive: 30 });
  const eni = place(db, "Achalm", { lat: 48.49, lon: 9.25, drive: 5 });
  db.prepare("UPDATE outing SET municipality = 'Tübingen' WHERE id = ?").run(tue);
  db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = 'burg'").run(eni);

  assert.deepEqual(publicPlaces(db).items.map((p) => p.id), [eni, tue], "drive time order");
  assert.deepEqual(publicPlaces(db, { bbox: [9.0, 48.5, 9.1, 48.6] }).items.map((p) => p.id), [tue]);
  assert.deepEqual(publicPlaces(db, { bbox: [9.2, 48.4, 9.3, 48.5] }).items.map((p) => p.id), [eni]);
  assert.deepEqual(publicPlaces(db, { q: "schloss" }).items.map((p) => p.id), [tue]);
  assert.deepEqual(publicPlaces(db, { q: "Burg" }).items.map((p) => p.id), [eni], "q finds tag words");
  assert.deepEqual(publicPlaces(db, { tag: "burg" }).items.map((p) => p.id), [eni]);
  assert.deepEqual(publicPlaces(db, { town: "tuebingen" }).items.map((p) => p.id), [tue]);
  assert.deepEqual(publicPlaces(db, { q: "nirgends" }), { total: 0, limit: 100, offset: 0, items: [] });
  assert.throws(() => publicPlaces(db, { bbox: [9.3, 48.4, 9.2, 48.5] }), PublicInputError);

  for (let i = 0; i < 600; i++) place(db, `Ort ${i}`, { drive: 40 + (i % 7) });
  const page = publicPlaces(db, { limit: 10_000 });
  assert.equal(page.limit, MAX_PUBLIC_LIMIT);
  assert.equal(page.items.length, MAX_PUBLIC_LIMIT);
  assert.equal(page.total, 602);
  const rest = publicPlaces(db, { limit: 500, offset: 500 });
  assert.equal(rest.items.length, 102);
  const seen = new Set([...page.items, ...rest.items].map((p) => p.id));
  assert.equal(seen.size, 602, "two pages cover every place once");
  assert.equal(publicPlaces(db, { limit: 0 }).limit, 1);
});

test("events: only the live, family-listed window; q, host and range filters; bad range refused", () => {
  const db = freshDb();
  event(db, "Kinderfest");
  event(db, "Laternenlauf", null, "2026-10-20T18:00:00+02:00");
  event(db, "Vorbei", null, "2026-09-01T10:00:00+02:00");
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at, lat, lon,
                        coord_precision, family_ok, first_seen_at, last_seen_at)
     VALUES ('jsonld', 'u', 'Eningen unter Achalm', 'Weinprobe', 'weinprobe', '2026-09-13', 48.49, 9.26,
             'municipality', NULL, '2026-09-01', '2026-09-01')`,
  ).run();

  const all = publicEvents(db, {}, { now: NOW });
  assert.deepEqual(all.items.map((e) => e.title), ["Kinderfest", "Laternenlauf"]);
  assert.equal(all.total, 2);
  assert.deepEqual(publicEvents(db, { q: "later" }, { now: NOW }).items.map((e) => e.title), ["Laternenlauf"]);
  assert.deepEqual(
    publicEvents(db, { from: "2026-09-12", to: "2026-09-14" }, { now: NOW }).items.map((e) => e.title),
    ["Kinderfest"],
  );
  assert.equal(publicEvents(db, { host: "gemeinde:nirgendwo" }, { now: NOW }).total, 0);
  assert.equal(publicEvents(db, { limit: 1, offset: 1 }, { now: NOW }).items[0]!.title, "Laternenlauf");
  assert.throws(() => publicEvents(db, { from: "2026-09-12" }, { now: NOW }), PublicInputError);

  const idOf = (title: string) => (db.prepare("SELECT id FROM event WHERE title = ?").get(title) as { id: number }).id;
  assert.equal(publicEvent(db, idOf("Vorbei"), { now: NOW }), null);

  // The detail answers the list's set: not a full one, a far one or one beyond the window.
  const full = event(db, "[AUSGEBUCHT] Workshop");
  const far = event(db, "Weit weg");
  db.prepare("UPDATE event SET drive_minutes = 90 WHERE id = ?").run(far);
  const later = event(db, "Nächstes Jahr", null, "2027-03-01T10:00:00+01:00");
  for (const id of [full, far, later]) {
    assert.equal(publicEvent(db, id, { now: NOW }), null, `event ${id}`);
  }
  assert.ok(publicEvent(db, idOf("Laternenlauf"), { now: NOW }));
  assert.equal(publicEvents(db, {}, { now: NOW }).total, 2);
  assert.ok(!JSON.stringify(all).includes("names children"), "the raw verdict is not published");
});

test("GeoJSON: a FeatureCollection of [lon, lat] points with the rest as properties", () => {
  const db = freshDb();
  const id = place(db, "Turm", { lat: 48.5, lon: 9.2 });
  event(db, "Turmfest", id);
  const geo = toGeoJson(publicPlaces(db).items);
  assert.equal(geo.type, "FeatureCollection");
  const f = geo.features[0]!;
  assert.equal(f.type, "Feature");
  assert.equal(f.id, id);
  assert.deepEqual(f.geometry, { type: "Point", coordinates: [9.2, 48.5] });
  assert.ok(!("lat" in f.properties) && !("lon" in f.properties));
  assert.deepEqual(
    Object.keys(f.properties).sort(),
    PUBLIC_KEYS_PLACE.filter((k) => k !== "lat" && k !== "lon").sort(),
  );
  // A Termin at the municipality's centroid is not pinned there; one at its venue is.
  const ev = toGeoJson(publicEvents(db, {}, { now: NOW }).items).features[0]!;
  assert.equal(ev.geometry, null);
  assert.equal(ev.properties.title, "Turmfest");
  assert.equal(ev.properties.coord_precision, "municipality");
  db.prepare("UPDATE event SET coord_precision = 'venue'").run();
  const pinned = toGeoJson(publicEvents(db, {}, { now: NOW }).items).features[0]!;
  assert.deepEqual(pinned.geometry, { type: "Point", coordinates: [9.26, 48.49] });
});
