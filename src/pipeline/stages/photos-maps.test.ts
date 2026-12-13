import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fullSize,
  headingCorroborates,
  isPlacePhoto,
  mapsSearchUrl,
  photoIdentity,
  pickPlacePhotos,
  placeCoordinate,
} from "./photos-maps.ts";

/**
 * The gates of the Maps stage, away from the browser.
 *
 * Nothing here touches the network. Every string below was copied out of a real session
 * against a real place, because the two bugs this stage has already had were both cases of a
 * rule that looked right and silently refused everything.
 */

const PLACE_URL =
  "https://www.google.com/maps/place/Burg+Hohenurach/@48.4938,9.3921,17z/" +
  "data=!3m1!4b1!4m6!3m5!1s0x4799:0x1234!8m2!3d48.4939!4d9.3925!16s%2Fg%2F123";

test("the pin is read from !3d/!4d and never from the viewport", () => {
  assert.deepEqual(placeCoordinate(PLACE_URL), { lat: 48.4939, lon: 9.3925 });

  // A search that never resolved still carries an @-coordinate — the map's viewport, centred
  // on the query, a few hundred metres from the outing. Reading that as the place would sail
  // through the distance gate while proving nothing, so a URL with no pin is no place.
  assert.equal(
    placeCoordinate("https://www.google.com/maps/search/Wackersteinh%C3%B6hle/@48.47,9.23,14z"),
    null,
  );
  assert.equal(placeCoordinate("https://www.google.com/maps"), null);

  // Southern and western hemispheres are not our region and are parsed anyway; a sign
  // dropped here would put a place on the wrong side of the equator and still look numeric.
  assert.deepEqual(placeCoordinate("x!3d-33.8688!4d-151.2093"), { lat: -33.8688, lon: -151.2093 });
});

const img = (src: string, path: string, label: string) => ({ src, path, label });

/**
 * The six images the place panel actually offers, copied from a live reading of the
 * Nebelhöhle page, plus the three that must never be taken.
 */
const NEBELHOEHLE = [
  img("https://lh5.googleusercontent.com/gps-cs-s/AB1=w408-h306-k-no", "/gps-cs-s/AB1", "Foto von: Nebelhöhle"),
  img("https://lh5.googleusercontent.com/gps-cs-s/AB2=w397-h298-k-no", "/gps-cs-s/AB2", "Alle"),
  img("https://lh5.googleusercontent.com/gps-cs-s/AB3=w397-h298-k-no", "/gps-cs-s/AB3", "Neueste·Heute"),
  img("https://lh5.googleusercontent.com/gps-cs-s/AB4=w224-h398-k-no", "/gps-cs-s/AB4", "Videos"),
  img("https://lh5.googleusercontent.com/gps-cs-s/AB5=w273-h298-k-no", "/gps-cs-s/AB5", "Vom Inhaber"),
  img("https://lh5.googleusercontent.com/gps-cs-s/AB6=w224-h298-k-no-pi-0-ya90", "/gps-cs-s/AB6", "Street View & 360°-Fotos"),
  // Reviewer avatars: same host, same panel, and not photographs of anywhere.
  img("https://lh3.googleusercontent.com/a-/ALV1=w45-h45-p-rp-mo-ba12-br100", "/a-/ALV1", "Foto von Tanja Wack"),
  img("https://lh3.googleusercontent.com/a/ACg2=w45-h45-p-rp-mo-ba12-br100", "/a/ACg2", "Foto von HierWarIch"),
  // The five unlabelled tiles: possibly review photos, possibly a NEARBY place. Declined.
  img("https://lh5.googleusercontent.com/gps-cs-s/CD1=w195-h143-p-k-no", "/gps-cs-s/CD1", ""),
];

test("the place's own photographs are taken and nothing else is", () => {
  const taken = NEBELHOEHLE.filter(isPlacePhoto);
  assert.equal(taken.length, 6, "the six labelled /gps tiles");

  // A reviewer's avatar is a face, not a place. Split on the path, which is exact — no size
  // rule separates these, and the earlier size-based filter silently excluded the photograph
  // instead (=w408-h306-k-no looks like =w32-h32 to a \d{1,3} pattern).
  assert.ok(!isPlacePhoto(img("https://lh3.googleusercontent.com/a-/ALV1=w45-h45-p-rp-mo-ba12-br100", "/a-/ALV1", "Foto von Tanja Wack")));
  assert.ok(!isPlacePhoto(img("https://lh3.googleusercontent.com/a/ACg2=w45-h45-p", "/a/ACg2", "x")));

  // Unlabelled: it may be a review photo of this place or a thumbnail of the next place
  // along, and nothing on the page tells them apart — so under ADR 0002 both are declined.
  assert.ok(!isPlacePhoto(img("https://lh5.googleusercontent.com/gps-cs-s/CD1=w195-h143-p-k-no", "/gps-cs-s/CD1", "")));
  assert.ok(!isPlacePhoto(img("https://lh5.googleusercontent.com/gps-cs-s/CD1=w195-h143-p-k-no", "/gps-cs-s/CD1", "   ")));

  // Not a -k-no photo rendering, so not something `fullSize` can rewrite either.
  assert.ok(!isPlacePhoto(img("https://lh5.googleusercontent.com/gps-cs-s/EF1=s120-c", "/gps-cs-s/EF1", "Alle")));
  // http is upgraded by the front end and would break silently; refuse it here.
  assert.ok(!isPlacePhoto(img("http://lh5.googleusercontent.com/gps-cs-s/AB1=w408-h306-k-no", "/gps-cs-s/AB1", "Alle")));
});

