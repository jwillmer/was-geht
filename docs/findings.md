# Findings

Things we learned the hard way, so the next agent does not pay for them twice.

**How to use this file.** Skim it before proposing work on sources, photographs or models.
Every entry was *measured*, not reasoned about: where a number appears it came from a run
against the real corpus. **To add one**, keep it to two to four lines — what was tried, what the
measurement said, what follows. More room than that means an ADR (`docs/adr/`) or a note beside
the code. Delete an entry when it stops being true; a file too long to read in full is skipped.

---

## Rights and hosts

**A picture without a known licence is shown to nobody, and no credit is ever invented for one.**
Early on, while this was one family's private tool, stages collected pictures from Google Maps,
Bing and ordinary web pages as `rights = 'unverified'` (licence and author NULL, `source_url`
kept). The app now serves only `rights = 'free'`, to everybody including the operator's own
household, and `photos:purge-unverified` deletes the rest, rows and files. `free` means a genuine
licence and a named author, from Commons or the destination.one pool. **Never launder an unverified
image into `free` by inventing a credit**; that is how the last mess was made. Do not run
`photos:web` or `photos:maps` to fill cards: nothing they store can be shown. `towers` takes facts
from the Schwäbischer Albverein but no prose and no photographs, because facts are not
copyrightable and paragraphs and pictures are.

**robots.txt is binding, four hosts are settled, and an excluded host is a town's ANSWER rather
than a candidate to skip.** `leo-bw.de` and `reutlingen.de` disallow `ClaudeBot` by name,
`tempus-termine.com` and `frontdesksuite.com` disallow everything; all four are off-limits even
for one-off probes, with no cache, mirror or aggregator standing in. (Reutlingen was first
excluded for a trailing catch-all `User-agent: * / Disallow: /`. Checked 2026-11-26: that group
is gone; the file now allows search bots and disallows `GPTBot`, `ClaudeBot` and
`Google-Extended` by name, and a `ClaudeBot` group binds us, so it stays excluded for that
reason.) Check robots before the first fetch, merging every `User-agent: *` group per RFC 9309,
so a trailing catch-all cannot hide behind a generous first group. **A named group binds us too, and reading only the
wildcard missed the biggest host of all:** probing all 169 municipal hosts (the live DB caches
67 of them; the rest was a run against a copy) found **7 naming `ClaudeBot`, one of which
disagrees with the wildcard** — `www.stuttgart.de`, 115 published outings and the largest in
the corpus, allows `*` and disallows `ClaudeBot`. Nothing has ever fetched it, so this is
prospective. `robotsAllows` now needs BOTH readings to permit us, honours `was-geht` (the token
we actually put on the wire), ends a header block at any directive, and matches mid-pattern `*`
and terminal `$` — dropping a rule you cannot parse is the permissive direction, and 542 cached
rules carry one. Stricter than the RFC on purpose: under the RFC a generous named group re-opens
what a trailing catch-all closed. It changes 0 decisions over all 64 configured calendar URLs
and all 67 cached hosts. Falling through the exclusion instead resolved
"Reutlingen" to `gemeinde-reutlingen.de`, a different Reutlingen and the same failure class as a
wrong-place photograph, so a resolved host must name that municipality in its `<title>` or
`og:site_name` first: `www.stetten.de` is a care provider in another Stetten.

**Dead ends, so nobody re-probes them:** `outdooractive.com` returns 404 to anonymous GETs
(12/12); Europeana returns 403, the old demo keys are gone; Openverse and Flickr yielded nothing
usable for this region.

**The weather source is Bright Sky over DWD open data — keyless — and it has two date traps.**
`api.brightsky.dev` needs no key, registration or account (MIT, wrapping Deutscher
Wetterdienst); nearest reporting station to Eningen is Metzingen at 7.6 km, the forecast point
Reutlingen-Betzingen at 5.1 km. `date` is interpreted in the requested `tz`, so always pass
`tz=Europe/Berlin` and compute the BERLIN calendar day — at 22:00 UTC the Berlin day is already
tomorrow. And `date=X&last_date=X` returns roughly one row: pass the NEXT day as `last_date`,
then filter back down.

**Municipal calendars are a few platform families, not 218 websites, and two gates decide how
many.** 71 of 218 municipalities inside the hour publish a machine-readable calendar, where
destination.one had none inside 45; one TYPO3 template covers 54 and komm.ONE serves real ICS
*with a full `LOCATION`*. One parser per family, never per town, and per-town counts are a FLOOR
(that template paginates at ten). The gates: "contains a date" is not "is a calendar" — a single
`<time>` scored 90, of which 16 were one event DETAIL page, so a town needs two or more distinct
FUTURE dates on titled elements (90 → 74); and "serves valid ICS" is not "has a feed" — three
towns served one event's own `.ics`, an exhibition, an event and a training course (74 → 71).
Since 2026-11-26 the harvest follows that template's own "Seite weiter" pager until the 60-day
window is covered, a page brings nothing new, or 8 pages (`HW_MAX_PAGES`): at most 432 page
requests a night for the 54 towns instead of 54. A recurring Termin is printed once per date
under one record id, so only its nearest upcoming date is stored.

