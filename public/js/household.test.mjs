import test from "node:test";
import assert from "node:assert/strict";
import {
  JOIN_IS_FINAL, PENDING_KEY, bringsLine, droppedLine, householdChanged, householdError, householdTitle, markText,
  previewLines, whenLabel,
} from "./household.js";
import { PENDING_KEY as PAGE_KEY } from "./haushalt.js";

/**
 * The shared household as the screens word it: who wrote an entry, what a refusal means, what a
 * join brings, and when a phone's mirror belongs to a household it has left.
 */

test("an entry by another member says who, also after that member has left", () => {
  assert.equal(markText({ recordedBy: "Anna", via: null }), "von Anna");
  // Ben left or was removed: the household is one again, but his entries still say whose they are.
  assert.equal(markText({ recordedBy: "Ben" }), "von Ben");
  assert.equal(markText(null), null);
});

test("the viewer's own entry on this phone carries no mark", () => {
  assert.equal(markText({ recordedBy: null, via: null }), null);
  assert.equal(markText({}), null);
});

test("a device and the voice assistant are named as the way the entry came in", () => {
  assert.equal(markText({ recordedBy: null, via: "device:7", viaName: "Wohnzimmer" }), "vom Gerät Wohnzimmer");
  assert.equal(markText({ recordedBy: "Ben", via: "device:7", deviceName: "Küche" }), "von Ben · vom Gerät Küche");
  assert.equal(markText({ recordedBy: null, via: "assist" }), "per Sprache");
});

test("a device the viewer may not know, or that is gone, stays unnamed", () => {
  assert.equal(markText({ recordedBy: null, via: "device:7", viaName: null }), "von einem Gerät");
  assert.equal(markText({ recordedBy: "Ben", via: "device:9" }), "von Ben · von einem Gerät");
});

test("a snoozed card is marked from its snooze fields", () => {
  assert.equal(markText({ snoozed_by: "Anna", snoozed_via: "assist" }), "von Anna · per Sprache");
  assert.equal(markText({ snoozed_by: null, snoozed_via: "device:3", snoozed_via_name: "Flur" }), "vom Gerät Flur");
});

test("dropped writes from the old household are said once, in one line", () => {
  assert.equal(droppedLine(0), null);
  assert.equal(droppedLine(3), "Einträge aus dem alten Haushalt, die noch nicht gespeichert waren, sind verloren.");
});

test("refusals from the household API come out as German sentences", () => {
  assert.equal(householdError({ status: 429 }), "Zu viele Versuche. Bitte später noch einmal.");
  assert.match(householdError({ status: 404, reason: "code" }), /abgelaufen/);
  assert.match(householdError({ status: 409, reason: "not_alone" }), /Verlass zuerst/);
  assert.match(householdError({ status: 409, reason: "sole_member" }), /allein/);
  assert.equal(householdError({ offline: true }), "Ohne Internet geht das gerade nicht.");
  // An unknown reason never shows the server's own words.
  assert.equal(householdError({ status: 500, reason: "boom", message: "SQLITE_BUSY" }, "Beitreten"),
    "Beitreten hat nicht geklappt. Versuch es in ein paar Minuten noch einmal.");
});

test("the preview says whom you join and what you bring, line by line, without the zeros", () => {
  assert.equal(bringsLine({ visits: 12, lists: 2, listItems: 0, roster: 1 }), "12 Besuche, 2 Listen, 1 Person");
  assert.equal(bringsLine({}), null);
  assert.deepEqual(
    previewLines({ householdName: "Anna", owner: "Anna", members: ["Anna", "Ben"], inviter: "Anna", brings: { visits: 12, lists: 2 } }),
    {
      title: "Haushalt von Anna",
      lines: ["Mitglieder: Anna, Ben", "Eingeladen von Anna", "Du bringst mit: 12 Besuche, 2 Listen", "Ab dann seht ihr alles gemeinsam."],
      warning: JOIN_IS_FINAL,
    },
  );
});

test("the preview says, as its own sentence, that joining cannot be taken back", () => {
  const { lines, warning } = previewLines({ householdName: "Haushalt", owner: null, members: [], inviter: null, brings: {} });
  assert.deepEqual(lines, ["Ab dann seht ihr alles gemeinsam."]);
  assert.equal(warning, JOIN_IS_FINAL);
  assert.equal(JOIN_IS_FINAL, "Wichtig: Was du mitbringst, bleibt im Haushalt, auch wenn du ihn später verlässt.");
});

test("a household is titled by its owner, not by a default name", () => {
  assert.equal(householdTitle("Haushalt", "Anna"), "Haushalt von Anna");
  assert.equal(householdTitle("", "Anna Muster"), "Haushalt von Anna");
  assert.equal(householdTitle("Ben", "Ben"), "Haushalt von Ben");
  assert.equal(householdTitle("Sommerhaus", "Anna"), "Sommerhaus");
  assert.equal(householdTitle("Haushalt", null), "Haushalt");
  assert.equal(householdTitle(null, null), "Haushalt");
});

test("an expiry reads as today, tomorrow or a date, in German time", () => {
  const now = new Date("2026-11-26T10:00:00Z");
  assert.equal(whenLabel("2026-11-27T13:05:00Z", now), "morgen 14:05");
  assert.equal(whenLabel("2026-11-26T13:05:00Z", now), "heute 14:05");
  assert.equal(whenLabel("2026-12-03T13:05:00Z", now), "3. Dez. 14:05");
});

test("only a known, different household wipes the mirror", () => {
  assert.equal(householdChanged(4, 9), true);
  assert.equal(householdChanged("4", 4), false);
  assert.equal(householdChanged(null, 9), false); // first answer after an update
  assert.equal(householdChanged(4, null), false); // no answer
});

test("the invite page and the app agree on where the code waits", () => {
  assert.equal(PAGE_KEY, PENDING_KEY);
});