test("one photograph shown at two tile sizes is one photograph", () => {
  // The panel routinely renders the same file at =w408-h306 and =w397-h298. Deduping AFTER
  // the rewrite would make both strings identical and hide that only one picture was found.
  assert.equal(
    photoIdentity("https://lh5.googleusercontent.com/gps-cs-s/AB1=w408-h306-k-no"),
    photoIdentity("https://lh5.googleusercontent.com/gps-cs-s/AB1=w397-h298-k-no"),
  );
  assert.notEqual(
    photoIdentity("https://lh5.googleusercontent.com/gps-cs-s/AB1=w408-h306-k-no"),
    photoIdentity("https://lh5.googleusercontent.com/gps-cs-s/AB2=w408-h306-k-no"),
  );

  const dupes = [
    img("https://lh5.googleusercontent.com/gps-cs-s/AB1=w408-h306-k-no", "/gps-cs-s/AB1", "Foto von: Nebelhöhle"),
    img("https://lh5.googleusercontent.com/gps-cs-s/AB1=w397-h298-k-no", "/gps-cs-s/AB1", "Alle"),
    img("https://lh5.googleusercontent.com/gps-cs-s/AB2=w397-h298-k-no", "/gps-cs-s/AB2", "Neueste"),
  ];
  assert.deepEqual(pickPlacePhotos(dupes, 3), [
    "https://lh5.googleusercontent.com/gps-cs-s/AB1=w1200-h900-k-no",
    "https://lh5.googleusercontent.com/gps-cs-s/AB2=w1200-h900-k-no",
  ]);
});

test("a card's worth is taken, in the order the panel offers them", () => {
  const picked = pickPlacePhotos(NEBELHOEHLE, 3);
  assert.equal(picked.length, 3);
  // "Foto von: <place>" is Google's own pick and leads the card.
  assert.equal(picked[0], "https://lh5.googleusercontent.com/gps-cs-s/AB1=w1200-h900-k-no");
  assert.ok(picked.every((u) => u.endsWith("=w1200-h900-k-no")));
  assert.equal(new Set(picked).size, 3);
  assert.deepEqual(pickPlacePhotos(NEBELHOEHLE, 0), []);
  assert.deepEqual(pickPlacePhotos([], 3), []);
});

test("the thumbnail is rewritten to card size, whatever size it arrived at", () => {
  assert.equal(
    fullSize("https://lh5.googleusercontent.com/p/AF1QipAbc=w408-h306-k-no"),
    "https://lh5.googleusercontent.com/p/AF1QipAbc=w1200-h900-k-no",
  );
  assert.equal(
    fullSize("https://lh5.googleusercontent.com/p/AF1QipAbc=w203-h152-k-no-pi0-ya90"),
    "https://lh5.googleusercontent.com/p/AF1QipAbc=w1200-h900-k-no",
  );
  // Already full size: rewriting is idempotent, so a cached reading re-stored is unchanged.
  const full = "https://lh5.googleusercontent.com/p/AF1QipAbc=w1200-h900-k-no";
  assert.equal(fullSize(full), full);

  // A src whose suffix is not the shape we know is refused, not stored unrewritten: the row
  // would otherwise hold a 408-pixel thumbnail beside width = 1200.
  assert.equal(fullSize("https://lh5.googleusercontent.com/p/AF1QipAbc=w408-h306-k-no?sz=1"), null);
  assert.equal(fullSize("https://lh5.googleusercontent.com/p/AF1QipAbc"), null);
});

test("the heading corroborates on one distinctive word, not on every word", () => {
  // The case that forbids an exact match: the same playground under its official name.
  assert.ok(headingCorroborates('Waldspielplatz "Kohlberger Strasse"', "Waldspielplatz Grafenberg"));
  assert.ok(headingCorroborates("Burg Hohenurach", "Burgruine Hohenurach"));
  assert.ok(headingCorroborates("Nebelhöhle", "Nebelhöhle"));

  // What the check is actually for: we landed near enough, on something else entirely.
  assert.ok(!headingCorroborates("Pizzeria La Taverna", "Burg Plieningen"));
  assert.ok(!headingCorroborates("Gasthof Zur Linde", "Ruine Hohenwittlingen"));

  // A shared word that identifies nothing is not corroboration: every playground in the
  // region shares "Spielplatz", so two different ones would agree on it.
  assert.ok(!headingCorroborates("Spielplatz Rohrer Weg", "Spielplatz Musberg"));

  // No heading means we never saw what Google thinks this is.
  assert.ok(!headingCorroborates(null, "Burg Hohenurach"));
  assert.ok(!headingCorroborates("   ", "Burg Hohenurach"));
});

test("the query is the place and the town, escaped", () => {
  assert.equal(
    mapsSearchUrl("Nebelhöhle", "Sonnenbühl"),
    "https://www.google.com/maps/search/Nebelh%C3%B6hle%20Sonnenb%C3%BChl?hl=de",
  );
});
