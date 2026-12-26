import assert from "node:assert/strict";
import { test } from "node:test";
import { pushMessage } from "./notifs.js";

test("a switch that went back says why in plain words, for every reason push-client.js throws", () => {
  for (const [thrown, ios, said] of [
    ["Dieser Browser kann keine Benachrichtigungen empfangen.", false, /Dieser Browser kann keine Erinnerungen/],
    ["Dieser Browser kann keine Benachrichtigungen empfangen.", true, /Home-Bildschirm/],
    ["Benachrichtigungen brauchen die https-Adresse.", false, /mit https beginnt/],
    ["Benachrichtigungen wurden nicht erlaubt.", false, /in seinen Einstellungen/],
    ["Auf dem Server sind keine Push-Schlüssel hinterlegt.", false, /noch nicht eingerichtet/],
    ["GET /api/push/config -> 502", false, /in ein paar Minuten/],
  ]) assert.match(pushMessage(new Error(thrown), ios), said);
});
