/**
 * The gate that decides whether a file on a Termin's page is a picture OF that Termin.
 *
 * Every URL below was collected from a real detail page — 27 distinct image URLs across 55
 * sampled events — and each test names which side of the line it fell on and why. That
 * sampling order matters more here than usual: the first draft of this gate was going to be
 * "take og:image", and the sample is what showed that nine of eleven og:images were a grey
 * placeholder. A test file written from imagination would have agreed with the first draft.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  descriptionCandidates, divsWithClass, imageCandidates, imageRefusal, stripEchoPreamble, textOf,
} from "./stages/events-detail.ts";

// ── what the CMS ships ────────────────────────────────────────────────────────────

test("everything under /fileadmin/templates/ is the CMS's, not the editor's", () => {
  // One path split separated every sampled URL correctly, which is why it is the first gate.
  for (const url of [
    "https://www.tiefenbronn.de/fileadmin/templates/img/dummy_teaser.jpg",
    "http://winterbach.hilde2-hirsch-woelfl.de/fileadmin/templates/img/dummy_teaser03.jpg",
    "https://www.gaeufelden.de/fileadmin/templates/img/dummy_teaser_home.jpg",
    "https://www.grabenstetten.de/fileadmin/templates/img/Facebook-Linkvorlage.jpg",
    "https://www.sulz.de/fileadmin/templates/img/Facebook-Linkvorlage.jpg",
  ]) assert.equal(imageRefusal(url), "template path", url);
});

test("a placeholder outside the template directory is caught by its name", () => {
  // `…/veranstaltungskalender/1637/ChangeMe` sits on the event's own path and has no
  // extension at all. It is the clearest possible statement that nobody uploaded a picture.
  assert.equal(
    imageRefusal("https://www.gaertringen.de/kultur-freizeit/veranstaltungskalender/1637/ChangeMe"),
    "placeholder name",
  );
  assert.equal(imageRefusal("https://www.x.de/media/platzhalter-2.jpg"), "placeholder name");
  assert.equal(imageRefusal("https://www.x.de/media/logo.png"), "placeholder name");
});

test("an editor's upload is kept", () => {
  // TYPO3 writes a processed derivative of an uploaded file with a csm_ prefix.
  for (const url of [
    "https://www.sindelfingen.de/fileadmin/_processed_/b/1/csm_Vorlesen_und_Basteln_to_go_6d03604dc0.jpg",
    "https://www.ammerbuch.de/fileadmin/_processed_/1/4/csm_09_Bild_timm-thaler_23b7.jpg",
    "https://www.langenenslingen.de/fileadmin/_processed_/4/6/csm_Kind_f0fc2750b4.webp",
    "https://www.neckarwestheim.de/fileadmin/_processed_/5/3/csm_GK_e1f09fcabc.png",
  ]) assert.equal(imageRefusal(url), null, url);
});

test("a scan of a registration form is a real upload and still not a picture", () => {
  // `csm_meldeformular_20260731192142_1.jpg` was among the sampled uploads.
  assert.equal(
    imageRefusal("https://www.schelklingen.de/fileadmin/_processed_/d/1/csm_meldeformular_2026.jpg"),
    "not a picture",
  );
});

test("but a Plakat is exactly the picture the family wants", () => {
  // Deliberately NOT in the refusal list: a poster for the Termin illustrates it perfectly,
  // and rejecting posters would cost far more than the occasional form does.
  assert.equal(
    imageRefusal("https://www.x.de/fileadmin/_processed_/csm_plakat-kinderfest.jpg"),
    null,
  );
});

test("an SVG at this size is a logo or an icon, never a photograph", () => {
  assert.equal(imageRefusal("https://www.x.de/fileadmin/user_upload/wegweiser.svg"), "not a photograph");
  assert.equal(imageRefusal("not even a url"), "not a photograph");
});

// ── what the page offers, and in what order ───────────────────────────────────────

test("a body image is preferred to og:image, because og:image is the site's banner", () => {
  // On these sites og:image is whatever the template hands social media. The in-content
  // figure is the one an editor placed in the article.
  const html = `
    <meta property="og:image" content="/fileadmin/templates/img/dummy_teaser.jpg">
    <div class="ce-gallery ce-border hw_ce-gallery">
      <img src="/fileadmin/_processed_/4/6/csm_Kind_23b9b4d85d.jpg" alt="">
    </div>`;
  const found = imageCandidates(html, "https://www.langenenslingen.de/kalender/12/kinderfest");
  assert.deepEqual(found, [
    "https://www.langenenslingen.de/fileadmin/_processed_/4/6/csm_Kind_23b9b4d85d.jpg",
    "https://www.langenenslingen.de/fileadmin/templates/img/dummy_teaser.jpg",
  ]);
});

test("relative sources are resolved against the page they were found on", () => {
  const found = imageCandidates(
    `<meta property="og:image" content="/fileadmin/x/csm_a.jpg">`,
    "https://www.dornstadt.de/freizeit-erlebnis/veranstaltungskalender/506/kindertriathlon",
  );
  assert.deepEqual(found, ["https://www.dornstadt.de/fileadmin/x/csm_a.jpg"]);
});

test("the same file listed twice on one page is one candidate", () => {
  const html = `
    <div class="ce-textpic"><img src="/f/csm_a.jpg"></div>
    <meta property="og:image" content="/f/csm_a.jpg">`;
  assert.deepEqual(imageCandidates(html, "https://www.x.de/p/1/a"), ["https://www.x.de/f/csm_a.jpg"]);
});

test("a page with no image at all yields nothing rather than something", () => {
  assert.deepEqual(imageCandidates("<html><body><p>Kein Bild</p></body></html>", "https://www.x.de/p"), []);
});

// ── the text half: which blocks come off a page at all ────────────────────────────
//
// Two whole pages are checked in, exactly as they were served on 2026-09-02, minus their
// <script>, <style>, <svg> and comments. They are the pages the labelled set was built from,
// so an extractor change that silently stops finding a description fails here rather than in
// three months when a card is blank.

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("hw_typo3: the description comes out, the town hall's address does not", () => {
  const html = fixture("dornstadt-sonntagscafe.html");
  // The address block IS on this page — this is the Dornstadt block findings.md names as the
  // worst possible card. It lives outside `hw_fe__show_wrapper`, which is the entire argument
  // for the narrow scope: 100% precision instead of 97.6%, at identical recall.
  assert.ok(html.includes("Kirchplatz 2"), "the fixture must still contain the trap");
  assert.ok(html.includes("Telefonnummer"), "the fixture must still contain the trap");
  const blocks = descriptionCandidates(html, "hw_typo3");
  assert.equal(blocks.length, 2);
  assert.ok(!blocks.some((b) => b.includes("Kirchplatz")), "address block must be out of scope");
  assert.ok(!blocks.some((b) => b.includes("Telefonnummer")), "address block must be out of scope");
  assert.ok(blocks[1]?.startsWith("Wir laden Sie ein, von 14.30 bis 17 Uhr bei Kaffee und Kuchen"));
  // The other block is the field echo, and it is offered rather than dropped here on purpose:
  // deciding belongs to the gate, which refuses it as `field_echo`.
  assert.ok(blocks[0]?.startsWith("Veranstalter Ü50 aktiv"));
});

test("nested divs are followed to the matching close, not to the first </div>", () => {
  // A lazy `[\s\S]*?</div>` truncated ten sampled descriptions mid-sentence, because TYPO3
  // nests up to three divs inside ce-bodytext. This is that bug as a test.
  const html =
    '<div class="ce-bodytext"><p>Erster Satz.</p><div class="inner"><p>Zweiter Satz.</p></div>' +
    "<p>Dritter Satz.</p></div>";
  assert.deepEqual(divsWithClass(html, "ce-bodytext"), [html]);
  assert.equal(textOf(html), "Erster Satz.\nZweiter Satz.\nDritter Satz.");
});

test("a class is matched as a whole token, so hw_ce-bodytext-teaser is not ce-bodytext", () => {
  const html = '<div class="hw_ce-bodytext-teaser"><p>Teaser.</p></div>';
  assert.deepEqual(divsWithClass(html, "ce-bodytext"), []);
});

test("textOf keeps the CMS's line breaks, because the gate counts contact LINES", () => {
  // Collapsed to one line, `Telefonnummer: 07348 9867-0` hides inside a paragraph and the
  // gate's 60%-contact-lines rule can no longer see it. The newlines are load-bearing.
  const html = "<p>Gemeinde Dornstadt<br>Kirchplatz 2<br>89160 Dornstadt</p>";
  assert.equal(textOf(html), "Gemeinde Dornstadt\nKirchplatz 2\n89160 Dornstadt");
});

test("contao_epoch: date, time, title and story arrive as ONE block", () => {
  const html = fixture("walddorfhaeslach-bilderbuchkino.html");
  const blocks = descriptionCandidates(html, "contao_epoch");
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0]?.startsWith("Freitag, 11.09.2026\n15:00 Uhr\nBilderbuchkino"));
  assert.ok(blocks[0]?.includes("Es ist ein ganz normaler Tag, bis plötzlich"));
  // Contao's own disclaimer, 24 characters, on all twelve of that town's pages.
  assert.equal(blocks[1], "alle Angaben ohne Gewähr");
});

test("a family whose markup was never sampled yields nothing rather than a guess", () => {
  // ADR 0002: an extractor that cannot tell a description from an address block declines both.
  // `kommone_ics` and `jsonld` have no measured wrapper here and their own stages elsewhere.
  const html = fixture("dornstadt-sonntagscafe.html");
  assert.deepEqual(descriptionCandidates(html, "kommone_ics"), []);
  assert.deepEqual(descriptionCandidates(html, "jsonld"), []);
});

test("a hw_typo3 page without the wrapper yields nothing, rather than the whole page back", () => {
  assert.deepEqual(
    descriptionCandidates('<div class="ce-bodytext"><p>Irgendein Seitentext.</p></div>', "hw_typo3"),
    [],
  );
});

// ── the Contao echo, trimmed ──────────────────────────────────────────────────────

test("stripEchoPreamble removes the date/time/title run and stops at the first real line", () => {
  const html = fixture("walddorfhaeslach-bilderbuchkino.html");
  const block = descriptionCandidates(html, "contao_epoch")[0] ?? "";
  const trimmed = stripEchoPreamble(block, "Bilderbuchkino „Das Apfelgeheimnis von Haus Nr. 8“");
  // AUSGEBUCHT is the first line that is not the calendar row repeated, and it is exactly the
  // kind of thing a family needs, so the trim stops there rather than at the prose.
  assert.ok(trimmed.startsWith("AUSGEBUCHT\nDie Veranstaltung ist ausgebucht!"));
  assert.ok(!trimmed.includes("11.09.2026"));
});

test("stripEchoPreamble leaves a block that is ONLY its own echo completely alone", () => {
  // Trimming this to "" would turn a refusable stub into a plausible-looking one. A block with
  // nothing but the calendar row must stay whole so the gate can refuse it as a field echo.
  const echo = "Sonntag, 20.09.2026\n15:00 Uhr\nKaffeenachmittag";
  assert.equal(stripEchoPreamble(echo, "Kaffeenachmittag"), echo);
});

test("the trim measured over the labelled set: 27 blocks, none of them prose", () => {
  // Measured, not assumed. Of 185 labelled blocks the trim changes 27 — 26 Contao and one
  // hw_typo3 whose author began with the title — and in every case the removed run is date,
  // time, recurrence or the title itself. Zero blocks lose a sentence. That is why it ships.
  const labelled = JSON.parse(fixture("prose-gate-labelled.json")) as {
    blocks: Array<{ kind: string; title: string; text: string }>;
  };
  let changed = 0;
  for (const b of labelled.blocks) {
    const trimmed = stripEchoPreamble(b.text, b.title);
    if (trimmed === b.text) continue;
    changed += 1;
    const removed = b.text.slice(0, b.text.length - trimmed.length);
    for (const line of removed.split("\n").filter((l) => l.trim() !== "")) {
      const isEcho =
        line.trim().toLowerCase() === b.title.trim().toLowerCase() ||
        /^\d/.test(line.trim()) ||
        /^(?:Mo|Di|Mi|Do|Fr|Sa|So)[a-zä]*,/.test(line.trim());
      assert.ok(isEcho, `trim removed a line that is not an echo: ${JSON.stringify(line)}`);
    }
  }
  assert.equal(changed, 27);
});

// ── which Termine are read at all ─────────────────────────────────────────────────

test("details are fetched for events open to everyone too, never for refused ones", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdirSync } = await import("node:fs");
  const { fetchEventDetails } = await import("./stages/events-detail.ts");
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  const insert = db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary, starts_at,
                        url, family_ok, first_seen_at, last_seen_at)
     VALUES ('hw_typo3', ?, 'Grafenberg', 'Termin', 'termin', 'schon da', '2099-06-01T10:00:00', ?, ?,
             '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  );
  for (const ok of [0, 1, 2]) insert.run(`x${ok}`, `https://www.grafenberg.de/termin-${ok}`, ok);

  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input instanceof Request ? input.url : input));
    return new Response(String(input).endsWith("/robots.txt") ? "" : "<html></html>", { status: 200 });
  }) as typeof fetch;
  try {
    await fetchEventDetails(db);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(asked.sort(), ["https://www.grafenberg.de/robots.txt", "https://www.grafenberg.de/termin-1", "https://www.grafenberg.de/termin-2"]);
});
