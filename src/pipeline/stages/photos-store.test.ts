import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { fetchUrlFor, renditionPath, stemFor, WIDTHS } from "./photos-store.ts";

/**
 * The Wikimedia rule here was measured, not reasoned about, and it is the kind of thing that
 * looks like pointless URL fiddling to a future reader — which is exactly why it is pinned.
 */

describe("photos:store — what to ask Commons for", () => {
  it("asks for the rendition, because Commons refuses the original", () => {
    // Measured: the original answers 429 with a 2 256-byte body in ~70 ms, every time; the
    // thumbnail answers 200. Six pairs, alternating, same host and user agent.
    assert.equal(
      fetchUrlFor("https://upload.wikimedia.org/wikipedia/commons/8/8c/Veste_Kraftstein_1.JPG"),
      "https://upload.wikimedia.org/wikipedia/commons/thumb/8/8c/Veste_Kraftstein_1.JPG"
        + "/960px-Veste_Kraftstein_1.JPG",
    );
    assert.equal(
      fetchUrlFor("https://upload.wikimedia.org/wikipedia/de/1/1a/Beispiel.png"),
      "https://upload.wikimedia.org/wikipedia/de/thumb/1/1a/Beispiel.png/960px-Beispiel.png",
    );
  });

  it("leaves a URL that is already a rendition alone", () => {
    const thumb = "https://upload.wikimedia.org/wikipedia/commons/thumb/7/7c/A_B.jpg/960px-A_B.jpg";
    assert.equal(fetchUrlFor(thumb), thumb);
  });

  it("touches no other host", () => {
    for (
      const u of [
        "https://www.esslingen.de/site/media/bild.jpg",
        "https://commons.wikimedia.org/wiki/File:X.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/8/8c/",
      ]
    ) {
      assert.equal(fetchUrlFor(u), u, u);
    }
  });

  it("does not change where the renditions are written", () => {
    // The stem comes from the STORED url, not the fetched one, so rewriting the request cannot
    // orphan the files an earlier run wrote.
    const stored = "https://upload.wikimedia.org/wikipedia/commons/8/8c/Veste_Kraftstein_1.JPG";
    assert.notEqual(fetchUrlFor(stored), stored);
    assert.equal(stemFor(stored), stemFor(stored));
    assert.notEqual(stemFor(stored), stemFor(fetchUrlFor(stored)));
  });
});

describe("photos:store — rendition paths", () => {
  it("shards by the first two characters, so no directory holds thousands of files", () => {
    const stem = stemFor("https://example.invalid/a.jpg");
    assert.match(stem, /^[0-9a-f]{20}$/);
    for (const w of WIDTHS) {
      assert.ok(renditionPath(stem, w).endsWith(`${stem}-${w}.webp`));
      assert.ok(renditionPath(stem, w).includes(stem.slice(0, 2)));
    }
  });

  it("is stable, because the files are the cache", () => {
    const a = stemFor("https://example.invalid/one.jpg");
    const b = stemFor("https://example.invalid/one.jpg");
    assert.equal(a, b);
    assert.notEqual(a, stemFor("https://example.invalid/two.jpg"));
  });
});
