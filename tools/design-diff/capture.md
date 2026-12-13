# Capturing the mock and the app for `diff-computed.mjs`

## The trap, first

**Browser tooling evaluates against whichever page is *selected*, and a drifted selection
captures the wrong page in total silence.** This has already cost one whole reference file: a
capture meant for the mock was taken against a `localhost:8735` tab, producing this app's own
stylesheet round-tripped through the CSSOM. It looked like a valid reference. Every difference
it reported was the browser disagreeing with itself about spelling, and a day went into
"normalising" that noise away.

So: **verify `document.location.href` inside the same call that captures, and assert it.** Not
before, not after, not by eye — a separate check can pass against a different page than the one
the capture ran on. `capture-computed.js` refuses to run without an `expectHref` and throws if it
does not match. Never widen `expectHref` to something that matches both the mock and the app.

## Why computed styles and not the stylesheet

The mock has almost no stylesheet: its `document.styleSheets` total 28 rules / 4 KB, all of it
design-composer harness CSS (`.sc-host`, `.sc-interp`, `.scp0:hover`, `#dc-root`) plus a Google
Fonts link that CORS-blocks. Every component is styled by an inline `style` attribute written by
the composer's `renderVals()`. There are no author rules to read, so a rule-by-rule stylesheet
diff cannot work in either direction — not as a limitation to work around, but as a property of
the artefact. What *is* well defined on both sides is the rendered result, so that is what is
compared.

## Where things are

- **Mock:** `C:\Users\mail\Downloads\Heute_ Four surfaces, one dataset1\WohinHeute.dc.html`,
  root element `#dc-root`. (The older folder without the trailing `1` is superseded.)
- **App:** the running dev server, e.g. `http://localhost:8735/#/heute`, root element `#app`.
- **Fixture:** `mock-computed.json` beside this file is the committed mock-side capture.

## Capturing

Open the page, open DevTools, paste the whole of `capture-computed.js` into the console, then:

```js
// mock
copy(JSON.stringify(captureComputed({ root: '#dc-root', expectHref: 'WohinHeute.dc.html' }), null, 1))

// app — name the route, so a capture of the wrong screen fails loudly
copy(JSON.stringify(captureComputed({ root: '#app', expectHref: 'localhost:8735/#/heute' }), null, 1))
```

Paste the clipboard into a `.json` file. The mock side goes to `mock-computed.json` and is
committed; the app side is throwaway and belongs in a scratch directory.

Capture **the same screen on both sides**. The mock renders one surface at a time and the app
one route at a time; comparing the mock's front page against the app's list view produces
nothing but unpaired elements.

## Comparing

```
node tools/design-diff/diff-computed.mjs <app-capture.json>
node tools/design-diff/diff-computed.mjs <app-capture.json> --ignore font-family
node tools/design-diff/diff-computed.mjs <app-capture.json> --box --verbose
```

The tool never opens a browser and has no dependencies; it reads two JSON files. Exit code is 1
when a paired element differs.

**Reading the output:**

- `DIFFERENT` is the signal. These are elements paired by their text — the same German string on
  both sides — so the pairing is trustworthy and a difference is real.
- `UNPAIRED` is not a failure and usually is not drift. The two pages show different data, so the
  mock's invented rows and the app's real ones have nothing to pair against.
- `font-family` will always differ and is the one known false alarm: the mock's webfonts
  CORS-fail, so it reports the composer's stack (`"IBM Plex Mono", monospace`, or `Arial` where
  nothing was set) while the app self-hosts under its own family names (`"Plex Mono", …`). Same
  typefaces, different names. Set it aside with `--ignore font-family` when it is in the way —
  the tool does not do that for you, because burying a real font change would be worse.
- Box size is off by default. The app draws real data where the mock drew invented data, so a
  longer German title legitimately makes a wider box. `--box` when you actually want it.

## Refreshing after the mock changes

Re-capture the mock, overwrite `mock-computed.json`, run the comparison, and treat each new
difference as either drift to fix in `public/app.css` or a value equivalence to add to
`css-values.mjs`. An equivalence is only allowed when the two spellings render identically, with
a test in `css-values.test.mjs` proving both that it is silenced **and** that a genuine
difference in the same property still survives. Leaving a cosmetic difference showing costs a
line of noise; silencing a real one ships a wrong screen.
