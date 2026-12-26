import assert from "node:assert/strict";
import { test } from "node:test";
import { factRows } from "./format.js";
import { hoursText } from "./hours.js";

test("opening hours: the common forms are said in German", () => {
  for (const [code, text] of [
    ["24/7", "Immer offen"],
    ["Mo-Fr 10:00-17:00", "Mo bis Fr 10 bis 17 Uhr"],
    ["Sa-Su,PH 09:30-12:00, 14:00-17:00", "Sa, So und an Feiertagen 9:30 bis 12 und 14 bis 17 Uhr"],
    ["Su[2],Su[4] 14:00-17:00", "2. und 4. Sonntag im Monat, 14 bis 17 Uhr"],
    ["Apr-Nov Sa[1],Su[3] 10:00-16:00", "April bis November: 1. Samstag und 3. Sonntag im Monat, 10 bis 16 Uhr"],
    // The hour after the month is not a day of it.
    ["May-Sep 10:00-20:00", "Mai bis September: täglich 10 bis 20 Uhr"],
    ["May 16-Sep 15: 10:00-20:00", "16. Mai bis 15. September: täglich 10 bis 20 Uhr"],
    // A closed season is a line of its own, never a claim about today.
    ["Apr-Oct Su[1] 14:00-18:00; Nov-Mar closed", "April bis Oktober: 1. Sonntag im Monat, 14 bis 18 Uhr\nNovember bis März geschlossen"],
    ["Mo-Fr 17:00+; Mo off", "Mo bis Fr ab 17 Uhr\nMo geschlossen"],
    ["Mo-Su 10:00-18:00; Dec 24,Dec 31 10:00-13:00", "Täglich 10 bis 18 Uhr\n24. Dezember und 31. Dezember: 10 bis 13 Uhr"],
    ["08:00-sunset", "Täglich 8 Uhr bis Sonnenuntergang"],
    ['Su 14:00-17:00 || "nach Vereinbarung"', "So 14 bis 17 Uhr\nNach Vereinbarung"],
    ["Mo-Th 10:00-18:00, Fr-Sa 11:00-01:00", "Mo bis Do 10 bis 18 Uhr, Fr und Sa 11 bis 1 Uhr"],
  ]) assert.equal(hoursText(code), text, code);
});

test("opening hours: one part that is not understood declines the whole entry", () => {
  for (const code of [
    "-23:00", "Mo-Su 00:00-00:00", "Mo-Su 00:00-24:59", "Tu-Su 10:00-17:00 off",
    "Mo-Fr 07:30-13:00, Sa,Su; PH off", "Mo-Fr 10:00-17:00; week 10-20 off",
    "2026 May 02-2026 Oct 04 Th-Su 14:00-18:00", "Oct 16-Apr 16: off || 00:00-24:00 unknown", "", null,
  ]) assert.equal(hoursText(code), null, String(code));
});

test("a place never shows the raw code, and links only a page that states the hours", () => {
  const row = (sources) => factRows({ facts: { opening_hours: "-23:00" }, sources }).known.find((k) => k.field === "opening_hours");
  const tower = { source_kind: "albverein-turm", url: "https://example.org/turm" };
  const wiki = { source_kind: "wikipedia", url: "https://example.org/wiki" };
  assert.deepEqual([row([wiki, tower]).value, row([wiki, tower]).href], ["Auf der Webseite nachsehen", tower.url]);
  assert.equal(row([wiki]).href ?? null, null);
  const ours = factRows({ facts: { opening_hours: "9-17, Schlüssel nebenan" }, field_layers: { opening_hours: "human" } }).known;
  assert.equal(ours.find((k) => k.field === "opening_hours").value, "9-17, Schlüssel nebenan");
});
