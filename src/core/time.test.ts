import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clockOfStamp,
  dayOfStamp,
  hasZone,
  hhmm,
  instantOf,
  localDay,
  localTime,
} from "./time.ts";

/**
 * The household's clock.
 *
 * The cases below are not invented shapes: every literal marked "corpus" is a `starts_at`
 * read out of the live database, and the counts quoted in `time.ts` come from the same query.
 * The bug these lock down — reading the day and the clock straight out of the characters of a
 * zoned string — showed 226 of 282 deck rows at the wrong time and 10 on the wrong day.
 */

// ─────────────────────────────────────────────────────── which form is this timestamp in

test("all three stored forms are recognised, not just the trailing Z", () => {
  assert.equal(hasZone("2026-09-26T22:00:00.000Z"), true, "corpus: kommone_ics");
  assert.equal(hasZone("2026-09-08T12:00:00Z"), true, "corpus: no milliseconds");
  assert.equal(hasZone("2026-09-04T18:00:00+02:00"), true, "corpus: explicit CEST offset");
  assert.equal(hasZone("2026-11-21T14:30:00+01:00"), true, "corpus: explicit CET offset");
  assert.equal(hasZone("2026-09-09T14:00:00"), false, "corpus: hw_typo3, naive");
  assert.equal(hasZone("2026-09-09"), false);
});

// ───────────────────────────────────────────────────────────────── zoned means convert

test("a Z-stamped all-day event lands on the day it is actually on", () => {
  // Corpus id 201, KINDERWELT. Stored as Berlin midnight expressed in UTC. Slicing the
  // characters advertises it on the 26th; it is on the 27th, and a family would arrive a day
  // early to a closed hall.
  const stamp = "2026-09-26T22:00:00.000Z";
  assert.equal(stamp.slice(0, 10), "2026-09-26", "what the old character-slicing produced");
  assert.equal(dayOfStamp(stamp), "2026-09-27");
  assert.equal(clockOfStamp(stamp), "00:00");
});

test("a Z-stamped timed event prints the clock a person would read", () => {
  // Corpus id 182, Bilderbuchkino. Slicing shows 13:00; the reading starts at 15:00.
  assert.equal(clockOfStamp("2026-09-11T13:00:00.000Z"), "15:00");
  assert.equal(dayOfStamp("2026-09-11T13:00:00.000Z"), "2026-09-11");
});

test("the winter half is converted with the winter offset", () => {
  // Corpus id 243, stored after the clocks had gone back: the Berlin midnight it represents
  // is +01:00, not +02:00.
  assert.equal(dayOfStamp("2026-10-30T23:00:00.000Z"), "2026-10-31");
  assert.equal(clockOfStamp("2026-10-30T23:00:00.000Z"), "00:00");
});

test("an explicit offset is honoured in both halves of the year", () => {
  // The 7 rows a trailing-Z test would have silently mishandled.
  assert.equal(clockOfStamp("2026-09-04T18:00:00+02:00"), "18:00");
  assert.equal(dayOfStamp("2026-09-04T18:00:00+02:00"), "2026-09-04");
  assert.equal(clockOfStamp("2026-11-21T14:30:00+01:00"), "14:30");
  // The same instant written in UTC has to give the same answer.
  assert.equal(clockOfStamp("2026-11-21T13:30:00Z"), "14:30");
});

// ─────────────────────────────────────────────────────────────── naive means leave alone

test("a naive timestamp is already the household's wall clock and is not re-read as UTC", () => {
  // Corpus: hw_typo3 and beuren_listing write these. Treating them as UTC would move a 14:00
  // Termin to 16:00, which is the mirror image of the zoned bug.
  assert.equal(clockOfStamp("2026-09-09T14:00:00"), "14:00");
  assert.equal(dayOfStamp("2026-09-09T14:00:00"), "2026-09-09");
  assert.equal(clockOfStamp("2026-01-15T09:30:00"), "09:30", "and in winter too");
  assert.equal(clockOfStamp("2026-09-09T14:00"), "14:00", "seconds are optional");
  assert.equal(dayOfStamp("2026-09-09"), "2026-09-09", "a bare date is midnight, same day");
});

test("naive timestamps survive both clock changes", () => {
  assert.equal(clockOfStamp("2026-03-29T14:00:00"), "14:00");
  assert.equal(dayOfStamp("2026-03-29T14:00:00"), "2026-03-29");
  assert.equal(clockOfStamp("2026-10-25T14:00:00"), "14:00");
  assert.equal(dayOfStamp("2026-10-25T14:00:00"), "2026-10-25");
});

// ────────────────────────────────────────────────────────────────── declining to answer

test("an unreadable stamp is null rather than a wrong answer", () => {
  for (const junk of ["", "   ", "not a date", "2026-13-45T99:99:99Z"]) {
    assert.equal(instantOf(junk), null, junk);
    assert.equal(dayOfStamp(junk), null);
    assert.equal(clockOfStamp(junk), null);
  }
});

// ──────────────────────────────────────────────────────────────────── the older helpers

test("localDay is the household's date, not UTC's", () => {
  // 22:30 UTC on 1 September is already 2 September in Berlin.
  assert.equal(localDay(new Date("2026-09-01T22:30:00Z")), "2026-09-02");
});

test("localTime round-trips, and handles the hours that do not exist or happen twice", () => {
  assert.equal(hhmm(localTime("2026-06-15", 18)), "18:00");
  // 02:00 on the spring-forward day does not exist; it resolves forward to 03:00 CEST.
  assert.equal(hhmm(localTime("2026-03-29", 2)), "03:00");
  // 02:00 on the autumn day happens twice; it resolves deterministically to the CET one.
  assert.equal(hhmm(localTime("2026-10-25", 2)), "02:00");
  assert.equal(hhmm(localTime("2026-10-25", 18)), "18:00");
});