**Surveyed 2026-11-26.** Schelklingen's configured address was the empty sub-calendar of its
district Hütten (nothing delivered since 2026-09-02); its main calendar on the same template
gives 10 records a page and is used now. Pfullingen and Metzingen run the hitcom "ceasy" system,
whose list the browser loads from `/api/event/list/event-appointment`; it is read as `hitcom_api`
(token off the calendar page each run, 24 cards a page, stop at `meta.total`, the window or 8
pages). The survey's "series card dated at its first Termin" was wrong: every occurrence is its
own card with its own appointment id, and "4 Termine" is only a count. The list STARTS IN THE
PAST (Metzingen's page 1 opened on 31 July for a fetch on 26 November, 126 cards in all), so a
town costs 3 (Pfullingen) to about 7 (Metzingen) requests a night. Cards carry no venue,
organiser or category; `buckets` are list-wide and not attributable to a card.
Tübingen's own site has no event database; Kulturnetz Tübingen e.V.'s iCal feed is used instead
(`tec_ics`, 23 events, page 1 reaches past the 60-day window, its `Family Fun` category is on
adult evening events and is not read as an audience). Winnenden's feed really holds only 4
events; its HTML list is not compared yet. `tuebingen-info.de` answers 403 even for robots.txt
and is not used.

**KILLED: municipal websites do not describe their own outings, so their sitemaps cannot fill
the summary gap.** Of the 567 published outings with no summary, only **144 sit in a town
whose site both permits us and publishes a sitemap** — 301 are in towns with no XML sitemap at
any of 11 probed paths and none declared in robots.txt, 64 are refused by robots, 58 have no
resolvable municipal host. Inside the reachable half it collapses further: **1 151 sitemap URLs
fetched across 14 towns covering 78 of those outings produced 4 pages whose title names the
outing**, and one of the four is a news item about antenna work on the tower. A municipal
sitemap is a NAVIGATION TREE — Pfullingen's 150 URLs are Rathaus, Amtsblatt and Bürgerservice,
and its whole `/Entdecken` section is 9 hub pages with no Sagenweg among them. Projected yield
is 7–9 summaries of 567 for thousands of fetches from strangers' servers. Do not rebuild this.

**A venue's own calendar is a different source class from its town's, and it is the one with
the events.** Beuren the municipality publishes 10 events and none is the Freilichtmuseum's,
which runs 165 dated rows on its own site. A config row NAMES the outing, so the attachment is
by identity rather than by coordinate — the 59% that killed destination.one events does not
apply — and the row carries the venue's real coordinate (`coord_precision = 'venue'`).

**That page prints no year, and the weekday it prints is the check.** `SO 29.03.` fits only the
years where 29 March is a Sunday, so the year is deduced and verified rather than guessed: 150
of 150 rows resolve uniquely in a three-year window, 132 repeat the date in their URL slug and
all 132 agree. The one refusal is `SO 17.05`, missing its trailing dot — a stray is a refusal,
not a repair.

## Photographs

**Headless Chrome is served a *different* Google Maps page.** Measured on one place: 14
photographs headful, 1 headless, so `photos:maps` runs headful at
`--window-position=-32000,-32000`. Do not "simplify" it back — and do not read that 14 as the
yield: across the corpus the stage means 1.41 accepted photographs and never more than 3, the
gap being the accuracy gate working.

**Three is the floor, eight is the ceiling.** `MIN_IMAGES_PER_OUTING` decides which cards
still need work, `MAX_IMAGES_PER_OUTING` is what a stage may fill to. Neither is ever a reason
to relax an accuracy gate.

**Wrong-place photographs are the failure mode that matters**, not missing ones: a family that
drives forty minutes to a picture that was never of that place has been misinformed. Matching on
the settlement token alone put two other Burg Mühlhausens (300 km and 150 km away) on Mühlhausen
im Täle; the shipped rule requires every discriminating municipality word to be carried.

**The `og:image` channel was killed on a number that was too small, and re-measuring revived
it.** This entry used to read "73% wrong-place" — that was **8 of 11 outings**, one pick each,
from a 36-outing sample of the least documented places. Over **260 outings, 203 candidates, 201
hand-labelled**, the ungated channel is **46% wrong per pick, 35% per outing** (45% per outing in
the endorsement-0 half, where the old number came from); 8-of-11 spans 39–94%, so the two never
conflicted — it was simply not enough evidence to kill a channel with, and it did. What brought
it back is that the channel turned out to be gatable: a model judging, from fetched page text
alone, whether the page is about THIS place in THIS municipality — after refusing any page whose
own coordinate is over 5 km away — gives **0 wrong of 102 picks across 65 outings, keeping 102 of
109 correct photographs** (upper bound ~3%, bar 1-in-10). Tier 0 does not reach it: the
coordinate check alone leaves 35% (55 of 201 pages publish one), requiring one costs 87 of 109
correct pictures, and the best pure-code rule is 9% per pick and still loses 24.

**Commons full-text SEARCH reaches a fifth of what the coordinate stages can see, and the
well under it is shallow.** Asking Commons which files MENTION an outing — not guessing a
category, which is the version that was killed — then refusing everything whose filename
carries no distinctive word of the name, whose own coordinate is over 5 km away, whose title,
caption or categories never name the municipality or district, or which the cloud judge will
not call this place: over all **428 zero-image outings, 21 gained a picture, 48 pictures, 0
wrong-place and 2 wrong-subject** (both a street sign and a playground on one `Keltengrab`),
against a bar of one in ten. The limit is the corpus, not the gate: 187 of the 428 got no hit
at all and 98 more have no name that could identify one place, because a place nobody has
written about is a place nobody has NAMED — "Grabhügel", "Waldspielplatz", "Römerstraße".

**The municipality has to be in the FILE's own words, and asking that first is what makes the
judge affordable.** Before that gate the judge was asked 98 times over 45 outings and refused
137 of 140 candidates, all the same shape: the Römerstraße in Winterthur, the Keltengrab in
Kilchberg, mini-golf in Niagara Falls. Requiring the file's title, caption or categories to
name our municipality or district — ANY word, since "Sirnauer Hof bei Esslingen" must survive
"Esslingen am Neckar" — cut 74 model calls over 428 outings and changed no picture stored. It
is a PRE-filter and never an acceptance: `Burg Mühlhausen` still passes it, and is still
answered by the coordinate veto and the judge.

**`colimit` defaults to TEN and caps across the whole request, exactly like `imlimit`.**
Measured: `prop=coordinates` on twenty geotagged files answered for ten and handed back a
`cocontinue`. A geographic veto reading that response silently stops running for everything
ranked eleventh and below — the files look like files that publish no coordinate. Pass
`colimit=max` beside `cllimit=max`.

**Widening a web search is not free.** Raising `RESULTS_CONSIDERED` from 12 to 30 moved the
dud rate from about 1-in-10 to 1-in-3. Declined.

**Ask Wikimedia in batches, minding two traps.** `titles=A|B|C` / `pageids=` take up to 50,
but responses come back keyed by page id **not in request order**, and `imlimit` caps across the
whole request rather than per page.

**We were hotlinking every picture, and the sizes were absurd.** Measured over the distinct
URLs in the corpus: `wikimedia` 1 732 URLs at a 225 KB mean (already 960px thumbnails), `web`
1 345 at 560 KB, `destination_one` 15 at 905 KB with one at 1 357 KB, `press` 5 originals with
no content-length at all. A list row paints its picture 96 CSS px wide and was downloading a
900 KB original to do it — from somebody else's server, once per row, on every visit.
`photos:store` fetches each URL once and renders 480px and 1080px WebP: **16.6 MB in, 5.7 MB
out** on the first 37, a row thumb from ~450 KB to **33 KB** and a hero to **125 KB**.

**Content-type is not evidence about a picture; the first bytes are.** The Freilichtmuseum
Beuren serves its press photographs from a `/download/?file=` endpoint as
`application/octet-stream` with `Content-Disposition: attachment` - ordinary JPEGs that a
content-type gate threw away, and they were exactly the five pictures the museum published of
itself. Sniff the magic number instead: it also refuses an SVG that a server labels `image/png`,
which the header check could not.

**Wikimedia 429s a steady 2.5 requests a second, and a stage with no retry called that a
failure.** The first full `photos:store` run reported 1 183 of 3 060 pictures as fetch failures.
Sampling them found `429 Too Many Requests` with a 1 966-byte HTML body - not dead URLs, a host
asking us to slow down. The stage now backs off per host, honouring `Retry-After` where it is
sent, and counts a give-up separately from a failure, because a run that cannot tell a refusal
from a "not right now" throws away a third of the corpus and reports that it finished.

**7 rows in `image.url` hold a Commons PAGE url rather than a file url** -
`commons.wikimedia.org/wiki/File:Stadtmuseum_Nuertingen.jpg`. They return HTML, so the client's
`onerror` has been silently removing them from cards all along. Invisible rather than wrong,
which is why nothing noticed.

**Storing a copy is not acquiring a right.** A purge has to remove the rows and the files:
`photos:purge-unverified --apply` does both, after a backup. Deleting only the rows would leave the
files on disk and make the sentence "we deleted them" true about the database and false about
the machine.

**Sorting pictures by rights first put the worst one on the card.** The Freilichtmuseum Beuren
has eight images and led with a stone ornament over a doorway, because `rights='free'` outranked
everything and the five press photographs of the museum in use are `unverified`. Rights decide
what we may DO with a picture, not whether it depicts the place. Both ladders now sort
`is_primary`, then tier (`family` > `press` > `destination_one` > `wikimedia` > `mapillary` >
`flickr` > `web`), then rights, then id. This changes the order, never the permission: since the
app went public an unverified picture is not served at all, whatever its place in the ladder.

**A Termin now carries every picture it can reach, not just the best one.** `EventCard.images`
is the whole ladder — its own, then the venue's, then the organiser's — capped at 6, each entry
carrying its OWN `subject` so the gallery cannot label the museum's Schäfertage photograph as a
picture of this Wednesday's Bastelnachmittag. One extra query per page, split by id in JS: a
correlated subquery per row is the shape that made `/api/outings` take 358 ms.

**Measured after the change (28-day window, 101 Termine):** 67 with a picture, 7 with more than
one, and **zero galleries that mix subjects**. That last number is the interesting one. Only 44
of 2 517 upcoming events resolve to an outing, and those 44 are exactly the ones the portals
published no image for — so "its own picture AND the venue's" is a case the corpus does not
currently contain. The mechanism is right and covered by tests; the corpus is the limit.

**Host pictures are one row.** `image.host_key` is populated for exactly ONE of 64 hosts. Every
borrowed event picture in the corpus therefore comes through `outing_id`, not through the
organiser. If an event's picture is to come from its Veranstalter — the standing goal's fallback
— that table has to be filled first; nothing downstream is missing.

**A whole-arc-minute coordinate is a gazetteer placeholder, and 14 outings sit on one.**
`ABS(lat*60 - ROUND(lat*60)) < 1e-6 AND ABS(lon*60 - ROUND(lon*60)) < 1e-6` finds them in one
statement, no network. Seven were published, and every one is anchored on a Wikidata cave or
lake item whose P625 was imported at one-arc-minute precision — up to ~925 m north–south and
~620 m east–west at this latitude. The cards look like the corpus's best: five carry an
endorsement of 4 or more and five have both a summary and a picture.

The proof that this is a real defect and not a rounding quibble is **#750 Pfaffensee**. Its
cluster members are Pfaffenwaldring 31 and 38–40 and two playgrounds — the University of
Stuttgart Vaihingen campus, 230–450 m from the placeholder point. The lake is about 1.5 km
west, in the Rotwildpark. The clustering did nothing wrong; it attached what was actually at
the coordinate it was given. It also explains why that outing's Wikidata P18 is
`Stuttgart_Uni_Vaihingen_campus_05.jpg`.

**And we cannot repair them from our own data.** Not one of the seven has a cluster member that
IS the subject: Friedrichshöhle's neighbours are two benches, a picnic site and a fast-food
stand; Bettelhöhle's is a playground 421 m away; Karlshöhle and Schwedenhöhlen have no other
member at all. Moving the point to the nearest member would be guessing, so nothing was moved.
The fix, when it is written, is a re-geocode by name through Nominatim — the same channel
`events:geocode` already uses — accepted only when the result lands within a few kilometres of
the placeholder. Until then these seven are the corpus's worst rule-1 exposure: complete-looking,
well-endorsed cards that navigate the family to a point up to a kilometre off, in forest.

**`poi.tags.wikidata_class` is a snapshot and it can assert the opposite of the source.** Burg
Wendlingen's stored class is `Q109607` (*Ruine* — a decayed structure, so something stands).
Live Wikidata says `P31 = Q1015644` (*Burgstall* — "site of a former castle, of which less
remains than ruins"). Checked with one `wbgetclaims` call. Do not build a "has anything
survived" rule on the stored column.

**58 published outings retired in one pass, and 34 of the 58 were provable from tags we already
held.** A sweep of the 237 imageless outings and the 32 whose anchors all refuse entry. What the
anchor's own OSM tags settled, with no network at all: 10 route relations (including a scheduled
bus line and a cross-country ski piste, both filed under `hoehle` because of their names), 6
ways (two residential alleys, a Stuttgart staircase named after a cave 35 km away, two copies of
one farm track), 9 `information=guidepost` signposts, 2 `information=board` panels, a GSM-R
radio repeater three levels under a railway tunnel published as "Wildpark (Stuttgart)", a
five-storey car park, a public toilet, two restaurants, and an outing anchored on a numbered
forest marker plate rather than on the cave beside it. The other 24 needed a page read.

**Two discriminators that looked equally good and were not.** `information=guidepost` is
**9 of 9** — a Wegweiser's name is the place it POINTS AT, and the card sends the family to the
post. `information=board` is **2 of 10**: most boards are real trails mapped at their info
panel. Same tag key, opposite verdicts. Likewise `highway=*` on the anchor needs `AND NOT
leisure` or it sweeps in three genuine Barfußpfade (6/7 with the guard, 7/10 without).

**"Every access-stating anchor refuses entry" is not an exclusion rule.** 16 of the 32 carry the
refusal on a POI that is not the card's subject — a bunker beside a Schloss, a fenced goat pen
beside a petting zoo, an allotment beside a barbecue hut — and 9 of those 16 are genuinely
visitable. A 28% false-condemn rate. The tag has to be read against the anchor that carries the
outing's name.

**The name is the ceiling on what any photo or description channel can reach.** 64 of the 237
imageless outings are named with a bare category word plus a bracketed town — `Grillplatz
(Stuttgart)`, `Waldspielplatz (Asperg)`, `Wildgehege (Göppingen)`. There is no string to
search. That caps the achievable yield of "photograph the rest" at roughly 100 of 237 before
any gate runs, which is the same sentence as *a place nobody has written about is a place nobody
has NAMED*, arriving from the other direction.

**A sixth host disallows `ClaudeBot` by name: `feuerwehr.stuttgart.de`** — wildcard group says
`Allow: /`, exactly the `www.stuttgart.de` shape. And `www.bietigheim-bissingen.de` serves an
HTML page at `/robots.txt` **with a 404 status**: allow-all in effect, but the shape that breaks
a naive parser.

**`prop=extracts&explaintext` does not batch.** `exlimit=20` is silently ignored for full
extracts: an 11-title request returned one article and ten empty extracts that look exactly like
"no article exists". One title per request, 1.1 s apart.

**KILLED: the municipal facility register (`ceasy`) is real, machine-readable, coordinate-
carrying — and reaches almost nobody.** The `cEasy` municipal CMS publishes
`/ceasy/rest/usage/sat/items/tree?endpointId=leisureFacility` (also `tripDestination`,
`publicLocation`, `route`): every Spielplatz and Grillstelle as JSON with `position.lat/lng` and
a `publishUrl` whose page carries the town's own photograph. Probed **136 municipalities** of the
301 imageless published outings (`www.<slug>.de`, robots first): **22 run it, covering 55
outings**; a second pass on 18 bad slug guesses added 2 hosts and 2 outings. Of **60 outings, 28
have a facility within 150 m and 17 within 50 m**, of which **15 pages carry a record
photograph** — and hand-labelling those 15 gives roughly **half wrong** (`Grillstelle Filsenberg`
→ *Aussichtspunkt Teufelsloch*, `Hartwaldspielplatz` → *Skatebowl in der Talaue*, `Burg
Buttenhausen` → *Friedhof Buttenhausen*). The strictest gate that survives — ≤50 m, a
distinctive word shared with the facility title, a record image that is not the template banner
— leaves **3 certain pictures, 3 marginal and 1 wrong, out of 301**. Not worth a stage. Robots is
NOT what kills it: 169 of the 301 sit in a town whose robots allows every image path, 59 in the
TYPO3 `Disallow: /*.jpg$` shape, 5 refused, 29 off-limits.

**`photos:web` had not run since 2026-08-30 and its `og:image` half had never run at all — and
running it over the imageless tail measured 3 duds in 8.** Run 67's stats carry no `og*` keys, no
Bing search survives in `fetch_cache`, and 267 of the 301 target outings sit in the stage's own
selection. A real run over the first 150 (2026-09-02, `pipeline_run` 221): **87 pictures, 15 of
them `og`, 921 pages opened, 326 refused by robots, 104 outings refused by the name gate — and
only 8 outings gained a FIRST picture.** Hand-read, 5 of those 8 are right and **3 are wrong**:
`Kirnbachfall` got a photograph of the Olgahain from a page about a tour past both;
`Barfußpfad (Tübingen)` got a Barfußpfad in Talheim 19 km away, admitted because the GEA URL
path says `kreis-tuebingen` — **the municipality gate accepts the DISTRICT name**; and
`Mithras-Tempel` got `fotos.verwaltungsportal.de/mandate/logo/gross/…`, the town's masthead,
which `rejectedBoilerplate` scored 0 for all run. 38% per outing on this population, against a
1-in-10 bar. The channel is fine where it was measured and is not safe at the bottom of the
endorsement ladder; those two gates are what to fix before re-running it here.

## A tourism portal's own place pages, and the picture that is not of the place

**Measured 2026-09-02.** A single lead — one URL — reopened a channel that the
open-data API had reported as empty, and the way it was verified is the transferable part.

The record for `Wasserspielplatz Hörschwag` is in the destination.one open-data pool, it is our own
anchor (`DD2A7F21…`), and its `media_objects` is `[]`. That is a true statement about **the
open-data experience**, not about the pool: `schwaebischealb.de` renders the same record through a
toubiz widget against `mein.toubiz.de`, whose `/api/v1/article/<uuid>` route wants the portal's own
API token. What needs no token is the page's `og:image`, and `robots.txt` allows `/attraktionen/`.
Dropping `experience=open-data` altogether returns **count 0** — the parameter is required, not a
filter that can be widened. The `detail/ET2014A.json` endpoint recorded in older `source_url`
values answers 200 with **zero bytes**; it is a citation we construct, not a route that serves.

The portal sitemap lists 5 935 attraction pages. Of 341 published cards with no picture at all,
**20** slugify onto one. That is the whole pool — worth doing by hand, and too small to justify a
gate whose false-condemn rate could never be measured at n=20.

Four independent things were checked, and each removed a different way of being wrong:

1. **Is it a place page, or a fallback?** 19 of 20 carry an `og:image` and **no image id repeats**.
   A shared image would have meant a portal-wide default and killed the channel outright.
2. **Does the page describe our place?** Title and description only — a name argument, which is
   exactly what put a Barfußpfad 19 km away onto #4825.
3. **Does an independent dataset with COORDINATES agree?** Asking ET4 by the portal title first
   looked like a refusal for Hörschwag — because that record is titled **in English** (`water
   playground Hörschwag`), so a German title matches nothing. Asking by **coordinate** instead, and
   proving identity from the record's own text rather than its name, confirmed **10 of 20** within
   300 m at 60–100% text overlap. The 9 OSM-anchored candidates have no open-data record within
   300 m at all: not a refusal, just no second opinion available.
4. **Look at the pictures.** This is the step that paid, and the one the first three cannot replace.

**A verified page does not imply a photograph of the place.** Three of the nineteen are studio
stock standing in for a category: a picnic basket with flowers and an open book (#5185), a close-up
of sausages over embers (#5203), a putter and a purple ball on turf (#3221). Every automated gate
above passed them — the page really is that place's page, the image really is unique to it. They
are detectable only by looking. Note what they are *not*: they send nobody anywhere wrong, because
the coordinates come from our own anchor and never from the portal. The harm is subtler and still
real — a decorative symbol read as *this is what the place looks like*.

The opposite showed up too, and is the cheapest identity proof there is: #4359 `Feuerwehrmuseum
(Kirchheim unter Teck)` is a red engine lettered **KOLB & SCHÜLE AG KIRCHHEIM u. TECK**. The
photograph states its own provenance.

**Result: 16 pictures onto published cards that had none, 341 → 325.** No licence is stated on the
page or in the record, so all 16 are `rights='unverified'` with the source page kept, and the
public app does not show them. Width is not
signed into the media URL: `w=500` in the `og:image` becomes `w=1200` for 1200 px and ~250 KB.

### Why we had not found it before: we asked for a thumbnail and measured the thumbnail

The portal was never undiscovered. `photos:web` reached it on 2026-09-02 at 18:52 and ran `og-extract`
over the exact pages this channel now uses — `grillstelle-hoheaecker`, `-farrenberg`, `-riedernberg`,
`-filsenberg`, `-dreifuerstenstein`, `-kaelberauchtert`, `spielplatz-bei-der-gottlieb-ruehle-schule`.
The extraction was perfect: right title, right description, right image URL, all still in
`fetch_cache`. It stored nothing, from that host, ever.

**`MIN_WIDTH` is 640. The portal publishes its `og:image` at `?w=500`, which is 500x375.** Every
picture was measured four pixels of width short of the bar and dropped — and dropped *silently*,
because the size test was a bare `continue` inside `usableOgImage` with no counter behind it. The og
channel reported `pages opened 921, stored 15` and no number anywhere said why the other 906 went.
The width was never a property of the file: the same URL at `w=1200` is 1200x900, and the `hash`
parameter signs the media id, not the size.

A second gate would have capped it anyway: `MAX_PER_HOST = 2`, a variety rule written for search
results, applied to a regional portal that holds a place page for **99** of our published cards.

Both are now fixed — `preferredRendition()` asks for a rendition worth measuring before measuring it,
and `ogRefusedSize` / `ogRefusedUnreachable` make the refusals countable.

**This is the third time this exact shape has cost us a source, and the pattern is worth naming.**
Commons refused original file URLs while serving `/thumb/` renditions. `NOT_A_VIEW` matched `karte`
inside Ne-ckarte-nzlingen and wrote itself into two documents as a fact about Commons. Now a
thumbnail width was read as the size of a photograph. Every time, a gate produced the emptiness and
the emptiness was recorded as a property of the source. **When a stage reports that a source has
nothing, the first thing to doubt is the stage.**

### The description half

The same 99 pages carry an `og:description` — the portal's own German sentence about the place, which
is evidence from the source rather than a paraphrase, so no model is involved. 39 published cards the
portal names had no description at all. **32 were taken**; 4 were declined because the page names the
place differently ("Spielplatz Bürgerhaus Burladingen-Hörschwag" against our "Wasserspielplatz
Hörschwag") and 3 were too short to be a sentence. Truncated CMS descriptions are cut back to their
last complete sentence rather than shipped with an ellipsis, and anything that reads as English is
refused outright — the app must never speak English to the family.

Note the asymmetry worth keeping: the 4 name refusals are cards whose identity had *already* been
proved by coordinate and text for the picture. A stricter gate declining what a weaker one accepted
is the right direction to fail in, and they stay without a description until someone looks.

### The coordinate-first inversion, killed

Name-first matched 20 of 341 picture-less cards, which looked poor enough to try inverting: ask the
open-data pool by COORDINATE what sits within 300 m of every picture-less card, then follow its title
to a portal page. Swept all 325. **312 had no open-data record within 300 m at all** — 5 records
carried media, 2 had a portal page. The pool holds ~161 POIs near us and simply does not cover the
corpus geographically. Name-first was the better route by a factor of four, and this is recorded so
nobody re-derives it: the open-data pool is a *source of records we already have*, not a way to find
pictures for records we got elsewhere.

**What generalises.** Ask whether the *access mode* is empty before concluding the *source* is —
`media_objects: []` under one `experience` said nothing about the pool. Prefer a coordinate to a
name, and a record's text to its title, when the title may be in another language. And when a
channel's whole yield is twenty items, look at all twenty: a gate that cannot be measured is worth
less than eyes that can.

## The Veranstalter photograph closes the Termin picture gap

**Measured 2026-09-02, on the real corpus.** 1 002 of 2 517 upcoming Termine reached no picture
at all. 63 Gemeinde hosts accounted for **every one of them**, and `image.host_key` held one row.
One Commons photograph per Gemeinde took upcoming Termine with a reachable picture from
**1 515 to 2 498 of 2 517**. Termine with neither a picture nor a summary: 19.

Two hosts came back empty and **only one of them honestly**, which is worth more than the number
above. Neckartenzlingen was not Commons having nothing — it was our own regex. `NOT_A_VIEW`
matches `karte` as a bare substring, `Ne-ckarte-nzlingen` contains it, and `titleNamesPlace`
REQUIRES the town's name to be in the title: so every file that could pass the name gate was
guaranteed to fail the subject gate. A total deadlock, the only one of the 63 Gemeinde names that
collides, and it wrote itself into this file as a fact about Commons. The subject gate now reads
the title with the place name removed first — `Karte Gemeinde Lenningen` still says Karte once
Lenningen is gone, because the word that makes a title a map is never the place name.

**The general lesson, and the reason this is written down at length: when a gate reports that a
source has nothing, check the gate before believing it about the source.** Owen is the honest
half of the pair — four letters, below the six `hasDistinctiveWord` needs — and even there the
right sentence is "we cannot ask about a name this short", not "Commons has nothing".

Four things had to be learned the hard way, and all four are cheap to re-break:

- **PNG is not a photograph on Commons.** A `.png` of a German municipality is a locator map or
  a 17th-century drawing far more often than it is a picture. `Wiernsheim im Enzkreis.png` (by
  Lencer, who draws Commons' locator maps) and `Ehningen, Andreas Kieser.png` (1680s) both name
  their place perfectly, carry no year and no "Karte", and pass every other refusal in the repo.
  Dropping PNG from the extension filter fixed both and cost no coverage.
- **A year in the title is a good refusal.** Winnenden was offered an 1898 engraving. Refusing
  any title carrying a year before 1950 cost nothing.
- **The homonym cannot always be refused — sometimes it can only be outranked.**
  `BeurenOpfenbach.jpg` is a real photograph of a real Beuren, 170 km away in Bavaria. It passed
  the name gate, the extension gate, the year gate and the licence gate, and the 25 km
  coordinate veto could not touch it **because it publishes no coordinate at all**. Refusing
  coordinate-less files was not an option: most Commons photographs carry none. What worked was
  ranking — a file with a nearby coordinate goes in front of a file with none. Beuren now gets
  `Beuren mit Burg Hohenneuffen.jpg`. Expect this shape again: on Commons, absence of evidence is
  common enough that a veto has to be paired with a preference.
- **Widening the candidate window made things worse.** Asking Commons about 20 named candidates
  per host instead of 8 drew 429s on the licence batch, recorded five hosts as having no
  licensable file when the chunk simply went unanswered, and dropped coverage from 975 Termine to
  940. More requests bought less data. `CANDIDATES = 8`.

The Gemeinde's own `og:image` was not tried and does not need to be — see the finding above: nine
of eleven are the site's template banner.

## upload.wikimedia.org refuses, and `Retry-After: 1` is a trap

**Measured 2026-09-02, repeatedly, against the real corpus.** `photos:store` had 1 183 pictures
left to fetch and stored none of them across several runs. Three separate causes, and only the
first one was the one everybody would guess:

- **The host bursts, then refuses.** Three back-to-back requests to `upload.wikimedia.org` are
  served normally; the fourth returns `429` with a 1 966-byte HTML body — which `sniff` correctly
  refuses as "not a photograph", so the failure arrives disguised as a corrupt picture. Ten
  requests per trial, one gap per trial: **4 000 ms → 10/10, 3 000 ms → 6-7/10, 2 000 ms → 2/10,
  1 200 ms → 1/10.** `commons.wikimedia.org` answered 200 throughout, so this is per-host and not
  per-IP.
- **`Retry-After: 1` is worse than no header at all.** That is what the 429 carries. Waiting the
  second it asks for and resuming at full speed earns another refusal, so a stage that believes
  the header burns all four attempts without ever having been slow enough to be served, and then
  reports the picture as `throttled` — a confident number about the host that is really a
  statement about our own pacing. Treat it as a floor under an adaptive backoff, never as the
  answer, and do not let a 429 consume a retry: it is a wait, not a failed attempt.
- **A longer window exists, and it is not documented.** After a day of retries the host began
  answering `429` to the *first* request of a run with no penalty accrued and no burst in front
  of it, while `commons.wikimedia.org` kept serving 200s in the same second. No pace gets past
  that. The remaining pictures were left for another day rather than hammered; that is both the
  polite answer and the only one that works.

**And the actual cause of most of it: Commons refuses ORIGINAL files and serves renditions.**
Measured 2026-09-02, six pairs, alternating, same host, same user agent, same 4.5 s pace:

```
/wikipedia/commons/thumb/7/7c/NAME.jpg/960px-NAME.jpg   6/6 → 200
/wikipedia/commons/7/7c/NAME.jpg                        6/6 → 429, 2 256-byte body, ~70 ms
```

The refusal is instant, identical and independent of pacing — a policy, not a budget, which is
what tells it apart from the rate limiting above. 119 of the 1 170 unfetched Wikimedia pictures
had been stored as original URLs, and each was spending four attempts and up to two minutes of
patience before being written off as *throttled*. That is how a policy nobody had noticed came to
look like a busy server, and it is why the counter said "the host is throttling us" about a
request the host was never going to serve at any speed.

`fetchUrlFor` rewrites an original into its 960 px rendition at request time. **`image.url` is
not rewritten**: it is the credit, `photos:licences` and the source page agree on it, and the
rendition stem is derived from it, so changing it would orphan every file an earlier run wrote.
After the fix the same corpus stored 32 pictures in seven minutes where it had stored six.

**The pacing this bought:** `PACE_MS` is a floor per host, `HOST_PACE_MS` carries the measured
exception (`upload.wikimedia.org`: 4 000 ms), and a 429 doubles a penalty that halves on success.
Do not lower the Wikimedia number because a run felt slow — measure again and record what came
back. Eighty minutes, once, for pictures the phone then serves off disk forever.

**And the thing that actually cost the hour:** a stale `pipeline_run` row. Three store runs in a
row refused to start because a run killed at the keyboard still held `wikimedia`, and each
printed the lock notice into a pipe that was buffering until exit. From the outside that is
indistinguishable from a stage that is working and slow. Two lessons, both now in code:
`reapStaleRuns` runs at the top of `runLanes` (it only ever ran inside `startRun`, which the
pre-flight never reaches), and `photos:store` has `WASGEHT_TRACE=1`, which prints one line per
answer. **When a stage appears to be doing nothing, never diagnose it through a pipe** — redirect
to a file, or the evidence arrives only after you no longer need it.

## Models

**A model may find or process. It may never assert.** *Find* = candidates code then verifies
against a real source. *Process* = judge or extract from evidence already fetched. Measured:
asked to name regional outing websites a free cloud model returned 18 confident domains and **14
did not resolve**; the same class of model, judging fetched page text, resolved a hard German
place-disambiguation correctly in 0.7 s. The difference is whether evidence was in the prompt.

**A model judging family-suitability measured WORSE than a keyword list.** On the fetched
title and description of the same 150 municipal events, `gpt-oss:120b` said yes 9 times at 67%
precision and 21% recall, `gemma4:31b` 44% and 14%; both refused children's plays whose entire
description is `ab 5 Jahren`, which code reads exactly. The shipped keyword rule, audited over
all 144 distinct titles behind its 269 acceptances, is **97%**.

**A source that NAMES its audience is evidence; child words in prose are not.** Letting the
family rule read descriptions for the child words it reads in titles accepted 193 more of the
2 521 upcoming events: `BücherEcke` (a shelf of Kinderbücher), the `Martin Auer Quintett`
(Miles Davis, "Kind of Blue"), `Stoffmarkt Holland` (Kinderstoffe), `Babymassage`. German
compounds put child words everywhere. An `audience` field filled ONLY where a source states who
it is for — `Zielgruppe: Erwachsene`, `FAMILIEN-FERIEN-PROGRAMM` — decides in both directions
instead, and turned 39 undecided museum rows into 15 accepted and 1 refused.

**Cost ladder:** plain code, then local embeddings, then a local LLM, then Claude. Most work
in this repo needs none of them.

## Summaries

**A cluster carries the `wikipedia` tags of everything in it, and the stage had no opinion on
which of them was about the outing.** 161 of the 471 published summaries with a Wikipedia
reference name more than one article, and the pick was the POI rank alone — which orders the
POI, not what its tag SAYS. So `Wolfertturm` read "Das Stadtschloss Ehingen war der Wohnsitz
der Grafen von Berg-Schelklingen", `Egelsee` read "Die Burg Wartenberg … ist eine abgegangene
Höhenburg", and the two Killesberg petting zoos both read the `Killesbergturm` article. The
pick now prefers an article whose name AGREES with the outing's, and refuses one that names
somewhere else outright.

**The name gate that works here is the LOOSE one; the strict one costs 56 correct summaries.**
`articleNamesPlace` in `wikipedia:geo` strips the municipality from both sides, because there
the only thing linking article to outing is a coordinate. Applied to a tag a mapper wrote onto
THIS object it refuses 60 of the 471 and 56 of them are right — the strip leaves `Burg
Haigerloch` as the word "burg". Keeping the settlement and letting the gate answer "cannot
tell" instead is what makes it usable: `Burg Teck`, `Schloss Riet` and `Max-Eyth-See` carry no
word that identifies one place, so nothing is compared and the pick order decides. Refusing
those costs 20 correct summaries in 440 and gains four.

**Two German spellings of one name are one word, and the rule that says so has to keep its
hands off the onset.** `Katherinenlindenturm`/`Katharinenlindenturm` and `Reutin`/`Reuthin`
are both real (outing, article) pairs and both correct; without an edit-distance rule the gate
deletes them. But `Ehingen` and `Eningen` are also one substitution apart and are sixty
kilometres apart, so the edit has to fall outside the first four characters. Both real pairs
differ in the middle; the homonym differs at position one.

**Scoped to the Wikipedia channel the gate is nearly free: 8 published summaries cleared, 1 of
them a false condemn.** `summaries:article` clears a summary only when the article's title is
NAMED in the summary's opening — the `source_ref` rows say which articles an outing has,
never which one the text came from — and only then when the name gate contradicts it. Six of
the eight were on the hand-flagged list; the two that were not are outing 234 `Weilerburg
(Rottenburg)` carrying `Burgstall Rotenburg`, a different castle site in the same town, and
outing 1620 `Schlattstaller Goldloch` carrying `Schwarze Lauter`, the stream it is the source
of. The false condemn is outing 189 `Ruine Turmberg (Aichelberg)`, described by `Burgruine
Aichelberg` — the same ruin under Wikipedia's name for it — and it recovers on the next
`summarise` run, which still holds the right tag.

**THE SAME RULE OVER THE HERITAGE-REGISTER CHANNEL IS DEAD: 11.7% false condemns.** The
register and the OSM `description` tag carry no article title, so the only thing to compare is
the summary's own opening declaration. Asked that way the gate condemns **64 of the 546
non-flagged published summaries**, and the great majority of those are correct, because a
Landesdenkmalpflege record describes what is on the ground without ever naming it — "Die
Anlage umfasst eine mittelalterliche Wasserburg", "In diesem Gebiet liegt eine Gruppe von 24
Grabhügeln", "Auf der Kuppe des Heiligenbühl wurden 1932 die Fundamente eines Gebäudes
freigelegt". Nothing in a name test separates those from `Römerzeitliche Siedlung` on
`Minigolf Maichingen`, or four hallstattzeitliche Grabhügel on `Waldspielplatz Saulach`, so
under ADR 0002 it must decline both — and declining both here means deleting the correct ones.
The register's wrong-place summaries are still there and still wrong. **The rule that could
reach them is a KIND mismatch, not a name one**: the register record is chosen by polygon
containment and its failures are all a modern amenity standing inside an archaeological
monument. Unmeasured.

**KILLED: the OSM `note`, `inscription` and non-anchor `description` tags cannot fill the
summary gap either.** 94 of the 445 published rows with no summary carry one of them somewhere
in their cluster, which looks like a fifth of the problem until you read them. `note` is
mapper chatter — *"saniert 2004; angegebene Höhe an Schild falsch"*, *"wahrscheinlich mehrere
(parallele Wege) in diesem Gebiet"*, a postal-code dispute. A `description` on a SUPPORTING POI
describes the kiosk, not the place: `Weilerburg` would have read *"Betrieben vom Deutschen
Alpenverein Rottenburg, Getränke, Würste zum Selbergrillen"*. Of 44 tag values at 40 characters
or more, **2 describe the outing**. `facts` reading `description`/`description:de` on the
anchor only is the right scope; widening it is how the phone book gets onto a card.

**KILLED, same pass: destination.one text on a non-anchor member.** 12 of the 445 hold a
`dest_one_text` and 4 of them are on the anchor, where `destination-one` already reads it. The
other 8 are on a payoff or supporting POI and describing something else — `out & back
Erlebnis-Camp Sigmaringen` has three, one about the skate park, one about the high-ropes course
and one about the minigolf, and `Wasserspielplatz (Vaihingen an der Enz)` gets a playground in
Aurich. The 4 anchor rows are Burladingen's machine-translated export and are in ENGLISH
("Extensive playground with varied play equipment in Burladingen-Melchingen"), so they are left
alone rather than put on a German card; `names:english` exists because the same export got the
names too.

## Data traps

**Coordinate-matching events to outings stays dead even now that events have real
coordinates — and the new numbers say WHY, so nobody need try a third time.** The original
refusal was measured when events sat on their town centroid, which made it easy to assume
better points would rescue it. They do not. Of the 197 upcoming events now standing on their
own street address with no outing attached, **only 5 come within 150 m of any published outing,
and all 5 matches are wrong**: `Ev. Gemeindehaus Unterhausen, Rathausplatz 3` and
`Johanneskirche, Kirchstraße 12` both matched *Hallenbad Unterhausen*, `Württembergische
Landesbühne – Studio am Blarerplatz` matched *Schwesternsammlungen und Drittordenshäuser*, and
`Ev. Stadtkirche St. Dionys` matched an outing still named `Q28976646`.

The reason is structural rather than a matter of tuning: **188 of the 197 are more than 300 m
from any published outing.** Events happen in town centres, where a hall, a church and a
swimming pool sit inside 150 m of each other; the outing corpus is of outdoor places. So
proximity is at its least informative exactly where the events are, and no radius separates
"the Gemeindehaus beside the Hallenbad" from "the Hallenbad". Name matching was measured
separately and reaches 12 of 281. **An event's picture has to come from its own announcement
or from its Veranstalter; the venue corpus cannot supply it.**

**The hard part of filling empty events is not fetching, it is refusing.** Probing 14 hw_
detail pages with the right selectors, every single one yields text and 11 of 14 yield an
`og:image` — and taking either at face value would make the cards worse:

- **6 of 14 texts are a real description** ("Kinoadaption des Romans von James Krüss",
  "Das Remstaler Figurentheater präsentiert…"). The other **8 are town-hall furniture**: the
  municipality's own postal address and phone number (`Gemeinde Dornstadt, Kirchplatz 2,
  Telefonnummer…`, four towns like it), Sindelfingen's instructions for SUBMITTING an event to
  the calendar, Unlingen's "die Gemeinde ist bemüht, alle Veranstaltungen aufzuführen"
  disclaimer, and one page's `icon.date … icon.time …` field furniture leaking through. The
  Contao pages have their own version: 4 of 12 said only `alle Angaben ohne Gewähr`.
- **9 of 11 `og:image`s are template placeholders** — `dummy_teaser.jpg`,
  `dummy_teaser_home.jpg`, `Facebook-Linkvorlage.jpg`, and one whose filename is literally
  `ChangeMe`. Only 2 were real. The discriminator is mechanical and reliable: TYPO3 puts an
  editor's upload under `/fileadmin/_processed_/` with a `csm_` prefix and its own defaults
  under `/fileadmin/templates/img/`.

**A description that says "Gemeinde Dornstadt, Kirchplatz 2, Telefonnummer 07348 9…" is worse
than the blank space it replaces**, and so is a grey dummy teaser. Both gates must be built
before either fetch runs, and the image gate can be pure code.

**hw_ detail pages carry no description FIELD at all** — the fields are date, time, organizer,
simpleLocation, email, website, map_link. Whatever prose exists is loose `ce-bodytext`, which
is why it sits next to the town's address block in the same container. 4 of 14 do publish the
**organiser's own website**, which is the hop worth making for the events whose own page says
nothing.

**The hw_ blocks were also carrying the coordinates and the addresses.** Same 529 record
blocks, same cached pages, no new request: 148 carry an OpenStreetMap link whose `mlat`/`mlon`
is the point the town's own CMS holds for that Termin, and 213 an Apple Maps link carrying the
street address. Read out, they took **upcoming events on a real point from 197 to 211 of 280**
(14 before any of this work) and gave 163 hw_ rows a street address, which then fed
`events:geocode` for another 31 venues. The maps address is parsed from the END — the template
writes `{title},{street}{number},{postcode}{town}` and forty-odd titles contain a comma of
their own. 201 of 213 carry a postcode, 177 a house number; the 24 with a street but no number
are handed on unchanged and declined by `venueAddress`, so addressability is decided in one
place rather than two.

**A published coordinate with no drive time passes the ring filter unconditionally.** The new
points arrive without minutes on purpose — the centroid's number was routed to somewhere else
and carrying it over would state a precision the row does not have — but the read path treats
`drive_minutes IS NULL` as "do not exclude", so eleven events briefly qualified for "≤ 20 Min"
regardless of where they were. `events:geocode` now routes any venue-precision event that has
no drive time, whatever set its coordinate. **Upcoming venue-precision rows with a NULL drive
time: 0.**

**The harvest was undoing `events:geocode` on every re-run.** The event UPDATE wrote the town
centroid and `coord_precision = 'municipality'` unconditionally, so re-harvesting one family
dropped its 153 rows straight back off the addresses the geocoder had resolved — 707 events
were one `--force` away from being reset. The comment directly above it already said
`family_ok` survives a re-harvest because a judgement once made stands; a coordinate resolved
from a street address is the same kind of thing. **A calendar feed is a source of dates, not
of coordinates**, and a stage that overwrites a better-evidenced answer with a weaker one is
the `human`-layer violation wearing different clothes. Found by watching the precision counts
before and after a re-harvest — not by reading the SQL.

**Every hw_typo3 event pointed at a calendar index that had since paged on.** 479 events
carried the listing URL as their link, because `parseHwTypo3` had nothing better to store —
except the record block it was already parsing contained the event's own "Mehr erfahren" href
all along. **All 529 record blocks across the 54 cached listings carry it**, so 474 of 479
events now link to their own page, no extra request made. The link is picked by matching the
block's own `hwveranstaltung__record__506` id against `/…/506/slug`, because the same block
also holds the organiser's website, an Apple Maps link and an OpenStreetMap link — "the first
href that looks like a page" would hand the family the Verein instead of the Termin.

**Still unread in those same blocks: 148 exact coordinates (`mlat`/`mlon`, 28%), 213 street
addresses (40%) and 228 organiser websites (43%).** Measured, not estimated. That is the next
pass, and it costs no network at all.

**152 stored event links went to a town's front page, and every counter said the rows were
complete.** Contao writes its calendar links relative (`unsere-gemeinde/kulturkalender-
terminplan/event/x.html`) and declares `<base href="https://www.walddorfhaeslach.com/" />`;
the harvest ignored the `<base>` and resolved against the page's own address instead, doubling
the first segment. Every one of those URLs 301'd to `gemeinde-walddorfhaeslach.html`. The
harvest could not see it — a row with a URL looks finished — and neither could the tests,
because they passed the SITE ROOT as the base and the real caller passes the calendar page.
**A real fixture with an invented caller is still an invented test.** The hrefs were also
carrying `&amp;` into the database, so the query string named a parameter `amp;times`.

Fixed in `absolute`/`documentBase` for the whole Contao and JSON-LD family, not one town.
`hw_typo3` deliberately still gets the PAGE address: it publishes no per-event link and stores
that argument AS the url, so handing it the `<base>` would have pointed all 33 events at a
front page — the same bug, introduced by its own fix. **After the repair all 62 distinct
upcoming links were fetched: 62 reach a real page, 0 land on a homepage.**

**162 of the 281 upcoming events already carried a street address nobody had read.** 267 of
them sat on the town centroid because that is all a calendar feed can honestly give
`harvest-events`, but `venue_text` had been holding `Kunstzentrum Karlskaserne,
Hindenburgstraße 29, 71638 Ludwigsburg` since the row was written. `events:geocode` turns the
string into a point: **94 of 111 addressable venues located, 707 events moved, and upcoming
family_ok events at venue precision went 14 -> 197 of 280.** Refusals are the design working:
429 venues carry no street address at all, 12 got a street but no house number, 4 came back
for the wrong postcode, and every one of those stays on the centroid still labelled as such.

**The parser's first version threw away 30 events on one missing regex branch.** A German
street name either compounds its type word (`Hindenburgstraße`) or stands it off behind a
qualifier (`Schorndorfer Straße`, `Stuttgarter Str.`, `Alte Gasse`), and matching only the
compound form refused `Ev. Auferstehungskirche, Schorndorfer Straße 78` — 19 events on that
venue alone. Running the parser over the real corpus BEFORE writing a single unit test is what
found it; invented test strings would all have been compounds.

**How to tell a good geocode from a lucky one: measure the distance it moved.** Across 105
located venues the median sits **934 m from its town centroid, the maximum 6 018 m**, and every
one of the twelve furthest is a named outlying district that the venue string itself names —
Poppenweiler (Ludwigsburg), Zell and Berkheim (Esslingen), Altheim (Allmendingen),
Hertmannsweiler and Höfen-Baach (Winnenden). A wrong geocode looks like a big jump to a place
the name does not mention; these are big jumps to places the name does mention. **934 m is also
the size of the error the family was being sent on before.**

**No upcoming Termin has a price, so the budget filter empties the whole Termin front.** The
deck used to splice events in ahead of the places without applying the budget cap to them, so
"Nur kostenlos" showed a Termin whose fee is unknown — the one thing a NULL price must never
be read as. Applying the cap honestly is correct and also brutal: **all 32 family_ok Termine in
the next fourteen days have `price IS NULL`**, so every budget but *Egal* now drops every one
of them (6 within the 40-minute ring, measured in the app). That is a data gap, not a filter
bug, and it is the strongest argument yet for the detail-page crawl — a Termin with no price
is invisible to three of the four budget steps. **The wishes and "kühle Orte" deliberately do
NOT filter events**: an event card carries no payoff tags and no shade fact, and only 7 of the
32 have an outing behind them to borrow either from, so a rule that cannot tell a Wasser-Termin
from a Wald-Termin declines to judge both rather than deleting both.

**A card was printing its own name back under "In der Nähe".** `nearbyFeatures` skipped
`role = 'anchor'` and treated everything else as somewhere else, but a cluster's MEMBER POIs
routinely carry the outing's name too — a second node for the same castle, a way beside its
own relation. **194 of the 1 150 published cards (17%) had a row saying what the card is
already called**, on 244 member POIs. `role <> 'anchor'` is not the same question as "is this
somewhere else"; ask the name as well. Dropped outright rather than counted as its kind,
because "In der Nähe: Burg · 40 m" on a card called *Burg Hohenurach* is the same sentence
with the name taken out.

**"Named keeps its row" made "In der Nähe" a restaurant directory; the fix is to group by
KIND, not by whether a name exists.** Over 1 073 published cards, 15 produced 41+ rows and 43
produced 16–40 — `Altes Schloss (Stuttgart)` 119 rows over 200 members, 98 of them named
Einkehren — and the detail view then printed the nearest 10 and said nothing about the other
109. Collapsing the kinds whose name is not the information (Einkehr, Bank, Toilette,
Spielplatz, Schutzhütte, Trinkwasser, Grillstelle, Picknick, Parkplatz) and capping at 8 **by
importance, so the family-decisive kinds are never what gets cut**, then re-sorting nearest
first for reading, takes the whole corpus to a maximum of 9 rows. The tail is a row
("62 weitere Punkte · ab 50 m"), never a silent truncation, and a group of exactly one keeps
its member's name.

**Nothing loaded `.env` outside Docker, so every host-side run was judgeless and silent.**
`docker-compose.yml` has `env_file`, `npm run pipeline` had nothing — so `OLLAMA_CLOUD_KEY`
and the VAPID keys never reached a CLI run on the host. `photos:commons` returned "no judge
available 15" on a 15-outing probe and reported it as a clean refusal, which is exactly what a
missing key is supposed to look like. It is indistinguishable from a real refusal in the
counters, which is why it survived. `--env-file-if-exists=.env` is now in the `pipeline`,
`api` and `mcp` scripts. **A stage that degrades silently when unconfigured needs its
configuration checked from the outside, not inferred from its own output.**

**The polite gap was being paid on cache hits.** `runQuery` slept its 8 s BEFORE
`cachedFetch`, so a re-run with everything already cached slept the full gap per query and
then made no request at all — 70 distinct Overpass bodies are cached, nine minutes of nothing.
Every other source uses `if (!res.cached) await sleep(...)` and pays nothing; Overpass cannot,
because its gap is a floor between REQUESTS and has to be waited before the call. It asks
`isCached` instead, which shares `freshRow` with `cachedFetch` so the probe and the fetch
cannot disagree about what "fresh" means.

**Stored event timestamps come in three forms, and slicing characters out of them is wrong
for 80% of the deck.** Of 282 `family_ok` rows, 226 are `Z`-stamped, 49 naive local wall-clock,
7 carry an explicit `±HH:MM`. Storage is CORRECT — an all-day row is Berlin midnight expressed
in UTC, and November rows use `+01:00` — so the defect is the READ: `iso.slice(0,10)` and
`slice(11,16)` render 226 of 282 at the wrong time and 10 on the wrong DAY. Branch on the zone
marker (`core/time.ts`: `dayOfStamp`, `clockOfStamp`); never slice, and never assume one form.

**German Wikipedia returns a placeholder as the article intro.** For articles with no lead
prose the extract is the literal `Wikidata: <label> (Q<id>)`. It clears a naive length check (33
chars) and names no settlement, so it reached the cards. Gated by `usableExtract`.

**Wikidata coordinates are sometimes simply wrong.** Q44023906 self-describes as a cave in
Landkreis Forchheim and carries a `P625` on the Swabian Alb. Before calling that a class, the
`P131*` chain of all 1 438 anchoring items was checked: 52 sit outside Baden-Württemberg and
exactly **one** was a published in-hour card. One row, retired by hand — not a rule.

**"Abgegangen" is accurate and unhelpful; the Denkmalpflege register is the fix.** Of 121
published summaries of vanished castles, 98 say nothing about what is on the ground — not junk,
since "abgegangene Burg" warns a parent not to expect a castle. Asked by coordinate, **49 of
those 98 return a register record passing the area and length gates**, the ~50% a 30-row probe
showed. The limit is our gates, not the source: length blocked 26, and caching the model's
shortening by content hash recovered 16, the grounding check refusing the rest.

**Roughly one municipal event in five suits a young family, and Einschulung is not one.** 26 of
150 hand-read events suited a 1-, 3- and 6-year-old. An Einschulungsfeier reads like the perfect
six-year-old event and is closed to all but the enrolled family — 7 of my own 70 audited
acceptances, mislabelled by me. Mind the population too: auditing only `starts_at >= today` hides
every run already under way, which are the rows the deck labels "heute" and shows FIRST.

**A `Kinder-` compound is not always about children.** Pfullingen's `Kulturfahrt: Kinderstuben
berühmter Schwaben` (an adult coach trip, 2026-12-04) was accepted on `\bKinder`. Kinderarzt,
Kinderwunsch, Kindergeld, Kinderheilkunde, Kindergarten-Anmeldung and the figurative Kinderstube
("gute Kinderstube", "Kinderstuben berühmter …") are now removed before the child words are read.
Kinderschutz is not: the Kinderschutzbund organises Flohmärkte and Spielenachmittage for children,
and "Kinderstube im Wildpark" stays a children's event, and a title opening with `Kulturfahrt` or
`Studienreise` is refused unless another word names children. Not measured on the full corpus
(no database on the laptop that wrote it); `events:family` on the server shows the change count.

**"Open to everyone" by kind of event is safe on the TITLE, not on the description.** 1 605 upcoming
events said nothing either way, Eningen's own Weihnachtsmarkt among them. A short list of kinds
(Weihnachtsmarkt, Figurentheater, Martinsumzug, Dorf-/Stadt-/Sommerfest, Mitmachtheater …) now
marks them `family_ok = 2`, shown as "Für alle": **48 upcoming rows, 29 distinct titles, all read,
1 wrong** (a 9:00 history play for school classes). Reading descriptions too took 97 rows, most
wrong — city blurbs name the Weihnachtsmarkt beside a jazz session. Trips to a market and
`Mitmach-` tours/workshops are blocked by name. Eningen: 2 → 2 accepted, 0 → 2 open.

**Measure the blast radius on a copy before touching the live DB.** A defect that looked like
288 stuck outings was 14 rows. The 288 came from a query counting POIs attached in *any* role,
including links the stage in question cannot see.

**An OSM route relation states a walk's length, and only its GEOMETRY says whether we may store
it.** 305 named `type=route` relations sit unread in `poi`; 81 state a `distance`. Exact name
plus 3 km reaches 183 outings, and after the gates **27 get a `walk_km` — 6 published**
(`route-link`). The gate is `out geom`: accept only where the traced members form ONE connected
piece that closes on itself (gap ≤ 150 m) AND trace 0.90–1.15 of the stated tag. **`roundtrip`
is not consulted and must not be** — it is wrong in both directions. It would have refused
`Pfullinger Sagenweg`, which carries no tag, closes at 37 m and traces 5.23 against a 5.3 tag;
and it would have accepted `Rundweg Kolbinger Höhle` (`yes`, but only 1.64 km of a stated 4.4
mapped) and `Barfußpfad Ötisheim` (`yes`, and in four pieces). All three conditions are
load-bearing, and the connectivity one is the subtle one: parity cannot see disconnection, so
`Eiszeitpfade: Laichinger Höhlentour` — 70 ways in TWO pieces, loose ends 8 m apart, summing to
11.95 against an 11.8 tag — read as a clean circuit and was on a published card. Union EVERY
geometry point, not way endpoints: endpoint-only connectivity splits `Planetenweg Aichwald`, a
real 4.5 km circuit whose members meet mid-way, and that is the only disagreement between the
two graphs over all 46 relations. `Planetenweg Oberkochen` is why closure is needed at all — no
tag, ratio 0.97, and LINEAR at a 1 650 m gap, so walking it and back is 11.7 km rather than the
6 it states. A fetch that fails is never a refusal: a rate-limited mirror returns HTML and an
out-of-extract mirror returns 200 with no elements, and reading either as "no geometry" would
withdraw every number in the table. **Containment matching was hand-checked over all 26 outings
it would add and refused: 20 wrong**, mostly one card per trail signpost (11 `Traufgang
Felsenmeersteig 28417_079_0NN` and 5 `Biotoplehrpfad - Station N` each claiming the whole
trail's 16 and 15.4 km) plus `Felsenmeer` inheriting the 6.5 km hike that passes it. And the
relation's stored coordinate is its bounding-box CENTRE, not a point on the path, so proximity
can never be the gate here.

**Two harvests wrote the same column in two shapes and the reader understood one.** OSM tags a
Wikipedia article as `de:Burg Teck`; Wikidata harvesting writes the same fact as
`https://de.wikipedia.org/wiki/Burg_Teck`. `summarise` split on `/wiki/`, so the prefix form
returned undefined and fell out counted as `noSourceText` — as a place nobody had written about.
The split is 1 345 prefix-form against 1 268 URL-form, so **the stage had never once read an OSM
`wikipedia` tag** for its whole life, and 50 outings sat summary-less because of it. Inventory a
column's VALUES, not just its presence: `COUNT(*) WHERE col IS NOT NULL` would have looked
perfect on all 2 613.

**A `LIMIT 1` with no `ORDER BY` is a silent random pick.** The same subquery chose among the
five articles attached to `Altes Schloss (Stuttgart)` by whatever order SQLite felt like, which
is how `Sternbergturm` was once described as `Burg Gomadingen`. If several rows can match, the
tie-break is part of the rule and belongs in the SQL.

**A stage that skips the polite gap gets slower, not faster.** `summarise` slept nothing where
every other Wikimedia stage sleeps a second on a cache miss. Measured: no gap took 18 HTTP 429s
across 29 articles and managed **5 articles in five minutes**; with the gap, 1 019 candidates in
678 seconds.

**A hand-labelled set cannot contain the failure class that only exists in the live table.** The
prose gate scored 100% precision on 248 labelled blocks and then wrote a stack of template
fields as the description of four real events. Cause: all 17 upcoming `contao_epoch` rows have
`venue_text` AND `organizer` NULL, so the echo rules had nothing to compare a line against and
the template's trailing fields read as eight novel words. Nothing in the labelled set could show
that, because the labels came from pages, not from rows. Run a new gate over the live population
and hand-read what it writes, even when the offline numbers are perfect.

**The small model was tried and it fails on the side that matters.** On the 26-block residue
`nemotron-3-nano:30b` accepted eight furniture blocks — 33% precision — reasoning that a
title-plus-date header "beschreibt eine wiederkehrende Veranstaltung … mit konkretem Termin, Ort
und Veranstalter", which is exactly the card this file calls worse than a blank. `gemma4:31b`
ties `gpt-oss:120b` block-for-block at 100% precision and is faster. Cheap is not the axis;
which direction it errs in is.

**A category label is usually department-level, not event-level.** A town's own
`Familie & Kinder` looks like the source naming its audience, which this project treats as
evidence. Hand-reading all 103 rows it would newly accept: **23% strict, 48% lenient**, because
67 of them come from one organiser that files its entire adult catalogue under it —
`Zwillingstreff` ×21, `Babymassage`, `Mental Load`, `Armutssensibel Handeln` — at 1 good in 67.
Dropping that organiser still only reaches 66%. Ask WHO applied a label before trusting it.

**An age band in a filter facet is not a stated age.** `für Kinder ab N Jahren` arrives as a
multi-valued facet: one Termin is filed under `ab 6` AND `ab 8`, another under `ab 8`, `ab 10`
and `ab 12`. Reading the lowest accepts 15 rows the shipped rule correctly refuses at 7 or 9;
reading the highest refuses 5 it correctly accepts. 122 of the 126 state their age in their own
title, which `minAudienceAge` already reads — so the facet buys 0 new decisions and costs 15
duds.

**Every direct `node src/pipeline/cli.ts …` silently runs without the cloud key.** The key comes
from `--env-file-if-exists=.env` in the npm script, so a stage's model tier degrades to
`no_model` and refuses its whole residue with no error anywhere. The counter that separates
`no_model` from `model_no` is what makes it visible; run pipeline stages through `npm run
pipeline` and check that counter is zero.

**A model asked to bridge a geography gap will invent the bridge.** `fileIsPlacedHere` blocks
145 outings and 530 files, and its comment claimed it was a cost optimisation. It is not: all
530 were judged with every other gate unchanged, and the judge accepted **3, of which 2 are
wrong-place, both failing the same way** — it fabricated a containment claim to close the
distance. `"Bürs ist ein Ortsteil von Veringenstadt"` (Bürs is in Vorarlberg; the file's own
Commons categories say `Walgauwerk` and `Lünerseewerk II`) and `"Tieringen ist ein Ortsteil von
Tübingen"` (Tieringen belongs to Meßstetten, 60 km away). Two wrong of three against a bar of
one in ten. The gate is the only thing keeping the judge inside the geography we actually
fetched, and its real price is about ONE correct photograph across the whole corpus. All three
cases are pinned as tests.

**A retry that gives up must hand the row back, not drop it.** `cachedFetch` retries a 429 four
times and caches nothing when it gives up; the stage then counted the outing `failed` and never
returned to it. Measured on the live corpus: **15 of the 163 image-poor outings whose search had
found a plausible file lost their entire shortlist that way**, each of which the judge accepts a
properly licensed photograph for. A throttled row now goes to the back of the queue, once.

**The free photo well is nearly dry, and that is the finding rather than a gap in the gates.**
Of the 649 published outings with no free picture, **311 return nothing at all** from a Commons
search on their own name and 43 have no name that could identify one place. No gate change
reaches them. Two more channels died on inspection: Wikidata `P18` by proximity (19 760
candidate items over 30 SPARQL tiles; strict matching reaches 4 outings at 100 m and hand-reading
kills them — `Freibad Möhringen` matched a TRAM STOP named "Möhringen Freibad"), and Wikipedia
article images (105 article titles, 17 with any file, and those files are
`Baden-Wuerttemberg relief location map.jpg`, `Wappen*.svg` and `Photo-request.svg`, which is
de-WP's own marker for "no photograph exists").

**`prop=images` returns transcluded template files, so it can offer one file to two places.**
`Bergfried der Ruine Mandelberg.jpg` is offered to both `Burg Altneuneck` and `Ruine Eutingen`.
A file arriving through a template is not a statement about the article's subject.

**An export can be a lossy view of a database the same host still serves.** The four komm.ONE
towns arrive as `.ics`, and across 1 695 VEVENTs the feed carries `URL` zero times, `ORGANIZER`
zero times, `CATEGORIES` zero times, `ATTACH` zero times and `GEO` zero times. It was tempting
to read that as "these towns publish nothing", and 1 056 of the 1 606 undecided upcoming events
sat behind that reading. The portal the feed is exported FROM answers
`/site/<SiteName>/VXC/<calendarNode>/loadData/loadData.json?anz=2000` anonymously with the whole
calendar: organiser 209/209, picture 209/209, price 51%, venue coordinates 19%. Before
concluding a source is thin, ask what it is a view OF.

**A discovered id that is nearly the id you already have is the dangerous kind.** The komm.ONE
detail page needs a `calendarNode` which EQUALS the `zmservice` number in the feed URL for
Esslingen and Schwieberdingen and DIFFERS for Ludwigsburg (16990284 vs 16990087) and Winnenden
(23640646 vs 23913897). The wrong number returns a different page **with a 200** — the first
Winnenden probe came back as the "Veranstaltungen Selbsteintrag" form. Two of four matching is
exactly the ratio that gets a wrong rule shipped. It is now a written-down constant per town.

**A join key can be buried behind a prefix you wrote yourself.** `external_id` is
`<municipality>#<UID>`, and the komm.ONE UID is `<nodeID>-<parent>-<epochMillis>`. Splitting on
`-` first yields `Esslingen am Neckar#523246250251`, which fails a digit test, returns null for
every row, and reports a clean run that joined **0 of 1 641 records**. A join that matches
nothing looks identical to a source that has nothing.

**`ON CONFLICT` against a PARTIAL unique index must repeat the index predicate.**
`image_event_source` is `UNIQUE (event_id, source_url) WHERE event_id IS NOT NULL AND source_url
IS NOT NULL`. Without the `WHERE` clause SQLite says "ON CONFLICT clause does not match any
PRIMARY KEY or UNIQUE constraint" — which reads as a missing index, not as a missing predicate.

**Writing a better coordinate silently invalidates the drive time derived from the old one.**
`kommone-detail` moved 274 events onto the CMS's own venue point and nulled their
`drive_minutes`; 16 upcoming family events then had a NULL drive time, which the ring filter
does not stop. This is the second time this exact leak has appeared. Any stage that writes
`lat`/`lon` owes a re-route in the same pass or in the next one.

**A free-text organiser column cannot key anything.** `event.organizer` is populated on 467 of
2 535 rows (18%) and on 34 of 281 upcoming family rows (12%); 32 of its 33 distinct upcoming
strings carry exactly ONE event. Worse, 11 strings are reused by DIFFERENT bodies across two to
six municipalities — `Schwäbischer Albverein` spans six towns — so keying on the string merged
12 key groups covering 38 events. Normalising it does not help: case-folding, punctuation and
trailing `e. V.` together collapse **6 of 365 strings (1.6%), and two of the six merges are
wrong**. The registry key `hostIdOf(source_kind, municipality, outing_id, organizer)` covers
2 535 of 2 535 across 64 hosts and cannot collide two towns, because the town is in the key.

**A coat of arms is not a photograph and is not merely unlicensed.** German municipal arms carry
a use restriction distinct from copyright. They arrive as both
`Wappen-Gemeinde-Gomadingen_Standard-Beitragsbild.png` and
`csm_Daniel_Traub_-_Wappen_Stadt_und_Stadtteile_1_.jpg`, and a rule anchored to a path separator
catches the first and misses the second. Refuse `wappen` anywhere in the name.

**`_processed_/csm_` is not a sufficient picture gate on its own.** It was recorded here as
"mechanical and reliable"; measured over 27 TYPO3 home pages, **2 of 27** have a dummy as their
first processed image (`csm_Dummy-Quer_6310666f15.jpg`). A placeholder run through the image
processor lands in the editor-upload path. The filename gate still has to run after the path
gate. The rule is refined, not deleted.

**A picture field that is populated 100% of the time deserves suspicion, and then a count.**
`img_src` is present on 580 of 580 Esslingen records — which is exactly what a per-category
placeholder would look like. It is not one: those 580 point at **261 distinct files**, and
Ludwigsburg's 1 023 at 595. Coverage says nothing; distinctness says whether the field is real.

## A pipeline guard that reads the family's tables is a no-op on the pushing machine

**Any rule that spares a row because somebody visited, snoozed, collected or answered it works
on a machine that shares the app's database and is vacuous over a push.** `visit`, `snooze`, `collection_item` and
`user_outing_facts` are not in `SYNC_TABLES` — `push`'s own help says the family's rows are
neither read nor written — so on a machine that pushes to a separate deployment those tables
are EMPTY and `humanClaim` passes for every row. It only looks safe here because
`docker-compose.yml` bind-mounts one `./data` into the container, which makes the pipeline and
the app share a database. `cluster:repair` and `outings:dedupe` both have this exposure, and it
was harmless while every such stage only ever wrote `rejected` — a state the push already makes
sticky.

**`publish` learning to DEMOTE is what made it bite,** because `published → candidate` was not
sticky and would have taken a card off the phone that somebody had put on a list. The container
is the only machine that can answer the question, so it answers it in the `set` rule for
`outing.status` in `src/sync/tables.ts`: a demotion is refused where the row is claimed there,
and a promotion always applies. **Before adding another stage that retires or demotes, ask which
machine can see the family's answer.**

**Straight-line distance cannot stand in for a drive time.** Measured 2026-12-11 against OSRM from
Ulm, Stuttgart, Reutlingen and Albstadt, 90 places each: a formula fitted on the Eningen times is
off by 12 to 22 minutes for one place in ten and puts up to 21 of 90 on the wrong side of the hour.
Routing to the place's town instead: 11 to 15 minutes. See `docs/plan-baden-wuerttemberg.md`.

## Duplicates, and the blank slide

**One place is on the deck as three, and `names:qualify` had already written down how to find
them.** That stage declines to qualify a name group whose members all sit in ONE municipality,
because "the qualifier distinguishes nothing" — and the reason it distinguishes nothing is that
the rows are the same place. Read backwards it is the whole dedupe predicate: same base name
(trailing `(…)` and a leading article off), same municipality, close enough that the
coordinates agree. Over the 1 069 published rows on 2026-09-04 that is **27 groups and 35
surplus rows, 20 published** — `Brillenhöhle` 17 m apart, `Grillplatz (Stuttgart)` 30 m,
`Römerstraße (Heimsheim)` ×4 along 3.2 km, `Pfullinger Sagenweg` / `Pfullinger Sagenweg` /
`Der Pfullinger Sagenweg`.

**The distance ceiling has to depend on what the name is worth, and the corpus can say.** Three
ceilings, not one: 3 500 m for a linear feature (`…weg`, `…pfad`, `…steig`, `…straße` — a named
path has one name per town and is mapped as several anchors), 2 000 m for a name unique to its
municipality (the name identifies the place; distance only sanity-checks the geocode), 500 m
for a name another municipality uses too (`Grillplatz`, `Grabhügel`, `Waldspielplatz` are kinds,
so the coordinates carry the whole claim). One ceiling for all three misfires in both
directions: at 350 m it misses `Römerstraße` and `Weilerburg (Tailfingen)`/`(Albstadt)` at
396 m; unbounded it merges the two `Grabhügel (Steinenbronn)` 1 078 m apart, which may be two
burial grounds. The visible cost is `Heidengraben (Grabenstetten)`, judged on coordinates
because Hülben and Erkenbrechtsweiler use the name too, and left as three cards.

**Merge before you retire: the duplicate is routinely the half that has the picture.** Moving
the losing rows' evidence first, over the real corpus, recovered 11 photographs, 2 sources,
3 payoff tags, 1 summary and 1 fact that a plain rejection would have thrown away. It also
means the survivor can be chosen on endorsement and age alone, which keeps the unsuffixed slug
the family may have bookmarked.

**Every card that HAS a photograph was advertising a second one that was blank.** `pictures()`
appended the generated "Kein Foto" field unconditionally, so the hero counted two entries,
drew two dots and printed "tippen für nächstes Bild" — on all **744 published cards holding a
picture**. The generated field is the last resort, not a trailing slide.

## Payoff tags come from the main place, not the car park

**An 800 m cluster is one car park, not one place, and reading every member's KIND as a fact
about the card put a climbing wall on a museum.** Before 2026-11-26 every member's kind added
its payoffs: of 261 published places tagged `klettern`, 82 had a main place that is not a
castle, ruin, tower, climbing park or geotope; of 124 tagged `wasser`, 75 had a main place that
is not a waterfall, bathing spot, water park or lake. The Heimatmuseum Eningen said `klettern`
and `aussicht` from an unnamed tower 381 m away, the Klarissenkloster Pfullingen `wasser` from
an unnamed waterfall at 171 m.

Now a kind speaks only for the main place and for a NAMED member within `SAME_SITE_M` (120 m,
where the duplicates of one castle stand); names and tags still speak across the cluster, as
before. `historic=castle` with `castle_type` palace / manor / stately / hunting_lodge, or no
type and a name starting "Schloss"/"Jagdschloss", is a `palace` and asserts nothing: no
`klettern`, and no `aussicht` either, because the type cannot tell the hilltop Schloss from
the one on the market square (the Wikidata `palace` kind lost its `aussicht` for the same
reason). Memorials of violence lose every tag and are look-at-only (the tight definition is in the
third pass below). The
themes `burg`, `bergwerk`, `geologie` are now written from the kind. Every tag's evidence names
the member that gave it (`cluster: kind ruin of "Burgruine Wildenau" at 22 m`).

**Measured with `tags:repair --apply` on a copy of the live data, 2026-11-26** (5 229 outings,
645 published). Per tag, before → after, all outings: `klettern` 1 328 → 1 003, `aussicht`
1 208 → 895, `verstecken` 1 093 → 828, `wasser` 979 → 919, `hoehle` 429 → 397, `tiere`
212 → 194, `buddeln` 143 → 135, `rutschen` 578 → 586, `feuer` 316 → 317, `spielen` 73 → 87,
`technik` 22 → 46, and new: `burg` 782, `bergwerk` 45, `geologie` 2. The small rises are
outings whose stored tags predated later name/tag rules. Published places tagged `klettern`
261 → 191 (main place outside the list above: 82 → 32); `wasser` 124 → 103 (75 → 54).
**Published cards now look-at-only: 68 → 151** — those 83 leave the family's deck as soon as the repair is applied. They stay `published`: the
deck hides `look_at_only` at query time (`core/outings.ts`), and `publish` neither promotes nor
retires on it.
A second run changes 0 outings.

The examples: Heimatmuseum Eningen, Klarissenkloster Pfullingen and Jagdschloss Pfullingen lose
all payoffs (look-at-only); Grafeneck is look-at-only and holds no tag at all.

**Second pass, same day: names are bounded too.** A neighbour's NAME now speaks only on the
same site, like its kind (Porsche Museum lost `klettern` from "Waldklettergarten" 703 m away),
and the short name parts (`bach`, `see`, `turm`, `fels`, `sand`, `sagen`) match only as a word
or a compound's head ("Vogelbeobachtungsplattform" no longer says `wasser`). A memorial of
violence holds no tag at all. Dry run on a fresh copy, published cards: `klettern` 261 → 182
(wrong main-place kind 82 → 24), `wasser` 124 → 72 (75 → 23), `aussicht` 246 → 151; all
outings `klettern` 1 328 → 983, `wasser` 979 → 782, `aussicht` 1 208 → 856. **Published cards
that become look-at-only: 134 (68 → 201 of 645), 68 of them palaces.** Were palaces to keep
`aussicht` (measured with a temporary one-line change, reverted), it would be 66, one of them a
palace, and `aussicht` would stand at 225 published. The palace call is the owner's. The cost
of the name rule: castles whose summary says they are gone, and which kept their card only
through a named Freibad or Wasserspielplatz more than 120 m away (Burg Graneck, Burg Aufhofen),
are now look-at-only too.

**Third pass, after review, same day.** (1) A memorial of violence is decided from the MAIN
place only, on a tight list: OSM `memorial=concentration_camp` or `war_memorial`, a name with
Tötungsanstalt, Konzentrationslager, KZ, Euthanasie or Kriegerdenkmal, or "Gedenkstätte" with
NS / Nazi / Opfer / Holocaust / Zwangsarbeit / Deportation / Synagoge / jüdisch. A plaque beside
a castle, the Bismarckturm (`memorial=tower`), a statue, a bench, a Stolperstein and
"Gedenkstätte Uhland" are not. (2) Bare `bach` and `see` are no longer read from names
("Steinbach", "Haus am See"); only water-play compounds are. `turm` skips Wasser-, Kirch-, Uhr-,
Glocken-, Pulver- and Hungerturm; `fels` skips Felsenkeller, -mühle, -weg; `matsch` is
`buddeln`. (3) "Schloss-Ruine" is a ruin; Schlössle, Wasserschloss and Residenzschloss are
residences. (4) `cluster` and `tags:repair` settle `look_at_only` by one rule: a memorial, or
no payoff tag of any origin. (5) The server re-derives these tags after every push (see
`docs/deployment.md`).

Measured again on a fresh copy, published cards: `klettern` 261 → 180 (wrong main-place kind
82 → 24), `wasser` 124 → 61 (75 → 12), `aussicht` 246 → 149 (14 → 3); all outings `klettern`
1 328 → 974, `wasser` 979 → 647, `aussicht` 1 208 → 844; `burg` 770 (144 published),
`bergwerk` 45 (4), `geologie` 2 (0). **Published cards that become look-at-only: 143 (68 → 210
of 645)**, nine more than the 134 approved: ten more leave (Wasserschloss Glatt, Bärenschlössle,
Schloss Kreßbach, Ruine Schanbach, Wasserschloss Schwieberdingen, Paulinerkloster Gundelsbach,
Katzenbach-Dünnbachtal, Rehfeldsee, …) and the Daimlerturm comes back.

## Retiring cards

**The missing-data cohorts are not the dud cohorts, and measuring them first killed three
rules before any of them was written.** Of 1 073 published outings on 2026-09-02, 198 hold
neither a picture nor a summary, 189 sit at endorsement 1 with no picture, and both look like
retirement candidates until you ask what their anchor is: **43 playgrounds, 23 caves, 12
picnic sites, 11 water playgrounds, 11 Grillstellen, 10 Wildgehege, 10 archaeological sites, 9
museums, 8 zoos, 5 waterfalls and 5 Aussichtstürme**. Those are the unpromoted spots the whole
product exists to find, and a blank card headed `Wasserspielplatz Hörschwag` is not a dud — the
family knows what a Wasserspielplatz is. Blankness is the norm the design brief describes, not
a defect. **Any rule keyed on absence of OUR data retires the discovery corpus.**

**That finding still stands, and the summary gate added to `publish` on 2026-09-04 is not a
counter-example — read the two together before touching either.** The gate holds back a
published row with no summary, 445 of 1 069, and every one of those cohorts is in there. What
makes it a different act is the STATE it moves them to: `candidate`, which is a waiting room,
not `rejected`, which is the corpus's record of a refusal. Nothing is retired, no exclusion is
written, and a row comes back the moment anything describes it. The deck it produces is
smaller and every card on it says something; the discovery corpus is untouched and still
reachable through the map, the curation queue and `--max-drive`. If the household would rather
have the blank cards than the smaller deck, the change to undo is one predicate in
`publishCandidates` and one `WHERE` in `buildWhere` — and the argument above is the reason
that is a live question rather than a settled one.

**What can actually still be said about those rows: four channels run to exhaustion on
2026-09-04, total yield 6.** `summarise` over every null-summary outing inside the hour writes
**6 of 885** — 855 have no source text at all, 14 are refused because every article names
somewhere else, 9 because the article describes the settlement. `wikipedia:geo` immediately
afterwards matched **161 of 822 by coordinate and added 0 summaries**, because every one of the
161 already had one; it found 3 photographs and nothing else. A `facts` re-run would add
**0**: not one of the 435 has a usable `description` on its ANCHOR, which is the only scope
that channel may read. And `denkmal` is deliberately not run — `docs/open-issues.md` has its
containment pick as the largest remaining wrong-place class, and rule 1 says a confidently
wrong summary is worse than the blank it replaces. Wikipedia is exhausted, the
municipal-sitemap route is killed above, and the OSM and destination.one tag channels are
killed below. **The remaining lever is a source class this project has not harvested, not a
better rule over the ones it has.**

**`look_at_only` already hides the quiet cards from the deck, and forgetting that doubles the
apparent problem.** `buildWhere` in `core/outings.ts` adds `look_at_only = 0` unless the caller
asks otherwise, and the only caller that asks is `state.js`'s `corpus()`. So of the 97
published `abgegangen` summaries, **57 are already out of the deck** and reachable only through
the map and the discovery record; 40 are in it. Count what the family can SEE, then decide.

**Hand-reading 20 of the 40 visible vanished castles: 5 are visitable as the card promises, 12
have something real that belongs to a NEIGHBOUR, 3 have nothing at all.** The five are cards
where the anchor point itself carries something — `Burg Hochbiedeck` has an OSM `historic=ruins`
node 23 m away, `Burg Hustneck` a cave at 21 m and a Kneippbecken, `Burg Schorren` two cave
mouths in the cliff, `Burgstelle Isenburg` a register record naming Ringgrabenreste and a
`Hütte ehem. Burg` with a fireplace at 69 m, `Burg Burgholz` a summary that says
`freizugängliches Bodendenkmal` outright. The twelve are the naming ceiling wearing a different
hat: `Burg Steinhilben` is a playground 29 m from the car, `Burg Ahldorf` is the Abenteuerland
playground at 113 m, `Burg Killer` is the Peitschenmuseum. Those are real afternoons under the
wrong name, and **renaming them is the fix, not retiring them.** Only `Burg Weiler (Bechingen)`,
`Burg Hohloch` and `Wasserburg Asenheim` are a 49-to-60-minute drive to a field.

**The rule that shipped (`vanished:retire`) is three absences, all of them somebody else's
statement rather than a hole in our coverage**: a source says the named thing is gone
(`summarySaysGone`); neither the NAME nor the summary names anything physically on the ground
(`remainsMentions`); and the outing holds no companion POI of any role, no picture and no
payoff tag. Over the published corpus: 103 say gone, 70 name nothing on the ground, 6 hold
nothing else, **4 are retired.** The two spared at the last gate are the evidence the
remains-noun test earns its place — `Burgruine Döffingen` (*"Wall- und Grabenbefunde"* still in
the relief) and `Burg Dietenburg` (*"die Überreste der mittelalterlichen Dietenburg"*) are empty
by every other test. **False-condemn rate 0 of 4, hand-audited, and n = 4 is thin enough to say
so out loud.** The exclusion is SOFT (`gone`): every gate is an absence, and one bench, one
photograph or one register record makes the row admissible again.

**The looser version of the same rule was killed at 42%, which is worse than the 28% that
killed the last rule of this shape.** Relaxing the third gate from "no companion at all" to "no
companion that earns a payoff" reaches 19 published rows instead of 4, and hand-reading them
condemns 8 good cards: `Burg Steinhilben` (playground at 29 m), `Burg Mündelstein` (viewpoint at
16 m), `Burg Mähringen` (fourteen minutes away, Einkehr, toilets, two playgrounds), `Burg
Grötzingen`, `Burg Möhringen`, `Burg Hirschau`, `Burg Andelfingen`, `Burg Göffingen (Die alte
Schlossmauer)`. **A bench, a bus shelter or a village playground is somebody having decided this
spot was worth putting something on**, and that is the signal the tighter gate keeps.

**The same predicate flips direction between two call sites, and reusing it without noticing
condemns a card.** `remainsMentions` is called by `denkmal:vanished` WITH the outing's name, so
that `Ruine Lichteneck` cannot vouch for itself — there a hit means "leave the card alone" and
scrubbing makes the rule conservative. In a retirement a hit means "keep the card", so the same
scrub makes it aggressive: with the name scrubbed the sweep condemns `Burgrest Fischburg`, whose
article title is Wikipedia asserting that a Burgrest is what is there. **Before reusing a
predicate, ask which way a hit points in the new caller.**

**Nine published cards spoke English, and three of them were not a defect.** The corpus holds
exactly two sources of it: two Burladingen municipalities publish a machine-translated
destination.one export (68 of 371 admitted records, already counted in
`sources/destination-one.ts`), and Wikidata's default label for a German castle is English. But
`Adventure Golf 817`, `Adventure Golf (Stuttgart)` and `M3ELF Adventure Park` are English WORDS
and German PLACES — the OSM `name` is what Citygolf Stuttgart GmbH and m3elf.de call themselves
and what the sign at the entrance says. So `names:english` fires only on an English category
noun in the category POSITION and only when the anchor's own `kind` agrees that the category is
what the place is: three sources line up before one word changes. The German comes from
`GERMAN_KIND`, a copy of `FEATURE_LABELS` in `public/js/format.js` pinned by a test, and the
proper name is copied verbatim. 6 published names renamed, 5 published English summaries
cleared.

**A provenance test is not a language test, and the first draft of `names:english` conflated
them.** Its summary gate was "this string is character-for-character the anchor's own
`dest_one_text`", which is true and says nothing about which language the municipality wrote it
in. The dry run offered to clear **30-odd perfectly good German sentences** — `Grillstelle
inmitten der Natur. Nur zu Fuß erreichbar.` among them — because those are the export's own
words too. The gate that shipped adds two more: at least one standalone English function word
(`the`, `and`, `with`, `of`, `is`, `are`, `from` — none of them a German word) and NO German
function word at all. A sentence carrying both is one the pass cannot read, and unreadable means
leave alone. Measured over all 937 summaries in the corpus it flags 10, and all 10 are English:
**0 false positives.** This is narrower than the language check
`sources/destination-one.ts` declined to write, and deliberately so — that one was asked to
judge a two-word German place NAME, which has no function words in it at all.

**English summaries are cleared, never translated (ADR 0002).** A model could render
`Extensive playground with varied play equipment` into German and the result would be
indistinguishable in the column from a sentence a source actually wrote. NULL is the correct
value; the card keeps its name, its payoff and its companions.

**One rename rests on a source classification with nothing to check it against, and says so in
the output.** `Untersulmetingen Castle` is Wikidata `Q23413`, which `sources/wikidata.ts`
already reads as `Burg`, so `Burg Untersulmetingen` is the source's own class plus the village
name. German usage might say Schloss, and the corpus holds no German label — no article, no OSM
name, no `source_ref` — to settle it. It is renamed and flagged `LOOK AT THIS ONE` rather than
renamed silently, because a rename we are unsure of beats a card that speaks English and both
are worse than ten seconds of a person's attention.


## Process

**Inventory the columns before adding a source. Three passes running, and the biggest content
win of all of them came from a column nobody had read.** The plan for the empty events was a
crawl: follow the Gemeinde link, find the Veranstalter, find the Termin. Before building it,
one query asked what the rows already held — and **162 of 281 upcoming events were carrying a
full street address in `venue_text`**, put there by the harvest that wrote the row. No network,
no model, no robots question: 707 events moved onto a real point for the cost of a regex and
a geocoder. **A new source is the most expensive way to get a field, so it goes last, after
"do we already have this" and "can we derive this".** The order that worked: read the columns,
derive what derives, and only then crawl for what genuinely is not there.

**Run a new extractor over the whole real corpus and read the refusal list BEFORE writing a
unit test. The refusals are the specification.** `venueAddress` looked finished and passed
every case that came to mind; pointed at all 61 upcoming venue strings it refused 46, and the
refusal list immediately showed a whole missing branch — `Schorndorfer Straße` and every other
stand-off street name, 30 events, 19 on one venue. **Invented test cases would all have been
compounds, because compounds are what a person thinks of.** Tests written afterwards from the
real strings are worth more and cost less.

**Verify an enrichment with a physical quantity that separates right from lucky, not with a
spot check.** Three geocoded venues eyeballed against a map all looked plausible, which proves
almost nothing at n=3. Measuring **how far each of 105 venues moved from its town centroid**
does prove something: median 934 m, max 6 018 m, and every one of the twelve furthest is a
named outlying district the venue string names. A wrong geocode is a big jump to a place the
name does not mention; that shape would have stood out immediately in the same table. **Pick
the number whose distribution would look different if the pass were broken, then look at the
tail, not the head.**

**Report a decline as a result with a number on it.** `events:geocode` refused 429 venues for
having no street address, 12 for a street without a house number, 4 for the wrong postcode.
Printed that way the refusals are the evidence the guards ran; collapsed into "94 located" they
would look like a stage that half worked. Every counter in this repo exists so a silent
degradation cannot hide inside a success.


**A design diff is only as good as the page it was captured from, and the browser picks the wrong
one silently.** A capture meant for the mock ran against a drifted tab and gave back this app's own
stylesheet via the CSSOM; all 195 "differences" were spelling. Assert `document.location.href` in
the same call that captures. The mock has no author stylesheet at all, so the diff is computed-style.

**Pairing elements between two renders must decline ambiguity.** Matching the mock's DOM to the
app's on `depth|tag` gave 17 pairs of which 1 was unambiguous — and all 17 "differed", because the
guesses lined up elements that were not the same element. Pair on the German text; skip the rest.

**Verify with the compiler, not the IDE.** Stale diagnostics in this repo have repeatedly
reported errors — including impossible ones — that `npx tsc --noEmit` does not.

**The backslash trap has three costumes and cost a day.** A bash heredoc eats them, so `/\s+/g`
arrived as `/s+/g` and silently stripped every "s" from the page text. In a JS string literal
`new RegExp('([\s\S]*?)')` is the class `[sS]` — two letters, not "anything" — so four sites
returned null fields at once and looked like a template change; use `[^]` or a real regex
literal. In a NON-RAW Python string, `\b` is a backspace and writes a regex that compiles and
never matches. Probe scripts go in a file, `r'...'` for anything with a backslash, check `cat -A`.

**Concurrent agents pick the same migration number, and the collision is silent.** Two agents
both wrote `0011_`; the runner skips any file `<=` `PRAGMA user_version`, so the loser's table
is never created — no error, no output, just a missing table hours later. Check
`PRAGMA user_version` against the highest numbered file on disk before writing a new migration.

**Per-upstream locking is real and correct.** One service, one client: `UPSTREAMS_OF` in
`run.ts`, `RUN_STAGE_OF_COMMAND` in `lanes.ts`. If a stage refuses because an upstream is busy,
wait — do not defeat the lock. Orphaned rows from a killed run must be cleared or the lane stays
shut.

**Six ideas have been killed by measurement**, and killing one cheaply is progress worth
reporting: Openverse/Flickr, Commons category search, deeper web search, model-recalled domains,
destination.one events (zero within 45 minutes, 28% fabricated credit lines, 59%
mis-attachment by coordinate), and municipal-sitemap summaries (4 usable pages from 1 151
fetches). **One was killed and then revived by a bigger measurement**, which
deserves saying as loudly: `og:image`, buried at 8-of-11 outings wrong and brought back at
0-of-102 picks wrong once measured over 201 labelled candidates and given a relevance gate. A
dead end is only dead at the sample size that found it.


**Ask what a thin source is a view of, before concluding it is thin.** The single largest
content gain in this project came from noticing that a `.ics` feed with no URL, no organiser and
no picture was an export of a portal that had all three, reachable in one anonymous request per
town. Four GETs replaced what 210 detail-page crawls would have cost at a 30-second crawl delay.
The measurement that justified it was cheap: dump every property name across 1 695 VEVENTs and
count. Inventory a source's own fields before designing around their absence.

**Count what the family can SEE, not what the corpus holds.** The komm.ONE pass wrote 1 467
pictures, which sounds decisive and is not the number that matters: on the 281 upcoming
`family_ok` events the figure went from 4 with their own picture to 208. Both numbers are true
and only one is the product. Every content claim in this file should name the population it is
about.

**The biggest gap was not the one being worked on.** Four agents were filling pictures and
summaries when a count of `family_ok IS NULL` showed **1 606 of 2 517 upcoming events are
undecided and therefore invisible** — a larger loss than every missing picture combined. It cost
one query. Re-measure the shape of the problem periodically; a backlog inherited from three
sessions ago is a hypothesis about where the value is, not a finding.

**Let the source assert; make the code verify.** Every field this pass added is one the
publisher stated outright — the organiser name, its own credit line, its own venue point — and
every one is gated by something a machine can check: the portal title must equal ours exactly
(held 209/209, and refused 12 rows in the live run). No model was asked to decide anything, and
the stage that does need a judgement about small children was deliberately
split out rather than folded in.

**A published credit is evidence; an inferred one is laundering.** `img_copyright` is written by
the town beside the picture, so storing it as `attribution` adds true information. It stays on a
`rights='unverified'` row with `licence` NULL, because many of these are AdobeStock, Fotolia and
Pixabay images licensed to the TOWN, and that licence does not travel. The line to hold is not
"never store a name" — it is that `rights` records what we may do and a credit records who took
the photograph, and nothing may promote the second into the first.

**Delegate the measurement, keep the decision.** Five parallel agents each returned a report
whose numbers changed the plan: the organiser-key scheme was rejected on 12% coverage, the host
logo fallback was rejected at 36/36 coverage because a wordmark is not a picture, and a
`Veranstalter:` regex was rejected at 6 hits in 1 695 with 0 of 2 captures correct. Three ideas
died for the price of reading three reports. The corollary is that a report recommendation is
still a hypothesis: migration 0019 cited "32 distinct organisers" from a reading that turned out
to be the wrong column, and was corrected by the next agent that counted.

## Rights, and what opening the app cost in pictures

The rule from the start was that pictures without a known licence go before the app is public.
Since 2026-12-11 the app serves `rights='free'` only, to every viewer, and
`photos:purge-unverified` removes the rest (ADR 0006). Measured on 2026-09-03, because the cost is
not small:

| | all pictures | `free` only |
|---|---|---|
| images | 3 960 (2 117 `unverified`, 1 843 `free`) | 1 843 |
| published outings with a picture | 744 of 1 069 (70%) | 496 (46%) |

**248 cards lost their only picture.** They show the generated card instead, which claims nothing.

The one thing that must never happen is laundering an unverified picture into `rights='free'` with
an invented credit: afterwards there would be no way to tell the two apart, and no purge could be
correct. See ADR 0002: a rule that cannot tell two cases apart must decline both.

## Before going public: the free photo sources that were left, measured

Measured 2026-12-11 on a database copy of 2026-11-25, because the 248 cards above were the
question: can freely licensed pictures replace the unverified ones before the app opens?
**Barely.** Commons, Wikidata and destination.one were already exhausted; the three sources not
yet used add a handful of pictures, not a fix.

| source | target outings it reached | stored after the gate |
|---|---|---|
| Panoramax, camera looks at the point, 30 m / 100 m | 17 / 47 of 573 | **2** (`photos:panoramax`) |
| OSM `panoramax` / `mapillary` / free `image=` on the anchor | 6 | 0 new: all already seen or refused |
| a Commons pointer one vowel off the name | 9 refused pointers | **1** (Birtinle) |
| Mapillary | not measured: needs `MAPILLARY_TOKEN` | stage built, writes nothing without it |

**Panoramax is 360° road panoramas.** 15 of the 17 outings it reached within 30 m had only
360° frames, and the API's own `place_fov_tolerance` is ignored for those, so "looking at the
place" was never checked. `photos:panoramax` and `photos:mapillary` therefore refuse anything
of 180° field of view or more, anything further than 30 m or closer than 3 m, anything whose
heading is more than 30° off the bearing to our point, and anything without a named author.
What is left is honest and thin: one zoo info sign for `Jaguar` (Wilhelma) and one war
memorial for `Burg Seeburg (Bad Urach)` — the second needs a human to confirm it stands at the
castle site. Both street-level stages write `tier='mapillary'` (shown as "Straßenbild") and
`rights='free'`; adding a `panoramax` tier would need a table rebuild for no display gain.

**One edit is too loose for a name gate.** Damerau distance 1 on any long distinctive word,
run over every outing name against every other outing's Commons files (5 229 × 1 917),
accepted **112 wrong pairs** — `Böblingen/Böbingen`, `Hornsberg/Hornberg`,
`Olgahöhle/Olgahöhe`, `römischer/römischen`. Only a single swapped vowel, both words ≥ 7
characters, first four and last three letters equal and the vowel clear of a place-name ending,
accepts 0 wrong pairs. It is used on the File, P18 and article routes of `photos:tags`, never
on categories (a wrong category brings two or three wrong pictures) and never in the shared
`titleNamesPlace`. `Freibad (Tübingen)` stays refused: with the town stripped, "Freibad" is a
bare category word, not a spelling question.

**Where the 248 came from**, which decides what replaces them: 129 only from Google Maps, 45
only from web pages, 74 from both. The web pages are 70 domains; four of them
(`schwaebischealb.de` 16, `spielplatznet.de` 7, `nussbaum.de` 7, `outdooractive.com` 7) cover
36 cards, so a permission request is a handful of emails, not seventy. The Google Maps place
URLs `photos:maps` stored in `source_url` are **not** a safe link target: two of three
spot-checked pointed at a street and at a second-hand shop. The detail page therefore links
to a Google Maps *search* by name and town, which claims nothing.

**Not available, so nobody re-asks:** copying a photograph because it is shown only for its
own place is not an exception in German law (§ 19a UrhG; § 51 needs the picture to be
discussed, not to illustrate). Scraped Google Maps photographs stay unpublishable; the Places
API is the lawful route and forbids storing the file. Press photographs offered "für Presse-
und Öffentlichkeitsarbeit" do not cover a listing app without asking.

## Mapillary: the Graph API hands a new client token no images (2026-12-11)

Measured with the client token of the app registered for `photos:mapillary`. Every route that
would give us an image to check came back empty or refused, so the stage is built and yields
nothing.

- **`/images?bbox=` returns `{"data":[]}` everywhere**, including a box on Stuttgart
  Schlossplatz.
- **The coverage tiles work, but only with the token in the URL.** `mly1_public` at z14 answers
  200, about 2 MB, 29 099 image points. The same request with the token only in the
  `Authorization` header answers 403.
- **Looking up a single image is refused.** `GET graph.mapillary.com/{id}` answers 400, code
  100, subcode 33, "does not exist, cannot be loaded due to missing permissions", for 15 real
  ids and for id `1` alike — so the answer says nothing about the image.
- **The other lookups are empty too:** `/images?image_ids=`, `/image_ids?sequence_id=` and
  `/images?sequence_ids=` all return no data.
- **A tile-only route cannot pass the gate.** The tile layer carries image points but no
  thumbnail URL, no computed heading and no creator username. The gate
  needs all three: the picture to look at, the heading to check it faces our point, and a named
  author for the credit line.

**Status:** `photos:mapillary` stays built but produces nothing. The detail page's link to
Mapillary around a place is unaffected; it needs no API. **Untested next step:** a token from a
brand-new app, in case the restriction is tied to this app's registration rather than to client
tokens in general.

**Correction, same day: the app's ACCESS token works.** The token above was the app's *client*
token. With the *access* token (`MAPILLARY_ACCESS_TOKEN`), `/images?bbox` and `GET /{id}` both
answer, author included. A full run over 818 places on a database copy kept **121 pictures on 73
places** (514 had nothing near the point; 231 had pictures, none passing: 10,369 too far or too
close, 2,545 facing away, 2,426 panoramas).

**But they do not show the place.** A random 16 of the 121, looked at by eye: dashcam and bike
shots of the road beside the coordinate — "Burg Möhringen" is a residential street, "Neues
Schloss (Geisingen)" a meadow with a tree, "Kraftfahrzeug-Museum" a wet road. One or two of 16
show anything recognisable (the lookout tower at Laiz). As a card's picture that is the
confident-but-wrong case rule 1 forbids: a street labelled as a castle. The 30 m distance and
±30° heading gate cannot tell "faces the place" from "faces down the road past it".

**Status:** do not run `photos:mapillary` into the live database as card pictures. It is out of
the default order in docs/pipeline.md until a use is decided (the candidate: a separate
"Straßenbilder aus der Umgebung" strip on the detail page, never the card picture).

## Admission: "no price recorded" is not "free" (2026-12-26)

The app read a missing price as free, so the Wilhelma, the Nebelhöhle and two dozen outdoor pools
stood under "Nur kostenlos". Counted on a copy of the live data, 1,069 published places: a price
or `fee` is recorded for 84, half of them free. `core/admission.ts` sorts the rest by kind:

| `admission` | Places | |
|---|---|---|
| `free` | 42 | recorded |
| `price` | 42 | recorded |
| `open_ground` | 548 | playgrounds, trails, reserves, waterfalls, barbecue places, ruins, deer pens |
| `usually_charged` | 136 | 66 pools, 28 minigolf, 13 museums, 8 zoos, 3 show caves, others |
| `unknown` | 301 | 58 of 81 caves, 77 castles, 74 palaces, 28 towers, monasteries, others |

Under "Nur kostenlos" stay 590 (538 without look-at-only). Every place in `open_ground` and
`usually_charged` was read by eye. What decided the rules:

- **The Wikidata class does not tell a ruin from a castle.** `Q109607` (ruin) holds Burg
  Hohenzollern and Burg Teck. Our summary does ("abgegangen", "Ruine", "Überreste"), unless a
  restaurant or walkers' hut stands within 150 m: that is Hohenneuffen, Staufeneck, Niedergundelfingen.
- **26 of the 84 stand on the place's second record.** A place anchored on Wikidata has its OSM
  element as a neighbour of the same name, and the `fee` is there: Killesbergturm and Olgahöhle
  charge, Uhlbergturm and Hohenneuffen do not. The facts stage reads the anchor only, so the price
  columns stay empty.
- **A cave entrance in OSM says nothing about a ticket desk.** The Olgahöhle and the Hohle Fels
  carry the same tags as a hole in a rock, so caves are never open ground.
- **Observation towers are mostly unknown**: some take a coin at the top. Only 24/7 counts.
- **Not checked:** whether a single ruin in `open_ground` has a gate or a money box after all.

## Search: everyday words (2026-12-26)

The live server has no language model, so its text search has to understand "Schwimmbad" by itself.
`core/search.ts` with the table in `core/search-words.ts` does, for the app, the API and the MCP
server. Places within 60 minutes, before and after:

| Search | Before | After | Read as |
|--------|-------:|------:|---------|
| Schwimmbad | 1 | 76 | Freibad, Hallenbad |
| Baden | 395 | 76 | the same; "Baden-Württemberg" had matched |
| Tiere streicheln | 0 | 9 | petting zoos, goats, ponies |
| Wo kann man bei Regen hin? | 0 | 29 | recorded as indoors |
| etwas für Oma mit Rollator | 0 | 34 | recorded as fit for a pushchair (from OSM's `wheelchair`) |
| Schatten | 0 | 36 | recorded shade |
| Rodeln | 0 | 2 | summer toboggan run (twice in the data) |
| Zug | 20 | 5 | railway; before, "Zugang" and "Bezug" |
| Dino | 0 | 1 | natural history museum |
| Eis | 231 | 0 | nothing recorded; before, every "Landkreis" |

- **A tag is a weak reading.** `aussicht` sits on 281 places, most of them castles, so "Turm" by tag
  offered 285 "towers". Tags reach a word only where the word means the tag, and rank last.
- **Conditions use recorded facts only.** "Regen" by text found two caves that flood after rain.
- **Words left out because the data has nothing:** Eis, Schlitten, Traktor, Hexen, Hitze.
- **"ohne" is not a filler word.** Dropped, "ohne Schatten" would find the shady places.
- **Cost:** about 7 ms a pass over the corpus once the summaries are folded, three passes a page.
