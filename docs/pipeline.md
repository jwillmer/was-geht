# The pipeline: getting new places in, and improving the ones already there

Two jobs live in `src/pipeline`, and they fail in different ways, so it is worth being clear
which one you are doing before you start.

**Adding places** grows the corpus. It is a chain, and stopping partway leaves the database in
a state that looks fine and is not — see [Orphaned anchors](#the-failure-that-looks-like-success).

**Improving places** fills in facts about places that are already there. Every one of those
stages is independent, safe in any order, and safe to abandon halfway.

Everything is idempotent, HTTP responses are cached for thirty days, and re-running a stage
costs only what failed last time. `--force` bypasses the cache; use it when the upstream data
changed, not when a stage did nothing, because usually a stage that did nothing was right.

---

## The two layers

```
poi                              outing
raw records, one per source      curated places, one per real-world place
never shown to anybody      →    only `published` is shown
46 330 rows                      5 229 rows
                                 (616 published, 4 267 candidate,
                                  346 rejected — 2026-09-04)
```

The published half fell from 1 150 to 616 on 2026-09-04, and none of it was deleted: 501 rows
went back to `candidate` when `publish` gained a summary requirement, and 35 were merged away
as duplicates by `outings:dedupe`. What the family sees is the 548 of those 616 inside the
hour that are not `look_at_only`.

`poi` is the harvest: everything OpenStreetMap and Wikidata said, kept verbatim, including the
10 693 anchors and the 35 637 supporting things (benches, toilets, car parks) that are only
meaningful next to something else. Nothing here is ever displayed.

`outing` is the curated layer. One row per place the family could go, assembled from one or
more `poi` rows by `cluster`. It carries a `status` (`candidate` → `published`, or `rejected`)
and a `field_layers` map recording, per field, where the value came from. **`candidate` is a
waiting room, not a second deck** — `buildWhere` in `core/outings.ts` shows `published` alone,
so a row `publish` will not promote is genuinely off the phone until it can be:

```json
{"name":"harvested","drive_minutes":"computed","parking_lat":"harvested"}
```

A third value, `human`, appears once the family answers something on the phone. **Nothing in
the pipeline may overwrite a `human` field.** Every stage that writes checks this; if you add
one, it has to check too. The family's answer is the best evidence in the system, and it is the
only data here that cannot be re-derived from upstream.

---

## Adding places: the chain

This is the part with an order. Each step depends on the one before it.

```
harvest:osm ──────────┐
harvest:wikidata ─────┼──▶ cluster ──▶ drive-times ──▶ geocode ──▶ endorse ──▶ publish
harvest:destination-one ┘
```

```bash
node --experimental-strip-types src/pipeline/cli.ts harvest:osm
node --experimental-strip-types src/pipeline/cli.ts harvest:wikidata
node --experimental-strip-types src/pipeline/cli.ts harvest:destination-one
node --experimental-strip-types src/pipeline/cli.ts cluster
node --experimental-strip-types src/pipeline/cli.ts destination-one
node --experimental-strip-types src/pipeline/cli.ts drive-times
node --experimental-strip-types src/pipeline/cli.ts geocode
node --experimental-strip-types src/pipeline/cli.ts endorse
node --experimental-strip-types src/pipeline/cli.ts publish
```

| stage | what it does | why it must come here |
|---|---|---|
| `harvest:osm` | anchors + the German name sweep → `poi` | nothing exists before this |
| `harvest:wikidata` | Wikidata classes → `poi` | carries Wikipedia articles and free photos OSM lacks |
| `harvest:destination-one` | the Toubiz open-data pool → `poi` | new PLACES a tourism board published and OSM never had |
| `cluster` | anchors → `outing`, merging duplicate records of one place, attaching companions | **the only stage that creates outings** |
| `drive-times` | real road routing from Eningen via OSRM | needs an outing to route to |
| `geocode` | municipality and district via Nominatim | needs an outing to place |
| `endorse` | how strongly independent sources vouch for a place | reads the merged sources `cluster` assembled |
| `publish` | `candidate` ⇄ `published` | needs a drive time to apply the hour limit, and a summary to have anything to show |

`destination-one` sits after `cluster` rather than in the improving-places list below, and it is
the one exception to "the enrichment stages never create a place": it does not create one either,
but it can only reach outings `cluster` has just built out of a destination.one record, so running
it before there are any is a no-op that looks like a failure.

Run the whole chain when you have harvested anything new. Run none of it when you have not:
the enrichment stages below never create a place, so they cannot orphan one.

### Where a place is refused, and where it is not

`cluster` is the gate. `publish` still does not judge what a place *is* — it applies the hour
limit and requires a routed drive time, a name and a **summary**. (It has never had a payoff
predicate, whatever this paragraph and the docstring used to say: `look_at_only` is set at
clustering and filtered at query time, not at publish.) Putting the refusal at `cluster`
instead means junk never gets a drive time computed, never reaches the curation queue, and
never spends a photo stage's first budget.

Two things about the summary requirement, because it is the newest and by far the most
expensive gate here. It costs **445 of the 1 069 published rows on 2026-09-04, 42% of the
deck**, and it is there because a card with a name, a drive time and an empty body tells the
family nothing they could decide a Saturday on — `Waldspielplatz (Hohenstein)`, 34 minutes,
and then white space. The corpus cannot fill most of them: `summarise` over every null-summary
row inside the hour writes 6 of 885, the municipal-sitemap route is measured and killed in
findings.md, and the OSM `note` and `description` tags on the rest are mapper chatter about a
kiosk. Holding them is the honest answer; padding them is not.

And `publish` now runs in **both directions**. Every other gate is a property that only gets
better — a drive time is computed once, a payoff is found and kept — so a one-way promote was
enough. A summary can be **cleared**, and `summaries:repair`, `summaries:junk` and
`summaries:article` exist to clear wrong ones; a stage that deletes a false summary and leaves
the card published has only made the card worse. So the same predicate, written once and
applied twice, sends a published row that fails it back to `candidate` — which is where a row
waits, not where it dies, and is the state `publish` itself promotes from once the gap closes.
It will not take back a row the family has decided anything about — a visit, a snooze, a
collection, an answered fact, a hand-set payoff tag, or any `human` field layer, the same five
claims `humanClaim` reads for `cluster:repair`.

**The two flags stay out of the retire half.** `--max-drive` and `--include-look-at-only` are
what THIS RUN is willing to promote, not facts about the place, and a policy applied in both
directions means one run silently undoes another's: `publish --include-look-at-only` put 68
castles on the map and the next plain `publish` took them straight off again, which is how that
asymmetry got measured. `--max-drive 30` is the same shape and worse — it would have demoted
every published card over half an hour in one statement. So a drive that got *longer* does not
retire a card; `drive_minutes IS NOT NULL` is the part that is about the place, and the limit
is applied at query time by `buildWhere`, where the family's own "wie weit" lives anyway.

The thing it refuses is a **name-swept anchor its own tags contradict**, and it is dropped
from the anchor set *before* the clustering grid is built rather than merely skipped as a
seed. That distinction is the whole of it: a refused POI left in the grid is still a MEMBER
of the cluster next door, and `writeOuting` falls back to `members.find(m => m.name)?.name`
when its own anchor is unnamed. An unnamed minigolf course 155 m from
`Sebastian-Kneipp-Strasse` would inherit that name, and the resulting outing is anchored on
the minigolf POI — `kind = 'minigolf'`, not `named_feature` — so `cluster:repair` could
never reach it. 112 of the 372 refused anchors have an unnamed anchor inside the 800 m
radius, so that is the common case, not the corner one. Dropping them also stops a street
donating a PAYOFF: `payoffFromName` reads every member, and "Nebelhöhlenstraße" asserts
`hoehle` as loudly as a cave does. They are dropped rather than *claimed*, so the legitimate
anchor beside one still gets its turn to seed. The name sweep is
the highest-yield query in the project and the only route to anchorhood that no tag vouches
for, so `notADestination` in `taxonomy.ts` lets the tag overrule the name: a
`highway=residential` called `Sebastian-Kneipp-Weg` is a street, an `amenity=kindergarten`
called `Waldkindergarten Wurzelzwerge` is a nursery, a `shop=clothes` called
`Zwergenwäldchen` sells second-hand babygros. It applies **only** to the kinds whose
anchorhood rests on the name — `NAME_CREDENTIALLED_KINDS`, which `cluster` and
`cluster:repair` both read so they cannot drift apart. A POI a real selector *vouched for*
has better evidence than its tags read in isolation, and the `Siebenstern-Imkerei` is
`tourism=museum` as well as `shop=farm`.

That list is `named_feature` **and `playground`**, and the second one is easy to miss because
it looks tag-vouched. It is not: `leisure=playground` is a SUPPORTING selector with
`anchor: false`, and what promotes these rows is `playgroundIsAnchor` — a name regex plus a
count of `playground:*` equipment tags. So a Kita's own garden, tagged `leisure=playground`
and `amenity=kindergarten`, reached the anchor set with `kind = 'playground'` and walked past
the guard. The list stops at two kinds because widening it was measured: across the 10 693
anchors, `notADestination` refuses exactly three POIs of any other kind, and all three are
places a family goes — `Schloß Wurmlingen` (`amenity=school`), `Traktor Willi` (a theme park
with `shop=miniature`), `Kiosk am Itzelberger See` (a minigolf course).

What it deliberately does not refuse is written out at length beside the function, because
the tempting version of this rule throws away exactly the places the app exists for. The
short form: `path`, `footway`, `track` and `steps` are ways you WALK, and `Barfußpfad`,
`Märchenpfad` and the steps up to the Nebelhöhle are all one of those; a
`highway=emergency_access_point` is a forestry rescue post named after what it stands beside,
and five of six sit on a real Grillstelle; `highway=service` is also how a drivable Lehrpfad
gets mapped; a car park named `Besucherbergwerk` is often our only pointer to the mine.
Whether you MAY enter is a separate question that `facts` owns — see `NO_ACCESS` there.

### `destination-one` — a tourism pool, read for the places and not for the pictures

The Toubiz / destination.one open-data pool (`meta.et4.de`, anonymous, no key) is what
Baden-Württemberg municipalities publish under a Creative Commons licence. It is the third
harvest, and it answers a different question from the other two, so it is worth saying what it
is FOR before what it does.

**It does not fill in our missing photographs, and that was measured twice.** The obvious use —
we have hundreds of blank cards, this source has freely licensed pictures — is not there.
Against all 1 108 published outings inside the hour there are **10** matches on a strict rule
(every word of the name present, within 500 m); **nine of the ten already hold three
photographs** and the tenth has one free slot. Of the 385 blank outings, **none** matches,
confirmed both by querying the API at each outing's own coordinate and by matching locally
against a 40 000-record harvest. A looser matcher finds more and cannot tell `Öschinger
Klufthöhle` from `Öschinger Krone` 2.2 km away, which is the wrong-place failure ADR 0002 exists
to refuse. So there is no matcher in this code at all: `destination-one` reads only outings whose
ANCHOR is the pool record itself, a zero-metre identity.

**The non-overlap is the point.** Our corpus is OSM and Wikidata — density finds, unnamed ruins,
forest playgrounds. This pool is what a district tourism board chose to write about. The two
populations barely intersect, which is exactly why one can extend the other. What it brought on
the first live run, inside 60 km: 29 grill sites, 21 playgrounds, 8 caves, 3 visitor mines,
3 Kneipp and Wassertret installations, 2 bike parks, 2 waterfalls, a gorge and a toboggan lift —
**187 raw places, 44 of which clustering turned into outings**, 21 of them inside the hour. The
rest were absorbed as companions of an outing we already had, or claimed by a cluster whose
anchor is already excluded.

**Two thirds of the pool is not a place, so admission is a whitelist.** Of 1 561 records, 199
survive. The rest is car parks (144), cafés and wine bars (69), farm shops (57), railway
stations (42), e-bike hire and charging (34), town halls (23) — and a category OSM has no
equivalent of: the tourism board's own PRODUCTS. "APP Stadtführungen Sigmaringen", "Geheimnisse
von Sigmaringen IV" and "Exkursion: Der Plessenteich" are guided tours, apps and events, filed as
POIs at the town-hall coordinate and illustrated with photographs of the landmark they are sold
beside. Nine of them share one point. A blacklist cannot keep up with that, so
`POOL_CATEGORY_KIND` lists what a place IS and an unfamiliar category yields nothing.

`Viewpoint` (94 records) and `Historical Site` (91) are the two big buckets deliberately left
out. The first holds "Aussichtspunkt Teufelsloch" next to "Aussichtsbank Leisabühl", "Bank
Ettenfeld" and three Selfie-Points; the second is mostly parish churches.

#### Four things about the upstream that each look like something else

**`distance` is advisory, and it degrades with reach.** At 60 km it is nearly right — 170 of
1 501 records come back beyond the radius, the furthest at 64.8 km — and that near-miss is the
trap, because it invites trust. Asked for 80 km the same endpoint returns records out to
**440 km, median 164 km**, with only 4 586 of 40 000 inside the box. `searchPois` computes the
great-circle distance itself and filters hard. `calc_distance` on a record is no help either: it
disagrees with the true distance by more than 2 km on 707 of the 1 501.

**The response is UTF-8 and says so.** `Content-Type: text/html; charset=utf-8`, with the bytes
to match. `Grillstelle Hoheäcker` survives `Response.text()` intact; decoding those same bytes as
latin-1 is what produces `Grillstelle HoheÃ¤cker`. This is written down because the mangled form
is exactly the failure you would expect from a German municipal API, so it is tempting to "fix" a
decode that is already correct — and a name mangled that way then fails every downstream name
gate in silence.

**The credit field is not always a credit, on 3.7% of the images.** The pool's promise is a
licence and a photographer per FILE, and on 1 851 of 1 923 credited images that is what arrives —
which is why these rows are `rights = 'free'` with a real name under them, and why they get their
own `tier` rather than being folded into `'web'`. On the other 72 the field holds something else.
51 name a stock library: "Pixabay, Pixabay", "Adobe Stock", and the one that matters —
**"Shutterstock 132711494, Stadt Sigmaringen", a licensed stock photograph published under a
CC-BY-SA declaration the municipality has no authority to make.** We cannot tell that apart from
a genuine free-stock image mislabelled, so both go. The other 21 have the licence string split
across two fields: `license` is `CC-BY` and `source` begins "-SA 4.0 Ulm/Neu-Ulm Touristik GmbH,
Johannes Gloeggler". Both fields are therefore wrong, and reassembling them would mean guessing
where the licence stops and the name starts. Declined, not repaired.

**A teaser can be a single hyphen.** 23 of the pool's descriptions are under twenty characters
and several are one punctuation mark; "playground Salmendingen" ships the text `-`, and it
reached a card as its whole description before there was a gate. NULL reads honestly in the app,
where `-` reads as a bug.

#### Where the identity of a record lives, and the bug that taught us

252 of the 1 501 titles appear more than once: several channels carry one municipality's data and
each copy gets its own `global_id`, so `upsertPoi` — keyed on `(source_kind, external_id)` —
would store both. They are deduplicated on name plus position, which is exact rather than fuzzy
because they are the same record at the same point.

The first version kept whichever copy carried MORE IMAGES, and that is a bug with a long fuse.
Tightening the credit gate above changed how many images each copy had, which moved the identity
to a different `global_id`, which made `upsertPoi` write a NEW row — leaving the old one in `poi`
forever, holding the ungated photographs, still the anchor of its outing and still feeding them
onto a card. It produced 12 duplicate POIs and three stock-credited pictures that survived two
attempts to remove them. The identity is now the smallest `global_id` and the payload is the
UNION of the copies, so re-running with different gates rewrites the same row. **An identity that
depends on the content is not an identity.**

#### Two things it does badly, both left alone on purpose

**English titles.** Two municipalities in range publish machine translations of their own German
records, so the corpus now holds cards called "water playground Hörschwag" and "Village museum
Melchingen"; 38 of the 156 descriptions are English too. Nothing is refused on it. The places are
real and correctly positioned, and a word counter cannot judge the language of a two-word German
place name — so the harvest counts them instead and the size of the wart is visible in the run
summary.

It had one cost beyond ugliness, now fixed, and the fix is worth reading because the estimate
attached to it was wrong by a factor of twenty. `payoffFromName` reads German, so an English
name asserts nothing, and four of the 21 new places inside the hour were `look_at_only` — and
therefore unpublishable — only because their title says "playground" rather than "Spielplatz".
The diagnosis stopped one step short: German playgrounds were failing the same way whenever the
name happened to carry no payoff word (`Tannenwald`, `Abenteuerinsel`, `Freizeitanlage
Hartwald`), which is why the same `kind` resolved both ways for no visible reason. The cause was
not the language of the title at all. `KIND_PAYOFF` in `cluster.ts` was built from `ANCHORS`
alone, so the payoffs `SUPPORTING` states — `playground -> rutschen`, `bbq -> feuer` — were
never read, and a playground could only inherit one from its name. It is now built from
`ALL_SELECTORS`, which reads the whole table instead of half of it.

The estimate that stopped it was **288 existing outings inside the hour**, and it counted the
wrong set: every inside-hour `look_at_only` outing with a playground or bbq POI attached *in any
role*. Most of those links are `supporting` rows written by `nearby`, and `cluster` cannot see
them — it reads `poi WHERE is_anchor = 1` and nothing else. Restricted to POIs clustering
actually reads, the candidate set is 27. **Measured against the live database, the change moved
13 outings**, every one inside the hour, every one a candidate, and it un-published nothing.
Nothing beyond the hour can move at all: those outings carry a `too_far` exclusion on their
anchor, so `cluster` skips them as seeds and never revisits their `look_at_only`.

**A destination.one record never takes primacy from an anchor already in the database**, and that
is a correctness guard rather than a preference — see `primacy` in `cluster.ts`. An outing is
identified by its primary anchor, so a newly harvested row that outranks an existing primary
makes the next clustering pass write a SECOND outing for the same place and abandon the first:
published, orphaned, never updated again. Every pool record is named, so without the guard it
would score 110 and beat any unnamed OSM primary outright.

### The failure that looks like success

Harvesting without clustering is the trap, and it does not announce itself. A harvest reports
thousands of new rows and exits 0. Those rows are in `poi`. Nothing displays `poi`. So the app
is unchanged, `coverage` is unchanged — it counts published outings — and the work appears to
have done nothing.

Check for it directly:

```sql
SELECT COUNT(*) FROM poi p
 WHERE p.is_anchor = 1
   AND NOT EXISTS (SELECT 1 FROM outing_poi op WHERE op.poi_id = p.id);
```

Anything much above zero means a harvest is stranded and the chain above is owed. When this
document was written that number was **3 028**, including the Eninger Weide disc golf course —
harvested, real, and invisible to the app because `cluster` was left out of a run. It has since
been run and the number is back near zero; the query is the point, not the figure.

The reverse mistake is cheap: running `cluster` when nothing new was harvested does nothing.
When in doubt, run the chain.

---

## Improving places: independent, any order

None of these create outings. Each fills specific columns for outings that already exist, skips
what is already answered, and can be stopped and resumed freely. Independent also means they can
run at the same time, as long as no two of them are asking the same service for something — see
[Running several stages at once](#running-several-stages-at-once).

| stage | fills | source | cost |
|---|---|---|---|
| `nearby` | toilets, food, shelter, picnic, benches within walking distance | one Overpass query per kind, region-wide | free |
| `approach` | where to park, distance, climb | Overpass + EU-DEM elevation | free |
| `facts` | opening hours, cost, toilets, pushchair, picnic, shade, **indoor**, and the only ACCESS refusal in the pipeline | **tags already harvested — no network at all** | free |
| `summarise` | the description | Wikipedia, via the article a POI tag names | free |
| `photos:tags` | up to three pictures | the image pointers on an outing's **anchor** POI | free |
| `photos` | up to three pictures | Wikimedia Commons geosearch | free |
| `wikipedia:geo` | a description AND pictures | German Wikipedia, found by **coordinate** | free |
| `denkmal` | a description | the Denkmalpflege monument register, found by **coordinate** | free |
| `denkmal:vanished` | a better description over a contentless "abgegangen" stub | the same register, same coordinate | free |
| `tags:repair` | re-derives the payoff and theme tags `cluster` wrote, from each outing's own anchor and linked members, and `look_at_only` with them; dry run unless `--apply`, prints before/after counts per tag, idempotent | **nothing — the rows already held** | free |
| `towers` | Spielplatz / Grillstelle / Einkehr and a parking note | the Schwäbischer Albverein's own tower pages, matched on **their GPS** | free |
| `photos:panoramax` | up to two street-level pictures that face the place, `rights = 'free'` | Panoramax meta-catalog | free |
| `photos:mapillary` | the same, from Mapillary; writes nothing without `MAPILLARY_ACCESS_TOKEN` | Mapillary Graph API | free (needs the app's access token, not its client token) |
| `photos:web` | pictures, `rights = 'unverified'`: **never shown**, do not run it for the public app | open web | free |
| `photos:maps` | one picture, `rights = 'unverified'`: **never shown**, as above | Google Maps, via a headless Chrome | free |
| `photos:purge-unverified` | deletes every `rights = 'unverified'` picture, rows and files, after a backup; counts only without `--apply` | nothing | free |
| `photos:hosts` | one photograph per **Veranstalter**, for Termine nobody photographed | Commons, searched by the Gemeinde's name | free |
| `photos:licences` | licence + author on older photo rows | Commons | free |
| `photos:store` | our own copy of every freely licensed picture, at two widths | every host any picture came from | free |
| `index` | the semantic search embedding | local Ollama | free |

Six ordering notes, and they are the only ones:

- `facts` reads what `nearby` attached, so `nearby` first if you want the companion-derived
  facts (`toilets`, `food_onsite`, `picnic_ok`, `bbq_ok`) to move.
- `index` embeds the summary, so re-run it after `summarise` — or after `denkmal:vanished`,
  which rewrites summaries rather than filling them — or the search will rank on stale text.
- `wikipedia:geo` writes a `source_ref` that `endorse` counts as an article, so re-running
  `endorse` after it moves scores. Nothing breaks if you do not; the scores are just stale.
- **`photos:web` and `photos:maps` are not part of a run any more.** The app shows pictures with a
  known free licence only, and neither stage can store one. See below.
- `denkmal` only writes where the summary is still null, so run it AFTER `summarise` and
  `wikipedia:geo`. Wikipedia's opening paragraph is written for a reader; the monument
  register's is written for a conservation officer, and it is the fallback, not the first
  choice. **`denkmal:vanished` is the one measured exception** and it is a separate, opt-in
  command with its own dry run — see below before you "fix" the clause it appears to
  contradict.
- `towers` writes a `parking_note`, and `approach` overwrites one without checking who
  wrote it, so run `towers` AFTER `approach`. Re-running it costs 27 cached page reads.
- `photos:hosts` runs after every stage that can give an event its own picture, and before
  `photos:store`. It is a fallback and it must only fire where the better answers did not: it
  skips any host that already holds a picture, so running it early would not be wrong either,
  just less useful.
- `photos:store` runs **last of all the photo stages**, because it fetches what they stored.
  Running it early is not wrong, it is just wasted: anything harvested afterwards is still a
  hotlink until the next store. It is safe to re-run — a picture whose two renditions are
  already on disk is skipped without a request.

### Two sources asked by coordinate, and what measuring them found

Both of these were built the same way and for the same reason: **they are asked a coordinate,
never a name.** Every channel this project has tried that matches on a German place name has
failed on compounding — `Hohler Stein` is a cave here and a cave in the Taunus, `Grüner Turm`
is in Böblingen and in Ravensburg, and a name gate cannot separate them because they carry the
SAME name and differ only in geography. A point query has no matching step to get wrong.

#### `denkmal` — the monument register, and why most of it is declined

The Landesamt für Denkmalpflege publishes two WMS services, and a `GetFeatureInfo` on a
one-pixel box is a point-in-polygon test against the monument register. Anonymous, no key, and
`dl-de/by-2-0` — free with attribution, which every row records. The data says of itself that
it is "eine inoffizielle Version der Liste" and "für Planungszwecke nicht geeignet"; for
telling a family what is in the wood that is fine, and nothing here treats it as a legal
source.

Measured over 60 published outings before any of it was built:

| | |
|---|---|
| got at least one monument record | **25 of 60 (42%)** |
| survived both gates | **11** |
| of those, describing the outing itself | **11 of 11** |
| of the 33 with a blank summary, filled | **3 (9%)** |

Two gates do the work, and the second throws away more than it keeps on purpose.

**A polygon over 12 ha is a district, not a place.** Every record genuinely about the outing
was 11.6 ha or smaller; every record about something else was 15.1 ha or larger; nothing fell
between. The large ones all looked plausible: `Burg Stein` got 159.6 ha of "Paläolithische
Freilandstationen" covering the whole right bank of the Neckar, `Gustav-Jakob-Höhle` got the
2 123 ha Heidengraben plateau, `Turm Lenné` got 9 798 ha — the entire Truppenübungsplatz
Münsingen. Where several records cover one point the SMALLEST wins, which is what saves outing
`Schanze`: of its three records the 642 ha and 2 123 ha ones are the Heidengraben, and only
the 0.6 ha one is the Schanze.

**A record over 1500 characters is a component inventory, not a description.** Past that
length the text reads "Kloster, bestehend aus: - Fruchtkasten (Nr. 2 und 3) [§ 2],
zweigeschossiges Gebäude mit Walmdach…" for five thousand characters. Compressing that to two
sentences means choosing which components matter, which is judgement rather than compression
and is the line ADR 0002 draws. It is also where the remaining wrong subjects live: all three
records that passed the area gate and described something else were over 2 000 characters —
`Daimlerturm` got 6 292 about the Kurpark it stands in, `Killesbergturm` 2 711 about the 1993
garden show, `Turmuhrenarchiv` 2 113 about the air-raid bunker at its address. The cap costs 8
correct records to remove those 3, and that is the trade.

**A third gate exists because compression fails quietly.** `compressExtract` hands the
original back untouched when the local model declines, and it declines far more often than it
looks: `ollamaAvailable` only asks whether the server answers, and cannot see that another
client has a different model resident — every call then swaps a twelve-gigabyte model in and
out, and some of them time out. The first live run put a 1 302-character genealogy of the
Grafen von Werdenberg on the `Schloss Sigmaringen` card, with nothing in the output saying so.
So nothing over **600 characters is stored**, compressed or not. The outing keeps its NULL,
the WMS answer stays cached, and a run made while the model is free compresses it and stores
it. `too long to fit a card` in the stage output counts how many are waiting for that.

**What is honestly weak about it.** 9% of the summary gap is thin — of the order of fifty
cards across the published corpus. And roughly half of what it writes is architecture rather
than something to do: "dreigeschossiger, teilweise verputzter Massivbau mit Satteldach" is a
fact about a Schloss and no help to a parent. That was left in rather than filtered, because
no rule separates it from "in markanter Lage auf hohem Felsen über der Donau" without a model
judging prose, and the alternative on those cards is a blank. The half that IS useful is the
archaeology layer's earthworks — ramparts, ditches, burial mounds, a 4.5 m deep Halsgraben.
That is terrain a child walks into.

**What was measured and NOT built.** A `denkmal` theme tag on the 42% that get any record at
all. It would fire on a car park inside Stuttgart's archaeological zone as readily as on a
Burgruine, and "this is a listed monument" is not a reason a family picks a Saturday.

#### `denkmal:vanished` — the one place the fallback ordering is backwards

**Read this before "fixing" the `summary IS NULL` clause in `denkmal`, or the sentence above
that calls the register the fallback.** Both are still right. There is exactly one measured
class where they are not, and it has its own command rather than a relaxed clause, because
relaxing `summary IS NULL` would quietly replace every Wikipedia summary in range with a worse
one and nothing in the output would say so.

German Wikipedia opens an article on a **vanished** castle with a sentence that locates an
absence. Asked the same coordinate, the register describes what a family would walk to:

> **Wikipedia (outing 3, `Burg Wildenau`):** Die Burg Wildenau ist eine abgegangene
> Niederungsburg im Ortsteil Rübgarten der Gemeinde Pliezhausen im Landkreis Reutlingen in
> Baden-Württemberg.
>
> **LAD, same point:** Mittelalterliche Burg Wildenau: Auf einem Bergsporn zwischen Neckar- und
> Reichenbachtal liegen im Wald die Überreste der mittelalterlichen Burg Wildenau. Die
> trapezförmige, ca. 45 x 20 m große Anlage ist nach Westen und Osten durch zwei noch etwa 5 m
> breite und tiefe Gräben von der Umgebung abgeschnitten.

**The rule, and what it measured (2026-09-01, all 121 published `abgegangen` cards).** A stub is
*contentless* when it declares the place gone and names nothing physically on the ground — a
remains noun (`Mauerreste`, `Wall`, `Graben`, `Fundament`, `Turmhügel`, `Gewölbe`, `Ruine`, …)
that is not merely part of the outing's own name. **23 are substantive and 98 are contentless.**
Everything ambiguous falls on the KEEP side by construction: `Turmhügelburg` and `Wallburg` are
castle typology rather than a claim about the ground, but deciding that needs German castle
vocabulary rather than the shape of the sentence, so those four rows are kept. So is
`Burg Stein` — "letzte Reste wurden nach dem Krieg entfernt" is a statement about absence, and a
statement about absence is content.

Asking all 98 by coordinate, through `denkmal`'s own gates:

| | |
|---|---|
| no monument record on the spot | **28** |
| polygon is a district (> 12 ha) | **3** |
| a bare name, or a component inventory | **18** |
| record says the remains are gone → **stub kept** | **7** |
| record describes no remains at all → stub kept | **6** |
| record describes remains, over 600 characters, and no compression survived review | **8** |
| **replaced** | **28** — 12 that fitted as they stood, 16 shortened |

That is a lower yield than the 16-of-30 probe that motivated the work, and the difference is
entirely two gates the probe did not have. **49 of 98 return a record that reaches the length
and area gates** — 50%, against the probe's 53%, so the source is exactly as good as it looked.

**Compression, and why it is cached rather than computed.** `compressExtract` returns a
different sentence on every run, because the model is sampled. Filling a NULL can live with
that; REPLACING a card's text cannot, because a dry run whose second half is not yet decided is
not a review. So the shortening is **cached by content hash** in `model_cache`: the dry run
computes it, prints it in full, and stores it; `--apply` reads that row and writes it, and never
calls a model at all. A row with nothing cached is skipped with a reason printed. That makes the
dry run a promise instead of an estimate, and it is what let the 26-row bucket be opened.

The key is `sha256(purpose, system prompt, user prompt, source)`. The **model is deliberately
not in it**: a dry run may be answered by the cloud free tier while `--apply` runs with no
`OLLAMA_CLOUD_KEY` at all, and a key that varied by host could not be looked up. Which model and
host answered is recorded *in* the row, as evidence rather than as part of the address.

**Four things the model is not trusted with**, all checked in code afterwards, because ADR 0002
allows a model to *process* fetched text and never to *assert* a fact:

- it may not introduce a word the record does not contain (`ungroundedWords` — every
  non-sentence-initial capital is a German noun and must be grounded in the record, allowing for
  compounds, since `Graben` inside `Halsgraben` is not an invention; every digit run must appear
  verbatim);
- it may not introduce or alter a number;
- it may not come back longer, or still over the ceiling;
- it may not drop the description of the ground — `noRemainsReason` is re-run on the compressed
  text, since a compression that keeps the charters and throws away the ditch has written
  exactly the empty card this pass exists to remove.

Of 26 over-long records, those checks refused 7 for dropping the ground and 1 for adding a noun.

**And one refusal no code check can make.** The dry run prints every compression in full beside
its record precisely so a person reads it, and `--reject <outingId> --why "..."` is how that
review says no. It was needed once. `Burg Mündelstein`'s compression used only the record's own
words — so `ungroundedWords` passed it — and still turned *"Auf einem Bergsporn über dem
Laucherttal"* into *"Über einem Bergsporn"*, moving the castle off the spur it stands on; it
also stated the `Hustneck` identification that the record only supposes. A rejection is
**stored, not deleted**: a deleted row is recomputed by the next dry run and may come back word
for word, whereas a rejected row is still a cache hit, so no later run asks a model about that
record again and the outing keeps its Wikipedia stub.

**`Burg Wildenau` is now reached**, which is worth stating since it is the example quoted above.
Its record is 722 characters against a 600 ceiling; the stored compression reads *"Im Wald auf
einem Bergsporn zwischen Neckar- und Reichenbachtal liegen die Überreste der um 1200 errichteten
Burg Wildenau. Die Anlage wurde 1406 im Zusammenhang mit Familienstreitigkeiten zerstört."* —
every word of it the register's own.

**A stub is never cleared and never traded for a worse stub.** The Wikipedia sentence is
accurate and it warns a parent not to drive out expecting a castle; a blank card headed
`Burg Göffingen` does not. So the register's record must itself describe surviving remains. That
gate refuses correctly on `Burg Hohloch` — *"Spuren der Befestigung - besonders Wall und Graben -
sind heute im Gelände nicht mehr sichtbar"* — and it also refuses three records that were fine:
`Burg Türkheim` (its remains are a `Burghügel`, and `hügel` is not a remains stem because
"auf einem Burghügel" is how half the stubs give a location), `Burg Blauenstein` and
`Wasserburg Daugendorf` (both carry a "gone" clause about a *different* sub-object — the
"Blauhäuslin", the west half of a mound). Three kept cards is the right side to err on: a wrong
keep costs a card its improvement, a wrong replace destroys an accurate sentence.

**Reversibility.** The dry run prints every swap, both texts, and writes nothing. `--apply`
writes the register's text, leaves the layer `harvested` (it is still machine-derived), adds the
register's `source_ref` — which is how a reader tells LAD text from Wikipedia text on the card —
and stores the replaced Wikipedia sentence verbatim in that row's `raw.replacedSummary`, so
every swap can be read back and undone from the database alone.

#### `towers` — 27 pages, and the best structured facts in the project

The Schwäbischer Albverein publishes one page per Aussichtsturm. Those pages state, in
sentences, whether there is a Kinderspielplatz, a Feuerstelle and a Kiosk **at the tower** —
which nothing in OpenStreetMap says for any of them — plus the nearest parking and how far it
is. Matched on the GPS the pages themselves print.

The radius is read off the data rather than chosen. All 27 towers against the whole corpus: 25
matched an outing, every one within **284 m** and 22 of those within 105 m; the two that did
not are towers we have no outing for, and their nearest outing is 6 955 m and 11 660 m away.
There is no ambiguous middle at all, so 300 m is a gap rather than a guess. Fifteen of the 25
are inside the hour.

Only the `Allgemeines` section is read. `Aussicht` names every hill on the horizon and
`Wanderungen` walks through three villages — the Schönbergturm's `Aussicht` mentions a
Kinderspielplatz that is in Pfullingen, down in the valley, and reading the whole page would
put it on the tower's card.

Three rules, each bought by a real sentence:

- **A source that says how far away it is, is saying it is not here.** The Sternbergturm page
  reads "Eine Feuerstelle befindet sich in unmittelbarer Nähe, ein Kinderspielplatz in ca.
  500 m Entfernung". One sentence asserting one fact we want and one we must not take, so both
  go.
- **`nicht` and `kein` disqualify the sentence they are in**, because "eine nicht
  bewirtschaftete Unterkunftshütte" is the opposite of somewhere to eat.
- **`Gasthaus` and `Gasthof` are not in the vocabulary at all.** On these pages they name the
  village pub where the tower key is kept, or a hostelry in a story about 1901. Nothing
  separates those from an on-site one, so both are declined — as are `Kinderspielgeräte` and
  `Spielwiese`, which are not a Spielplatz.

Across all 27 pages those rules produce **zero false positives** and two conservative misses:
the Juxkopf Vesperstube and the Sternberg Feuerstelle.

**No photographs and no prose are taken.** The pages carry no licence statement, so a picture
could only ever be `rights = 'unverified'` and `photos:web` owns that tier. What is copied is
FACTS — a playground exists, the parking is 500 m off — which are assertions with a named
source, and the sentence that asserted each one goes into `outing_tag.evidence` so the claim
can be checked. Opening hours are stored in `source_ref.raw` and displayed nowhere:
`outing_facts.opening_hours` is OSM syntax and "Der Turm bleibt bis auf weiteres geschlossen"
is not that. Giving that sentence a column is a schema change and a real improvement, and it
has not been made.

Only `feature`-kind tags are written, never a `payoff`. `cluster` deletes every
pipeline-written payoff tag when it re-runs, so fighting it over `feuer` would produce a tag
that silently disappears.

### The photo order, written as a run order

```bash
photos:tags → photos → wikipedia:geo → photos:panoramax
```

`photos:mapillary` is left out on purpose: its pictures show the road beside a place, not the place
(see `findings.md`).

`photos:web` and `photos:maps` used to follow, from the time this was one family's private tool and
any picture beat none. They store pictures whose licence nobody knows (`rights = 'unverified'`).
The app serves `rights = 'free'` only, to every viewer, so what they store is never shown, and
`photos:purge-unverified` deletes it. The code and the sections on their gates below remain as a
record of what was measured.

The two street-level stages add very little — two pictures over the whole corpus on the first
Panoramax run — because almost everything near our points is a 360° road panorama, which they refuse (see `findings.md`,
"Before going public"). Run `photos:store` afterwards: Mapillary's file URLs expire.

`photos:tags` is first because it is the only photo stage that starts from somebody's
assertion rather than from a distance: 459 anchor POIs carry a `wikimedia_commons` tag, 2 595
carry `wikipedia`, 1 892 carry `wikidata`, and until it existed nothing in the pipeline read
any of them. It reads them **only from the anchor**. The version that read the whole cluster
gave outing "Burg Stein" a photograph of a sea lion, correctly tagged on a Wilhelma POI 700 m
away — a companion is attached as context, and a picture of the context is not a picture of
the place.

A mapper's tag is evidence, not proof, so every pointer still goes through `titleNamesPlace`:
`Vetterhöhle` points at a file of the Blautopfhöhle and `Frundsburg` at
`Category:Naturschutzgebiet Bürgle`, and both would have looked entirely plausible on a card.
The one place a name is NOT re-checked is inside a Commons **category**: membership of
`Category:Ruine Wielandstein` is already a human saying "this depicts the Wielandstein", the
category NAME carries the gate, and re-checking each member would throw away every picture of
a detail — which is exactly the second and third view a card wants.

#### The category route reaches further than the tag that named it

The Category route is the only one in the pipeline that reliably fills two or three slots on
one card — it contributed 44 of the 68 photographs `photos:tags` stored on its first live run
— and it needed a `wikimedia_commons` tag, which only **55 of the 982** published outings
short of a full card have. Wikidata's **P373** (`Commons category`) reaches the same
categories from the `wikidata` tag instead, and **243** of those 982 carry one. Measured over
80 such outings: 63 yielded a QID, and **24 — 30% — a category that passes the name gate**.
Every one of the 24 whose member files carry coordinates sits within 1.2 km; none was
elsewhere.

The gate earns more here than anywhere else in that file, because a clustered anchor's
`wikidata` tag routinely names the notable thing beside it: outing `Streichelzoo` gets
`Category:Killesbergturm`, `Großvoliere / Sardischer Garten` gets
`Category:Strafvollzugsmuseum Ludwigsburg`, `Wichtel` gets
`Category:Motorworld Region Stuttgart`. Twelve of the seventeen refusals in the sample were
that shape; the other five were right and unprovable, and go with the rest.

**This is also the one category route whose MEMBERS are checked**, loosely, and the asymmetry
with the tagged route is deliberate. A `wikimedia_commons` tag is a mapper naming *this
object's* pictures. P373 names an *item's* pictures, and the items this route reaches are
mostly protected AREAS — nine of the sixteen outings it filled are Naturschutzgebiete, because
a reserve gets a `wikidata` tag from the harvest and almost never a `wikimedia_commons` one.
Membership of an area's category asserts where a photograph was TAKEN, which is exactly what a
geosearch hit asserts and exactly what `photos.ts` says is necessary and nowhere near
sufficient. Ungated it put a buzzard and a falcon in flight on `Am Rank (Röhmsee)`, a flood
dam under construction on `Bühler Tal und Unterer Bürg` and a ball court on another street on
`Spielplatz am Naturfreundehaus`. `titleMentionsPlace` rather than `titleNamesPlace`, because
the file is still inside a human-curated category and the strict rule deletes the detail views
the route exists for. Over the 28 files the ungated version stored it drops seven, six of them
one of those drifted subjects, and none that shows the place.

**Commons category SEARCH by name was measured and refused**, and it is the tempting one
because it is the only route that reaches the **563** outings whose anchor carries no
identifier at all — 57% of the shortfall. Of 20 categories it produced that passed the strict
name gate and had geotagged members, **19 sat more than 3 km away**: `Hügelgrab` →
`Category:Hügelgrab von Wiera`, `Hohler Stein` → `Category:Hohler Stein (Taunus)`, `Grüner
Turm` in Böblingen → `Category:Grüner Turm (Ravensburg)`, `Naturkundemuseum` →
`Category:Naturkundemuseum Niebüll` 665 km off, and `Wichtel` → `Category:Diana Wichtel`, a
person. The name gate cannot help: those categories carry the SAME name and differ only in
geography. And a category is not one wrong picture, it is up to twelve. This is the same
answer as the `photos:web` depth experiment below — a rule that cannot tell two cases apart
declines both — and it is written down so it is not rediscovered.

The article's Wikidata item (`wikipedia` tag → `wikibase_item` → P373) was measured on the
same sample and is not built either: 18 of the 80 yielded a QID that way and **all 24 hits
came from the `wikidata` tag alone**. `wbgetentities`' `commonswiki` sitelink agreed with P373
on all 24, so only P373 is asked.

`photos:maps`, when it was in use, went last and only touched cards the free tiers left short. Its gate is the
coordinate: Google's own pin, read from `!3d/!4d` in the settled place URL, has to land within
400 m of ours. The heading is asked only to corroborate, because demanding an exact name match
would refuse correct answers — outing "Waldspielplatz Grafenberg" is
`Waldspielplatz "Kohlberger Strasse"` on Maps, the same playground under its official name.
It needs Chrome installed (or `CHROME_PATH` set); everything it writes is `rights =
'unverified'` and goes with `photos:purge-unverified`.

### Moving a database: `db:export`, and the seed archive

The repository and the image carry no data. The working database was **722.8 MB when measured, and
665.4 MB of it was `fetch_cache`** — every page the pipeline has ever downloaded. That table is what
stops a re-run asking a village's web server the same question twice, and a server that only serves
the app has no use for it.

`pnpm db:export` writes `data/seed/was-geht.seed.db.gz`: the database without that cache, and
without sessions, accounts, devices, push subscriptions and keys. Measured, 6 seconds:
**722.8 MB → 54.9 MB → 26.9 MB.** It is `VACUUM INTO` and not a file copy, because the working
database runs in WAL mode and the `.db` file alone is not a consistent snapshot of what has been
committed. Of the 54.9 MB, 23 MB is `outing_embedding` — kept deliberately, because without it
search degrades to text matching until somebody runs `index` against an Ollama the server may not
have.

**The archive keeps the household's own entries**, `visit` and the roster included, because no
pipeline can rebuild them. They are plain text in it, also when `WASGEHT_DATA_KEY` seals the database. Never commit or publish it; `data/` is git-ignored.

`pnpm db:seed` (the container runs it before the server) unpacks the archive from
`WASGEHT_SEED_DIR` and then deletes it. **It only ever writes where there is no database yet**, and
there is no `--force`: if one is already there it says so and leaves it alone, because that
database holds `visit`. With no archive it starts empty. How to use this for a new server is in
[deployment.md](deployment.md#starting-from-your-own-seed-archive).

The pictures are not in the image either. They live in `media/` next to the database, written by
`photos:store` or by `pnpm pipeline push`.

### `photos:hosts` — a picture of the village, when nobody photographed the Termin

1 002 of 2 517 upcoming Termine reached no picture at all, and **63 Gemeinde hosts accounted for
every one of them**. These are the Wochenmarkt, the Blutspendetermin, the Vereinsversammlung —
listings nobody illustrates and nobody ever will. The card ladder already reads
`image.host_key`, and the column held exactly one row.

So the stage stores one freely licensed photograph per Gemeinde, from Commons, searched by name.
The design brief asks for this in as many words: a picture of the Veranstalter, if nothing
fitting can be found for the event itself. A view of the village is an honest answer to "where
am I driving", and it never claims to be a picture of the event — `image.host_key` is a
different subject from `image.event_id`, and the gallery labels it as one.

Not the Gemeinde's own `og:image`: nine of eleven of those are the site's template banner,
measured and recorded in findings.md.

Four refusals, in the order they run:

- **Not a photograph.** Crest, coat of arms, logo, Karte, map, Lageplan, seal, flag, plan,
  diagram — by title. And **no PNG**: on Commons a `.png` of a German municipality is almost
  always a locator map or a 17th-century Forstlagerbuch drawing. Two of the first dry run's
  three duds were PNGs that no other rule could catch (`Wiernsheim im Enzkreis.png`, drawn by
  Commons' own locator-map cartographer, and `Ehningen, Andreas Kieser.png` from the 1680s).
- **Not this century.** A title carrying a year before 1950 is refused. The village has moved on;
  Winnenden was being offered an 1898 engraving.
- **Not this Beuren.** The homonym veto. A file publishing a coordinate more than **25 km** from
  the host is refused, where the host's own position is the mean of its own Termine — our data,
  no lookup, no request. A file publishing *no* coordinate is deliberately **not** refused: most
  Commons photographs publish none, and refusing them would throw away the majority to catch the
  homonym.
- **Then the licence gate**, unchanged: a usable licence and a named author, or nothing. There is
  no `rights = 'unverified'` path here.

And the ordering that does the rest of the work, because two of the duds could not be *refused* —
only outranked:

- A file with a **nearby coordinate** beats a file with none. This is what finally beat
  `BeurenOpfenbach.jpg`, a genuine photograph of a genuine Beuren 170 km away in Bavaria that
  publishes no coordinate at all and passed every name gate in the repo. Beuren now gets
  `Beuren mit Burg Hohenneuffen.jpg`.
- Inside each group, a **view** (Blick, Ansicht, Panorama, Ortskern, Marktplatz, Rathaus…) beats
  an ordinary photograph, which beats a **close-up of municipal infrastructure** (Kläranlage,
  Ladestation, Gedenktafel, Kreuzstein, Wasserturm…). A demotion, never a refusal — each of those
  is a real, correctly located photograph and would still be an honest last resort. It moved
  Neckarwestheim from its sewage works to Schloss Liebenstein, and Zwiefalten from an EV charging
  post to a view of the village.

Measured. Ten of ten probed hosts returned a licensable, correctly named file before a line was
written; the run stored **61 photographs for 63 hosts**, refusing 30 files on distance and
finding nothing named for two. One of those two, Neckartenzlingen, turned out not to be Commons' fault at all — see findings.md; the other, Owen, is four letters and falls below the distinctiveness gate. Upcoming Termine with a reachable
picture went **1 515 → 2 498 of 2 517**, and Termine with neither a picture nor a summary fell to
19.

`--dry-run` prints every choice with its licence and author and writes nothing; use it, the duds
above were all caught that way. `CANDIDATES = 8` is not a knob worth turning — twenty was tried,
cost more requests, drew 429s on the licence batch, and *lost* 43 Termine of coverage.

Run `photos:store` afterwards, or the 61 new pictures stay hotlinks.


### `photos:store` — the pictures live here now

Every picture on every card used to be a hotlink. Opening the Umkreis list made one request per
row to `upload.wikimedia.org`, `img.oastatic.com`, `bilder.spielplatztreff.de` and a dozen
municipal Typo3 installs, on every visit. Two things were wrong with that, and only one of them
was speed.

**It leaned on strangers' servers for our convenience.** Wikimedia can carry that traffic and
says so. A Gemeinde's website being hit fifty times because somebody scrolled a list did not
agree to anything, and it is the same courtesy argument that already gives the event harvest a
`municipal` lock.

**And the sizes were absurd for a phone.** Measured over the distinct URLs in the corpus:

| tier | distinct URLs | mean bytes fetched |
|---|---|---|
| `wikimedia` | 1 732 | 225 KB (already a 960px Commons thumbnail) |
| `web` | 1 345 | 560 KB |
| `destination_one` | 15 | 905 KB, one at 1 357 KB |
| `press` | 5 | originals, chunked, multi-MB |

A list row paints its picture 96 CSS px wide and was downloading a 900 KB original to do it.

The stage fetches each distinct URL **once, ever**, and renders two WebP widths into
`data/media/<shard>/<stem>-<width>.webp`, where the stem is a SHA-1 of the source URL. 480 is a
row or a deck thumbnail on a 3× phone; 1080 is a full-bleed hero on the same phone. Nothing in
between earns its disk, and nothing above 1080 is pixels the screen can show. Measured on the
first 37 files: **16.6 MB in, 5.7 MB out for both widths** — a row thumb went from a ~450 KB
mean to **33 KB**, a hero to **125 KB**.

`image.local_path` gets the stem. The client prefers it and falls back to `url`, so a store that
has not caught up with a harvest degrades to exactly the old behaviour rather than to blank
cards. `url` is never rewritten: it is the provenance, and it is what a re-run re-fetches from.

**It changes no rights.** A stored copy of an unverified picture is still unverified, and the app
answers 404 for it. `photos:purge-unverified --apply` deletes the rows and the files together;
deleting only the rows would leave the pictures on the disk, and "we deleted them" would be true
about the database and false about the machine.

Serving is `/media/<stem>-<width>.webp`, cached for a week and then revalidated: the stem is a hash
of the source URL, not of the bytes, so `--force` can change what a name holds.

### `facts:repair` — a one-off, already run

`facts` is the only stage that retires an outing for ACCESS, and its rule was wrong in two
ways that share a shape with the `/^wald/` mistake below: it read one tag while the object
carried the tag that contradicts it.

**`access=no` is not a barrier when the same object says `foot=yes`.** On a `highway=path`
that pair means "not a public right of way for VEHICLES", and the mapper says so in the very
same tag dictionary. Three outings went out that way. `Barfußpark Hallwangen` is the one that
stings: a barefoot park with a Kletterwald, a trampoline park, a water playground, four more
playgrounds and a picnic shelter with a fireplace, retired because three of its
`leisure=barefoot` segments are closed to cars.

**`access=permit` is a booking, not a barrier.** Seven more, among them `Grillplatz Conweiler
am Panoramaweg`, `Grillplatz Miss` and `Grillplatz der Deifelzunft` — municipal grill sites
tagged `reservation=required` with the Gemeinde as operator. "Reserve it with the council" is
a fact about how you visit, not grounds for hiding the place. `permit` is gone from
`NO_ACCESS`.

`noPublicAccess` is now the single exported predicate, and `facts:repair` calls it rather
than carrying a list of ids — same reason `photos:repair` does. Everything it still refuses
stays refused: 105 rows of sealed caves, mine adits and private Burgen. An access value with
no `foot` tag is still a refusal, because silence is not a contradiction.

It restores to **`candidate`**, never straight to `published`: the prior status was not
recorded, and guessing it would put a row on the phone that no gate ever passed. Worth saying
plainly — that means this command puts nothing back on the deck by itself. `publish` promotes
**none** of the ten, every one being beyond the hour or look-at-only; `Barfußpark Hallwangen`
is 73 minutes away. That is a question about the drive radius, not about access. It also
DELETES the `no_public_access` exclusion rather than calling `reopen()`, which refuses because
the reason is hard (ADR 0004) — that rule is about a human changing their mind, and this is
the pipeline withdrawing a claim it should never have made.

### `cluster:repair` — a one-off, already run

The gate above stops `cluster` making more of them; it does nothing about the rows already on
the site. On 2026-08-31 that was **45 of the 1 153 published outings** — a residential street
called `Nebelhöhlestraße` ten minutes from home, a children's second-hand clothes shop called
`Zwergenwäldchen`, a private Kita called `Kindergruppen Zwergenreich e.V.`. The tally:
16 `amenity=kindergarten`, 9 `highway=residential`, 6 `amenity=childcare`, 4 `highway=trunk`
(all four the Wildparkstraße), 4 shops, 3 `highway=unclassified`, 1 `highway=living_street`,
1 `highway=bus_stop`, 1 `office=association`.

7% sounds survivable, and where they land is the reason it is not. None of them can ever earn
an endorsement — nobody writes an article about a Kita — and "Entdecken" sorts
`endorsement ASC` because the unknown is the product. So they dealt off the **top** of the
deck: 5 of the first 20 cards, and the first thing every photo stage spent its budget on for
the same reason. Afterwards the first twenty are `Barfußpark Metzingen`,
`Grillstelle Hannikelhäusle`, `Unterhausen - Nebelhöhle`, `Kneippanlage` and so on down.

It **rejects, it never deletes**: a rejected outing is the record that we considered this and
refused it, `publish` only ever promotes a `candidate`, and the hard `not_an_outing` exclusion
it writes (ADR 0004) keeps clustering off the anchor even if the gate is later loosened. It
swept 75 candidates on the same rule — all of them beyond the hour today, so `publish` at its
default would have left them, but `--max-drive` is a flag and they are otherwise rows a human
curates through. It refuses to touch anything the family has decided about: a `human` entry in
`field_layers`, a visit, a snooze, a hand-set tag, a place in a collection. That count was 0
and is printed anyway.

Re-running it now finds nothing, which is the point.

### `outings:dedupe` — one place, one card

`cluster` merges two POIs into one outing when they are close enough **and** named alike.
Where either half of that fails it makes two, and the deck offers the same afternoon twice.
Run against the 1 069 published rows on 2026-09-04 it found **27 groups and 35 surplus rows,
20 of them published**: `Brillenhöhle` twice 17 m apart, `Burg Frauenberg` 22 m,
`Grillplatz (Stuttgart)` 30 m, `Römerstraße (Heimsheim)` four times along 3.2 km, and the one
that started this — `Pfullinger Sagenweg`, `Pfullinger Sagenweg` and `Der Pfullinger Sagenweg`.

**The predicate is `names:qualify`'s own argument read backwards.** That stage declines to
qualify a group whose members all sit in one municipality, because "the qualifier
distinguishes nothing"; the reason it distinguishes nothing is that the rows are the same
place. So the test is **same base name** (trailing `(…)` and a leading article removed,
`normalizeName`d), **same municipality**, and close enough that the coordinates do not
contradict it.

How close depends on what the name is worth as evidence, and the corpus answers that rather
than a number picked to make the answer come out right:

| the name is | ceiling | why |
|---|---|---|
| a linear feature — `…weg`, `…pfad`, `…steig`, `…straße` | 3 500 m | a named path has one name per town and is mapped as anchors strung along it |
| unique to its municipality | 2 000 m | nobody else in this town is called `Burg Göffingen`; distance is only a sanity check on the geocode |
| shared with another municipality | 500 m | `Grillplatz`, `Grabhügel`, `Waldspielplatz` are kinds, not names, and the coordinates carry the whole claim |

The linking is single-link, because that is the shape a mapped trail has: four
`Planetenweg (Winterlingen)` anchors chain across 2 km even though the ends are further apart
than any one hop.

**It merges before it retires.** A duplicate is not junk — it is a second independent harvest,
and it is routinely the half holding the picture. Every doomed row's photographs, source
references and payoff tags move onto the survivor first, along with any of `summary`,
`walk_km`, `ascent_m` and the car park (all four columns together, or none) the survivor has
no value for. The first run moved 11 photographs, 2 sources, 3 payoff tags, 1 summary and
1 fact. What does **not** move is `outing_poi`: the losing row's membership is the record of
what was clustered, and re-pointing an anchor would give the survivor two.

**Which row stays is decided without looking at pictures or summaries** — endorsement, then
the oldest id. The survivor inherits both either way, so ranking on them would only trade away
the one thing that cannot be moved: the slug, which is in the family's bookmarks.

It rejects, never deletes, and writes the survivor's id into the loser's
`extras.duplicate_of`, so a merge can be read back and undone. It writes **no exclusion row**,
unlike `cluster:repair`: the two rows have different anchors, and an anchor exclusion would
stop `cluster` ever proposing that POI again even if the merge turns out to be wrong.
`publish` only promotes a `candidate`, so the rejection sticks on its own. It refuses to touch
anything the family has decided about, through the same `humanClaim` `cluster:repair` uses —
a claimed row is never the loser, and if that leaves fewer than two rows the group is left
whole.

**What it deliberately does not reach**, and this is ADR 0002 rather than an oversight:
`Heidengraben (Grabenstetten)` is still four cards, minus the one pair 479 m apart that it did
merge. The name is shared with Hülben and Erkenbrechtsweiler, so it is judged on coordinates
alone, and the rampart's sections are 1.6 km apart. A rule that cannot tell "one place mapped
four times" from "four sections of one earthwork that are four different walks" declines both.

### `photos:repair` — a one-off, already run

`cluster` promotes a photograph the moment it creates an outing, from the `image` tag on a
member POI. For a long time it did that with no gates at all: it took the first member
carrying the tag, called whatever URL it found a Commons file, and credited it to "Wikimedia
Commons". 348 rows. Twelve of them were served from `mapio.net`, a district council CMS, a
town wiki and a Wayback capture of Panoramio — stored as `tier = 'wikimedia'`, taking the
`rights` default of `'free'`, and therefore *surviving* `DELETE FROM image WHERE rights =
'unverified'`. The sentence in migration 0008 calling that query "a complete and sufficient
purge" was false for as long as those rows existed. Thirty-three more were correctly hosted
photographs of the wrong place: `Burg Bonlanden` showing the Fildorado swimming pool,
`Ruine Berg` showing the Stuttgart tram museum.

The stage now refuses a non-Wikimedia URL outright rather than downgrading it to the web
tier — `photos:web` is the stage for open-web pictures and clustering is not a photo source —
and gates the filename with `titleMentionsPlace`, which is loose on purpose: see the comment
on that function for why tightening it to `titleNamesPlace` would delete about 120 correct
photographs.

`photos:repair` cleans up what the old code already wrote. It is a command rather than a
migration because the name gate is TypeScript and a migration could only carry hardcoded row
ids, which denote different photographs in a database rebuilt with `db:reset`. It prints
before it deletes; `--delete` is a separate decision. Run on 2026-08-31 in two passes: **45
rows** removed of the 348 uncredited ones (8 outings emptied, 4 published), then **88 more**
once the selector was extended to credited rows (74 outings emptied, 15 published). 133 rows
in total. Re-running it now finds nothing, which is the point.

**Run it before `photos:licences`, never after.** That second pass exists because the backfill
selects a superset of the same rows and applies no name gate, so it credits a photograph of
the wrong place exactly as happily as a right one — and a row with a licence was invisible to
the original selector forever. 88 rows had already gone that way, `Burg Bonlanden` still
showing the Fildorado pool among them. They are reached by `distance_m IS NULL`, which is
clustering's signature: `photos` and `wikipedia:geo` both always record a distance.

That predicate also catches `photos:tags`, which stores the members of a Commons **category**
without re-checking each filename — correctly, because membership of
`Category:Ruine Wielandstein` is already somebody saying the file depicts it. No column tells
the two writers apart, so the separator is time: `photos:tags` first ran at 09:05 on
2026-08-31, and the repair bounds itself to rows older than that. Five rows fall on the far
side and are deliberately left alone.

**A deletion count is not an error count.** For 22 of the 88 (25%) a five-character prefix of
the outing's own name does appear in the filename — German compounding defeating a substring
test, as in `Dohlenbachwasserfall` against `File:Dohlenbach-Wasserfall Bild 1.jpg`. That is a
floor, not a total: it cannot see an alias, and the set holds `Ruine Hohengerhausen` /
`File:Rusenschloß.jpg` and `Burg Wirtemberg` / `File:900-52 Schloss Württemberg.jpg` too, so
the real figure is nearer a third. They go because nothing in a filename separates "known by
another name" from "a photograph of somewhere else", and ADR 0002 says a rule that cannot tell
two cases apart declines both. An alias resolver would fix this properly and does not exist.

### `photos:dedupe` — the same picture twice, on 291 cards

The same promotion had a second fault, and it was the largest visible photo defect in the app.
`cluster` guarded itself with `NOT EXISTS (... url = ?)`, and `photos:licences` **rewrites**
`url` when it credits a row — Wikidata's `Special:FilePath/Foo.jpg` becomes a rendered
`800px-Foo.jpg`. So the guard stopped matching and the next clustering pass inserted the same
photograph again. **291 outings held one picture twice, 281 of them published**, and every one
of those cards looked like a gallery while cycling between two copies of one file. That is the
exact failure "two or three pictures per entry" was asked for to prevent, and it counted as
success in every measure we had.

The gate now asks `holdsCommonsFile` — identity is the **file**, via `commonsTitle`, not the
URL string. That also removes the silent no-op rather than instrumenting it: there is no
longer an INSERT that can match nothing, so there is no `.changes` to check.

`photos:dedupe` swept the existing 291. It keeps the **credited** copy — the one with a licence
and a named author, which is both the publishable row and the one the app can put a credit line
under — and drops the twin. A group that is not exactly one credited row plus uncredited ones
is reported and skipped rather than resolved by a tiebreak; there were none. Cost zero
coverage, as predicted: published outings with a picture stayed at 656, while published cards
showing two or more pictures fell from 367 to 236 — that difference is how many "galleries"
were the duplicate illusion.

Note the normaliser is `commonsTitle` + Commons' own title rules, **not** `fileVarietyKey`.
That one strips digits and folds in the uploader, so it answers "same view" rather than "same
file": it would merge `Hohengundelfingen 2` and `Hohengundelfingen 3` and delete a real
photograph, and it would not match the duplicate pairs anyway, because the uncredited twin has
a NULL author. Measured on the live table: 291 groups by title, 0 by variety key.

### `wikipedia:repair` — the run that stored a map as a photograph

`wikipedia:geo` run 85 put the **Baden-Württemberg state relief locator map** onto 33 cards as
their photograph. Credited, correctly licensed, 0 m away, through every other gate.

The cause is worth knowing because the code looked right in every tool anyone used on it.
`NOT_A_PHOTOGRAPH` is the regex that keeps a coat of arms and a locator map off a card, and
three of its alternatives — the word-boundary forms of *map*, *logo* and *flag* — were sitting
in the file as literal **backspace bytes** (0x08), written there by a script through a shell
that ate the backslashes. In a string literal that escape is a backspace; in a regex it is a
word boundary. The regex compiled. It read correctly in an editor, in `git show`, and in
review. It still rejected `Wappen` and `Karte`, so it still looked like it worked — and it
never rejected a map again. `od -c` is what found it. Alongside it, the lead-image exemption
trusted `files[0]` even when the article had no lead, so the alphabetically first icon
inherited the exemption an editor's choice was supposed to earn.

`wikipedia:repair` undoes that one run. **It re-implements no predicate**: it replays the
stage's own `parseArticle` over the stage's own cached response bodies from `fetch_cache`, then
asks the stage's own `articlePhotoTitles` which files were allowed. An audit that rebuilds the
file list by hand gets a different answer, and one did — it took the lead image off the end of
`original.source` without dropping the query string, so `files[0]` was a title with
`?utm_source=…` glued to it, matched nothing, and **31 genuine editor-chosen lead images were
reported as wrong photographs**. That is the same class of mistake as the backspace bytes: a
copy of a rule drifting from the rule. Three tests now pin it.

Removed, in two passes: **51 photographs** (34 cartography or heraldry, 17 naming somewhere
else) and **4 summaries**, then **7 more photographs** that came from the same wrongly
attributed articles. Coverage cost 47 published cards falling back to no picture, plus 2 more
in the second pass — an honest gap in place of a locator map.

Two refusals worth recording. `describesASettlement` is the stage's ADMISSION gate, and using
it to DELETE inverts what a false positive costs: there a wrong yes skips one outing, here it
destroys a correct description. It has them — *"Der Sirgenstein ist ein steinzeitlicher
Wohnplatz … einem Ortsteil von Blaubeuren"* trips it on `Wohnplatz` and `Ortsteil`, and that
summary is right. So the repair also requires that the article is **not the outing's own**,
which is what actually separates the damage: the four bad rows took a *village's* article for a
thing standing in that village. And when an article turns out not to be about the place, the
**photographs go with the summary** — the file gate cannot catch those, because it asks whether
a file belongs to its article, having trusted the article-level decision that just turned out
to be wrong.

The window is pinned to run 85 with **both ends closed**, so the re-run with the fixes in place
is not swept.

### `summaries:repair` — the tower described as a village

`summarise` starts from the `wikipedia` tag on an OSM object, and a viewing tower's tag very
often carries the **municipality's** article rather than the tower's. So `Zwei-Eichen-Turm`
read *"Pliezhausen ist eine Gemeinde in Baden-Württemberg"*, `Sternenbergturm` read
*"Münsingen ist eine Stadt…"*, and `Lindenbachsee` read *"Weilimdorf ist ein Stadtbezirk…"*.
Eight summaries, four of them viewing towers. This is older and wider than run 85, so the sweep
is **not** run-scoped.

It reads the **stored summary**, not a cached article, and that is not a shortcut: the
`summarise` era's extracts were never cached in a shape that survives — only 198 of 611
summaries trace back to a cached body — and `source_ref` is no help either, because every one
of the eight names the outing's *own* article. The recorded reference and the stored text
disagree, so the text is the only honest evidence of what the text says.

**Two conditions, and the second is what makes the first safe to delete on.**
`describesASettlement` is an admission gate; on its own it catches ten and two of those are
right — `Schloss Leonberg` and `Schloss Granheim` trip it on a *mention* of their town. So the
outing's own identifying words must also be **absent from the opening sentence**. Note where
Granheim's trigger sits: its first sentence is about the castle and it is the *second*, still
inside the 300-character head, that declares the village — which is exactly why the second
condition looks only at the opening. The subject of a summary is what it starts with, not
everything it goes on to mention.

`source_ref` is deliberately **not** deleted here, unlike in the run-85 repair. There the
reference named the wrong article and had to go with it; here every reference names the
outing's genuine own article — the tower really does have one, often a stub — so it is correct
evidence backing the endorsement score, and removing correct data to tidy up incorrect data
would be the wrong trade.

**What it does not reach.** Outing 625 `Sternbergturm` carries *"Die Burg Gomadingen ist eine
abgegangene Höhenburg…"* — a different **place**, not a settlement, so the first condition is
false. The second alone would reach it and would also destroy correct summaries whose subject
is merely spelled differently (`Ruine Limburg (Schwäbische Alb)` against *"Die Limburg ist eine
abgegangene Höhenburg bei der Stadt Weilheim"*). It is left for a human rather than given a
rule invented to fit one row.

### `summaries:junk` — the Q-number, and the cave two hundred kilometres away

Two rules, one command, and each doomed row says which one reached it.

**"An identifier, not a description."** German Wikipedia's `prop=extracts` answers with the
article's Wikidata link when the article has no lead prose of its own:

```json
{"pageid":375527,"title":"Unterhausen (Lichtenstein)","extract":"Wikidata: Unterhausen (Q47525111)"}
```

That reached thirteen cards. `Hallenbad Unterhausen` read *"Wikidata: Unterhausen
(Q47525111)"*, and so did seven viewing towers, two swimming pools, a lake, a grill site and a
vanished manor. It slipped through everything, and each gate it passed had a good reason to
let it: it is 33 characters, so `summarise`'s `length > 30` clears it; it names no settlement
category, so `wikipedia:geo`'s `describesASettlement` reads it as a place rather than a
village; and it is shorter than `TARGET_CHARS`, so it was never even offered to the model for
compression. Per ADR 0002 the correct value is NULL — a blank card says nobody has written
this up, and a Q-number says the same thing while looking like a description.

The gate is `usableExtract` in `summarise.ts`, **anchored at both ends**, and both writing
stages now hold it: `summarise` refuses the extract, and `wikipedia:geo` refuses the whole
article. Refusing the whole article there is the conservative half and it is deliberate — with
no readable extract, gate two cannot run at all, so admitting the article would be trusting the
name gate alone, which is exactly how `Unterhausen (Lichtenstein)` became a swimming pool's
description in the first place. The repair **imports the same predicate** rather than
restating it, for the reason written at length above `repairWikipediaRun`: a copy of a rule
drifts from the rule.

Twenty-three such extracts are sitting in `fetch_cache`, so ten more would have landed on the
next run had the gate not gone in.

**"Describes a place in another state."** Outing 1067 `Kirschbaumhöhle`, geocoded to
Merklingen in the Alb-Donau-Kreis, read *"Die Kirschbaumhöhle ist eine im bayerischen
Landkreis Forchheim auf der Fränkischen Alb gelegene Schachthöhle"* — a cave on the Franconian
Alb, about 200 km away.

**It is not a homonym**, and that matters, because a homonym is the failure this pipeline keeps
having and the fix would be somewhere else entirely. Every step we took was right. The outing
is anchored on Wikidata item Q44023906; that item's only sitelink is that article; `summarise`
copied it faithfully. What is wrong is one field upstream: Q44023906 describes itself as
*"Karsthöhle im Landkreis Forchheim in Bayern"* and carries `P625 = 48.522, 9.756`, which is on
the Swabian Alb. Wikidata put a Bavarian cave in Merklingen. We harvested it, built an outing
there, and described it correctly.

**How far that reaches was measured, not argued**, because a wrong coordinate names no region
and a keyword test cannot see one. Every Wikidata item anchoring an outing — 1 438 of them —
was asked for its `P131*` administrative chain and checked against where we had put it. 52 sit
outside Baden-Württemberg; 51 of those are genuinely Bavarian places east of Ulm, all
candidates, all beyond the hour, none published and none with a summary. **Exactly one** —
this one — is a published outing inside the hour whose item belongs somewhere else. One row,
not a class.

The rule in the code is the cheap offline proxy for that audit, and it is only safe because of
its second half. Naming another state is not enough: outing 383 `Tötungsanstalt Grafeneck`
says *"Die Opfer stammten vor allem aus Bayern"*, which is a sentence about people rather than
about where Grafeneck is. So the state must be named in the **opening declaration** — the same
`OPENING_CHARS` window as the settlement sweep, for the same reason — **and** Baden-Württemberg
must be absent from the whole text, which every correct summary of a place in this corpus
names. Together they reach outing 1067 and nothing else in 784 summaries.

`source_ref` is left alone by both rules, as in the settlement sweep. Rule one's article is
usually the outing's own stub; rule two's article is a true statement about a Wikidata item
whose *coordinate* is wrong rather than whose text is.

**What it does not do is judge outing 1067 itself, and somebody should.** It is a
single-member cluster whose only evidence is that one mis-placed item, so there is no cave at
Merklingen for the now-blank card to describe. Retiring a published place is a curation
decision and `exclusion` (`wikidata_id` / `unverifiable`) is where it belongs, not in a
summary repair.

### `summaries:article` — the card describing the place next door

A cluster carries the `wikipedia` tags of everything in it, and until now `summarise` had no
opinion about which of them was about the outing. The rank in `candidateSql` orders the POI a
tag sits on — the outing's own POI, then the anchor, then a member — and that is the right
order, but it cannot see what the tag SAYS. So whenever the anchor carried no article a
member's won, and the card read:

| outing | what the card said |
| --- | --- |
| `Wolfertturm` | *"Das Stadtschloss Ehingen war der Wohnsitz der Grafen von Berg-Schelklingen…"* |
| `Egelsee` | *"Die Burg Wartenberg … ist eine abgegangene Höhenburg auf dem Wartberg…"* |
| `Streichelzoo (Stuttgart)` | *"Der Killesbergturm in Stuttgart ist ein 40,4 m hoher Aussichtsturm…"* |
| `Ziegen, Lamas, Hühner, Schweine` | the same Killesbergturm article again |

**The gate is `articleNamesOuting` and it has THREE answers, which is what separates it from
`articleNamesPlace` in `wikipedia:geo`.** That one strips the municipality from both sides,
because a geosearch hit is linked to the outing by nothing but a coordinate and the village's
own article must not pass on the village's name. Here the tag was written onto THIS object by
a mapper, which is far better evidence, and stripping the settlement leaves `Burg Haigerloch`
as the word *burg*: measured over the 471 published summaries carrying a Wikipedia reference,
the strict gate refuses 60 and **56 of those are correct**. So the settlement stays and the
gate is allowed to say it cannot tell.

- **agrees** — the two names share a word that could identify one place, through containment
  (`Roßbergturm` / `Roßberg`), a shared stem of six characters (`Gönninger` / `Gönningen`) or
  one edit outside the first four characters (`Reutin` / `Reuthin`, `Katherinen-` /
  `Katharinenlindenturm` — both real, both correct, both deleted without that rule). The onset
  has to match because `Ehingen` and `Eningen` are also one edit apart and sixty kilometres
  apart.
- **undecided** — one of the names carries no word that identifies one place. `Burg Teck`,
  `Schloss Riet` and `Max-Eyth-See` are the whole of their own names. Refusing them costs 20
  correct summaries in 440 and gains four, so nothing is refused and the POI rank decides.
- **contradicts** — both names identify something and they identify different things. That is
  the wrong-place shape, and it is the only answer that refuses.

`summarise` therefore picks an **agreeing** article ahead of an **undecided** one, keeps the
POI rank inside each group so two runs choose the same article, and stores nothing at all when
every candidate contradicts — NULL being the correct value under ADR 0002. `--dry-run` prints
the choice and its verdict per outing and writes nothing.

**The repair is deliberately narrower than the gate.** `source_ref` says which articles an
outing has ever been attached to; it does not say which one the stored TEXT came from, and 161
of the 471 have several. So `summaries:article` first has to SEE the article in the summary —
every identifying word of its title inside the opening 200 characters, which is Wikipedia's
own habit of naming its subject in the first sentence used as evidence rather than assumed —
and only then may the gate contradict it. **8 of 609 published summaries** were cleared, and
15 across every status. The one false condemn is outing 189 `Ruine Turmberg (Aichelberg)`,
described by `Burgruine Aichelberg`, which is the same ruin under the name Wikipedia chose; it
still holds a `Ruine Turmberg (Aichelberg)` tag, so the next `summarise` run puts a right
summary back, and until it does a blank card is the correct value.

The wrong article's `source_ref` goes with the text — it is a claim about somewhere else —
and the outing's other references stay, because they are correct evidence and they are what
`summarise` re-reads.

### What is wrong with the summaries that is NOT fixed here

Measured over all 784 stored summaries on 2026-09-01, so that a later reader knows which of
these were looked at and rejected rather than missed.

**Fragments are the source, not a truncation, so there is nothing deterministic to fix.** The
worry was that an over-long extract was being cut mid-sentence somewhere. It is not: of the
784 summaries, 461 are a **verbatim** copy of source text still held in `fetch_cache` or a POI
tag, 49 are a model compression of one, and exactly **one** is a proper prefix of its source.
The rest trace to sources not retained in a comparable shape (the monument register, the
destination.one pool, and the pre-cache `summarise` era). `Keltische Viereckschanze` (outing
2395) is the shape of the whole class: its card reads *"Die Viereckschanze
Leinfelden-Echterdingen, genannt auch „Riesenschanze", etwa zwei Kilometer westlich der Stadt
Leinfelden-Echterdingen im Landkreis Esslingen in Baden-Württemberg."* — no finite verb, no
end — and the cached API response holds exactly that string. German Wikipedia's own article
opens with a verbless sentence. Cutting on a sentence boundary would not have helped; there is
no later sentence to cut to. A model rewrite would have to supply the verb, which is supplying
a fact the source does not contain, and ADR 0002 refuses that. Left alone.

**The "abgegangen" summaries WERE the open item here, and are now `denkmal:vanished`.** 121
published cards carry a German Wikipedia castle stub declaring the castle gone. Deleting them
was refused — the text is accurate and it warns a parent not to drive out expecting a castle,
which a blank card headed `Burg Göffingen` does not — and the answer turned out to be the
monument register, asked the same coordinate, for the ones that say nothing else. 23 of the 121
say something about the ground and are left alone; of the 98 that do not, **28 now carry the
register's description instead** — 12 that fitted a card as they stood and 16 shortened by a
cached compression a person read first — and every refusal is a rule that can be read firing.
The rule, the counts and the three cards it wrongly declines are written up under
[`denkmal:vanished`](#denkmalvanished--the-one-place-the-fallback-ordering-is-backwards).

**A name gate over the heritage-register summaries was measured and killed at 11.7%.** The
register and the OSM `description` tag carry no article title, so the only thing
`articleNamesOuting` can be asked about is the summary's own opening declaration. Asked that
way it condemns **64 of the 546 published summaries that were not on the hand-flagged list**,
and the great majority of those are correct, because a Landesdenkmalpflege record describes
what is on the ground without ever naming it: *"Die Anlage umfasst eine mittelalterliche
Wasserburg"*, *"In diesem Gebiet liegt eine Gruppe von 24 Grabhügeln"*, *"Auf der Kuppe des
Heiligenbühl wurden 1932 die Fundamente eines Gebäudes freigelegt"*. Nothing in a name test
separates those from *"Römerzeitliche Siedlung: Nördlich der Stuttgarter Straße…"* on
`Minigolf Maichingen`, or four hallstattzeitliche Grabhügel on `Waldspielplatz Saulach`, and
ADR 0002 says a rule that cannot tell two cases apart must decline both — which here means
deleting the correct ones. **So those cards are still wrong.** The register record is chosen
by polygon containment and every failure of it is a modern amenity standing inside an
archaeological monument, so the rule that could reach them is a KIND mismatch rather than a
name one. Unmeasured, and the next thing to try.

### `vanished:retire` — the four cards that are a field, and the 144 that are not

**Read this before widening it.** 148 candidate-or-published summaries say the named thing is
gone and this command rejects **four** of them, which looks like a rounding error and is the
whole point: `denkmal:vanished` already improved the ones the register could describe,
`cluster` already refuses a vanished castle its kind-derived payoff, and `look_at_only` already
keeps the quiet ones out of the deck. What was left is a class those three do not touch — a
card promising a castle, standing where one was, with nothing else in the row at all.

Three gates, and all three are somebody's statement rather than a hole in our coverage:
`summarySaysGone` on the summary; `remainsMentions` over the NAME AND the summary together;
and no companion POI of any role, no picture and no payoff tag. Published corpus: 103 say gone,
70 name nothing on the ground, 6 hold nothing else, 4 retired. The two spared at the last gate
— `Burgruine Döffingen` and `Burg Dietenburg` — are the measurement's own evidence that the
remains-noun test is load-bearing.

**`remainsMentions` is called with an EMPTY name here, and that is not a copy-paste slip.**
`denkmal:vanished` passes the outing's name so that `Ruine Lichteneck` cannot vouch for itself;
there a hit means "leave the card alone" and the scrub makes the rule conservative. Here a hit
means "keep the card", so scrubbing would make it aggressive — measurably: with the name
scrubbed the sweep condemns `Burgrest Fischburg`, whose title is Wikipedia asserting that a
Burgrest is what is there.

The exclusion is **soft** (`gone`), unlike `cluster:repair`'s hard `not_an_outing`: every gate
is an absence, and one bench, one Commons photograph or one register record describing a Graben
makes the row admissible again. Nothing is deleted. The looser rule that was measured and
killed — 42% false-condemn — is in `docs/findings.md` under "Retiring cards".

### `names:english` — nine cards that spoke English, and three that only looked it

All content is German (design brief §2). The corpus had two sources of English and they are
both upstream: two Burladingen municipalities publish a machine-translated destination.one
export, and Wikidata's default label for a German castle is English.

**The hard half is what it must NOT touch.** `Adventure Golf 817`, `Adventure Golf (Stuttgart)`
and `M3ELF Adventure Park` are English words and German places — that OSM `name` is what
Citygolf Stuttgart GmbH and m3elf.de call themselves. So the rule never fires on a word inside
a name: only on an English category noun in the category POSITION (leading, or trailing for
Wikidata's `<Name> Castle`), and only when the outing's anchor `kind` agrees. Three things line
up before one word changes. The German word comes from `GERMAN_KIND`, a copy of `FEATURE_LABELS`
in `public/js/format.js` — the household's own vocabulary, already on the card under "In der
Nähe" — pinned by a test so the two cannot drift. The proper name is copied verbatim.

**The summary is cleared, never translated** (ADR 0002), and the gate on it took two attempts.
The first was "this string is character-for-character the anchor's own `dest_one_text`", which
is a statement about PROVENANCE and says nothing about language; its dry run offered to clear
thirty-odd good German sentences, because those are the export's own words too. The version
that shipped adds a standalone-English-function-word test and a German-function-word veto that
must both agree; over all 937 summaries it flags 10 and all 10 are English.

One row is renamed off a source classification with nothing in the corpus to check it against —
`Untersulmetingen Castle` is Wikidata `Q23413`, which `sources/wikidata.ts` reads as `Burg` —
and the command prints `LOOK AT THIS ONE` beside it rather than renaming it silently.

### A card holds three photographs, not one

Three is the FLOOR, not the target. `MIN_IMAGES_PER_OUTING` (3) decides which cards still need
work — the selection queries ask for outings with *fewer than three* rather than *none*, so a
place already showing one picture is still topped up — while `MAX_IMAGES_PER_OUTING` (8) is
what a stage may fill to once it is there. `detail.js` cycles through however many rows exist.

None of them relaxes an accuracy gate to reach three. A place that yields one demonstrably
correct photograph keeps one, because three chances to attach a picture of somewhere else is
worse than one picture. Variety is judged cheaply and conservatively: on Commons by
(uploader, title stem), on the open web by the image filename with the size, crop and hash a
CMS decorates it with stripped off, capped at two pictures per website — and both stages start
from what the CARD already holds, not from an empty set, so a second run cannot put the same
photograph beside itself.

`photos:web` used to allow one picture per host and nothing else. That guarded against a site
serving its press photo three times and did not guard against four sites reposting one press
photo, which is the case its own comment described; it also refused the second frame of a
gallery, and `spielplatznet.de` and `spielplatztreff.de` between them hold several photographs
of most playgrounds in this region. Comparing the FILE answers the duplication question
directly, and the host cap now sits on top of it rather than standing in for it. Measured over
250 outings, that plus the card-level seeding took cards reaching three photographs from +6 to
+23 without a wrong-place picture attributable to the cap.

**Reading further down the search results was measured and refused.** `RESULTS_CONSIDERED` is
12, and 30 is free — Bing renders about thirty-five hits into the one page the stage already
fetches, and the name and municipality gates apply to result thirty exactly as to result one.
It is still wrong, because the gates cannot rank. Of the 14 pictures depth uniquely reached in
that same run, four were wrong: two OpenStreetMap route screenshots, a static trail map and a
restaurant. By result fifteen the search has run out of *this* place and is answering with
other things that share its words. Depth does not loosen the rule, it changes the population
the rule is applied to, and on a card that is the same thing. Worth revisiting only after the
gate can refuse a rendered map and tell Münsingen in Baden-Württemberg from Münsingen in Bern.

### `photos:web`'s second channel — a page's own `og:image`

The rule above judges a picture by the words the SEARCH ENGINE put beside it, so it only ever
reaches files Bing indexed as images. The photograph a page chose to represent itself with —
its `og:image` — is usually the better one and is invisible to that rule. Opening the same
twelve result pages and taking it was measured over **260 outings and 201 hand-labelled
candidates**: ungated it is **46% wrong per pick and 35% wrong per outing**, which is why it
was killed once and why it is not shipped ungated now.

It ships with two gates that are not interchangeable, in this order:

1. **Tier 0, and not optional.** A page that publishes its own coordinate — JSON-LD `geo`,
   `geo.position`, `ICBM` — more than **5 km** from ours is refused before a model is asked
   anything. Five is the knee, swept over 1/2/3/5/8/10/25 km: the first threshold that removes
   both wrong picks and the last that costs no correct picture. A page publishing NO coordinate
   is not refused by this — only 55 of 201 publish one, and demanding one throws away 87 of the
   109 correct photographs.
2. **Then the judge, `gemma4:31b` on `ollama.com`, and nowhere else.** It reads the fetched
   page text and answers whether this is that place; anything but "gleich" is a refusal. The
   call is `cloudOnly` (see `lib/ollama.ts`): **no cloud judge, no `og:image` pictures.** With
   no key, a refused key or an unavailable model the channel writes nothing at all — it does
   not run ungated, and it does not fall back to the local server, which is right just as often
   and would turn a 42-minute run into a three-hour one. `ogNoJudge` in the stage's stats counts
   the outings it declined, because "the gate did not run" and "the gate found nothing" look
   identical in a photograph count.

Together: **0 wrong of 102 picks across 65 outings, keeping 102 of the 109 correct
photographs** — a 95% upper bound near 3% against this stage's roughly 1-in-10 bar. Neither
half reaches it alone; the best pure-code combination measured (page names the municipality, or
publishes a coordinate within 5 km) is 9% per pick and 4% per outing and loses 24 correct
pictures. Every other gate the search channel applies still applies here: blocked hosts, site
furniture, the 640x360 floor, the variety ledger — and both channels share one ledger per
outing, so the second cannot put back what the first just took.

**The page BODY is deliberately not cached, and that is the one place this stage departs from
"every remote read goes through `cachedFetch`".** These pages average 354 KB and a full run
opens about nine per outing across roughly a thousand of them: some 3 GB of HTML onto a 680 MB
database. Truncating them was measured as the way out and is not available — at a 256 KB cap,
32 of 203 pages change the gate's answer, because sites put their JSON-LD at the bottom. So
the body is read and dropped and the evidence found in it is kept — measured at 2.1 KB a page
— under an `og-extract:<url>` key in `fetch_cache`. That is about 20 MB rather than three
gigabytes, and it keeps the re-run promise: over 20 outings, 115 seconds cold came back as 17
warm with identical decisions. A page that will not load is remembered as nothing, so a re-run
does not ask again.

The twelve pages of one outing are read **concurrently**, which is the difference between a
stage that takes about an hour and a half and one that takes overnight: they sit on twelve
different websites, and `politeHost` still holds a 1.5 s gap per host for the case where two
of them do not. Measured cold over 20 outings: 115 s, so roughly 100 minutes for a full run
against the 42 the stage takes today.

`robots.txt` is checked per host before any page is opened — the search channel never opened
one, so this is new here — and the four hosts settled as off-limits sit in `BLOCKED_HOSTS`,
because `leo-bw.de` names our agent rather than `*` and a wildcard reader cannot see that.

### Two ways an article reaches us, and they are not the same way

`summarise` starts from an identifier somebody wrote down — a `wikipedia` tag on an OSM object
or a Wikidata sitelink. `wikipedia:geo` starts from the coordinate and searches. The second one
exists because the first reaches none of the places this project is actually for: outing 1939
"Wackersteinhöhle" had a full article eleven metres away and no tag pointing at it.

Because it searches by position, most of what it finds is about somewhere else — the village,
the valley, the river — so it refuses far more than it accepts and the rejection counts in its
report are the evidence it is working. A high rejection rate there is correct work, not a
shortfall.

`facts` deserves singling out: it costs nothing, touches no network, and derives real answers
from tags already sitting in the database. When something looks missing, run it before
reaching for a harvest. It is routinely the largest single improvement available.

---

## Running several stages at once

This document used to say "run them one at a time". That instruction was ignored twice, both
times by somebody who had read it, and both times the symptom was two runs going quietly slow
rather than an error — nothing enforced it and a collision does not look like a collision. It
is now a rule the code applies, and the rule is **narrower** than the sentence it replaces, so
read it as a permission rather than a prohibition.

**One at a time per UPSTREAM.** What a stage competes for is not "the pipeline", it is the one
shared service it spends its requests on. Two stages on Wikimedia are one client being impolite
in two windows. A stage on Wikimedia and a stage on Nominatim have entirely separate budgets and
nothing whatsoever to do with each other.

| upstream | stages |
|---|---|
| `wikimedia` | `summarise`, `wikipedia:geo`, `photos`, `photos:tags`, `photos:licences`, `harvest:wikidata` |
| `overpass` | `harvest:osm`, `nearby`, `approach` |
| `nominatim` | `geocode` |
| `bing` | `photos:web` |
| `google` | `photos:maps` |
| `wikimedia` + `municipal` + `venue` + `destination_one` | `photos:store` — it fetches from every host at once, so it runs alone |
| `osrm` | `drive-times` |
| `elevation` | `approach` |
| `ollama` | `summarise`, `wikipedia:geo`, `index` |
| `destination_one` | `harvest:destination-one` |
| none | `cluster`, `facts`, `endorse`, `publish`, `destination-one`, `summaries:junk`, `summaries:article`, every `*:repair` |

`ollama` is on that list because "local" is not "private": it is one server holding one model at
a time, and a second client running a different model makes it unload and reload between
requests — the same quiet slowness as a 429, with no status code to notice. `index` is the awkward
one: it opens no `pipeline_run` row, so its declaration lives in the lane planner and stops
`run summarise index` but cannot stop a second terminal.

The optional cloud half of tier 2 (`OLLAMA_CLOUD_KEY`, see `lib/ollama.ts`) does not get its
own upstream and does not change this table. `ollama.com` has no one-model-at-a-time
constraint to contend over, but a cloud call falls back to the local server whenever the
cloud one fails, so a stage that uses cloud can still end up on the local server and must go
on declaring `ollama`. The existing declaration is the conservative one and stays correct.

The one exception is a `cloudOnly` call, which returns null rather than move to the local
server and therefore never touches it. `photos-web`'s relevance judge is the only such
caller, which is why `photos-web` declares `bing` and not `ollama` and may still run beside
`summarise`. If a second cloud-only caller is ever added to a stage that ALSO makes an
ordinary local call, that stage declares `ollama` again — the exception is about the call,
not about the stage.

`harvest:wikidata` talks to query.wikidata.org rather than to the MediaWiki API, and is counted
as `wikimedia` anyway: same operator, same edge, and the only thing separating them would buy is
permission to run one stage of the sequential harvest chain beside a photo stage.

Measured on the live corpus of ~1 100 published outings, run one after another:

```
188m wikipedia-geo   170m photos   42m photos-web   31m geocode     = 431 min
```

Those four hold `wikimedia`, `wikimedia`, `bing` and `nominatim`. The two Wikimedia stages have
to queue behind each other; the other two do not have to queue behind anything.

### The command

```bash
node --experimental-strip-types src/pipeline/cli.ts \
  run photos:tags,photos,wikipedia:geo  geocode  photos:web
```

A **lane** is a comma-separated list of stages that run one after another. Lanes run at the same
time as each other. Lanes come first on the command line and flags come after, and the flags
(`--limit`, `--max-drive`, `--force`) apply to every stage in the run. Each stage's output is
prefixed with its name, because four stages' progress lines interleaved are otherwise
unreadable.

A stage that fails stops **its own lane** and nothing else. It stops the rest of its own lane on
purpose: a lane is also how you write a dependency chain, and continuing past a failed harvest
is exactly what strands anchors.

**One exception to "the longest lane, not the sum", and it is a real one.** Every stage that
touches no network — `cluster`, `facts`, `endorse`, `publish`, all the repairs — is synchronous.
Node has one thread, so while one of those runs, every other lane's fetch loop is stopped dead,
and a long `facts` pass looks exactly like a hung Wikimedia lane. Nothing is corrupted by it (it
is in fact why offline stages cannot interleave with anything), but a lane holding one of them
adds its full duration to every other lane. Run the offline stages first, or on their own.

One command is also better than four terminals for a reason that has nothing to do with typing:
all the lanes share one database connection, so their writes cannot contend for the file. The
journal is `DELETE` rather than WAL (see `src/db/index.ts` for why), which makes concurrent
writers from separate processes the slow case; inside one process every write is serialised by
the event loop instead, and no transaction here spans an `await`.

### Why you type the grouping instead of the tool deriving it

Grouping by upstream automatically is the obvious design and it is wrong here, because the photo
stages carried an ordering rule that **crosses** upstreams. Every free photo stage ran before
`photos:maps` — a preference for freely licensed pictures written as a run order — but `photos` is Wikimedia, `photos:web` is Bing and `photos:maps` is Google. An automatic
grouper would see three independent services and start all three together, and Google Maps would
take cards the free tiers would have filled. Nothing in the upstreams expresses that constraint,
so the human expresses it: stages that must not overtake each other go in one lane, and
`photos:maps` stays out of the command until the free ones have finished.

What the planner does enforce is the part a human cannot be relied on to check: no two lanes may
touch one upstream. That is checked before anything starts, so the mistake costs a message rather
than a lane that dies three seconds in while the others run for three hours.

### The lock, and the one time you should override it

`startRun` refuses to open a run while another `running` row holds one of the same upstreams, and
it says which row, how old it is, and the single `UPDATE` that releases it:

```
photos needs wikimedia, and pipeline_run 97 (photos-tags) has held it for 25 min, since ...
```

That last part matters because there is one legitimate way to meet this error: a run killed by
hand. Ctrl-C, a closed terminal, a machine that slept — the process is gone and its row still
says `running`, so it holds an upstream nothing will ever release. Six hours later the reaper
takes it; the message exists so you do not have to wait, and so that "override the lock" is a
deliberate act with a visible reason rather than a habit.

The reaper never closes a run **this** process is still running. That was cosmetic before —
`finishRun` writes the true status over a wrongly reaped row at the end — and it is not cosmetic
now, because a reaped row releases its upstream and a second client could start beside the first.
Runs started in another terminal are still governed by the six-hour rule alone; six hours is
comfortable headroom against a 188-minute worst case, and running stages side by side does not
make any individual one longer.

### The adding-places chain is not a candidate for this

`harvest → cluster → drive-times → geocode → endorse → publish` is sequential because each step
needs the one before it, not because of any rate limit. Lanes do not help there and would only
strand anchors.

---

## Termine that vanish from a calendar

A cancelled Termin is often simply taken off the page, and a moved one comes back under a new id
while the old date stays here. So the nightly event harvests compare what a calendar listed with the
rows we hold from it (`src/pipeline/stages/events-withdraw.ts`). A Termin missing from **two complete
reads at least 20 hours apart**, in practice two nights, is marked as withdrawn (`missing_since` at
the first, `withdrawn_at` at the second).

One missing entry is weak evidence, so a read counts only when:

- the whole calendar was read from its server: no failed page, none withheld by robots.txt, no cached
  copy;
- it delivered at least half of what is usual for that calendar. Without a history nothing follows;
- the Termin starts after today and before the last day the read reached.

Nothing is deleted. The mark comes off when the calendar lists the Termin again, and a Termin
somebody has a bell on stays visible to them, with the reminder saying that it is no longer listed.

---

## Checking what happened

```bash
node --experimental-strip-types src/pipeline/cli.ts coverage   # per-field: have / total
node --experimental-strip-types src/pipeline/cli.ts stats      # what is in the database
```

`coverage` counts **published outings only**. That is deliberate — it measures what the family
can actually be shown — but it means a harvest that adds candidates moves nothing until
`publish` has run. A flat coverage report after a big harvest usually means the chain is
unfinished, not that the harvest failed.

Every stage that writes also logs to `pipeline_run` (`stage`, `status`, `finished_at`, `stats`).
That table is where `/api/meta`'s `dataDate` comes from, and where to look when a stage seems to
have done nothing. A run still marked `running` after six hours is reaped as `failed` — a
process that died, not a run that is still going.

---

## Things that have actually gone wrong

Kept because each cost real time, and each looks like something else.

**A mirror that answers 200 with nothing.** `overpass.osm.ch` is a Switzerland-only extract. It
does not fail on a German query — it returns `HTTP 200` and an empty element list in a tenth of
a second. `runQuery` returns on the first 200, and `cachedFetch` would then hold that emptiness
for thirty days. A mirror is only worth adding if you have watched it answer a query about
*this* region and counted the rows against a known-good instance. There is a test pinning the
rejected ones out; add to it rather than rediscovering this.

**Rate limits we caused ourselves.** Running several Overpass harvests at once got us blocked
for hours, and later two Wikimedia stages at once earned an HTTP 429 that neither run reported —
`cachedFetch` backed off, both went quietly slow, and one of them stored four pictures in ten
minutes while looking like it was working. Each stage is polite on its own and none of them could
see the others. The rule now lives in `startRun` rather than in this paragraph, and it is per
UPSTREAM rather than per pipeline: see [Running several stages at once](#running-several-stages-at-once).
When a public instance is genuinely down, all mirrors fail within seconds and the answer is to
wait, not to retry harder.

**A radius that was almost right.** The Wanderheim at Eninger Weide sits 463 m from the outing
and `nearby` attached companions within 350 m. It had fetched the hut and thrown it away, and
`food_onsite` stayed NULL on a place with a restaurant. The fix was a longer radius for that one
kind, measured region-wide first (11 extra links, not a floodgate). Distance thresholds are
worth checking against a place you know rather than reasoning about.

**Deriving from a name.** A rule setting `shade` from names beginning "Wald" also matched
`Waldsee`, `Waldenburg` and `Waldshut` — towns and lakes, not forests. Anchoring the pattern
does not help: those are prefixes. It was replaced with a closed whitelist of descriptive
compounds that fails closed, so an unfamiliar word yields NULL rather than a guess.

**One tag read while the object carried its contradiction — twice more.** `facts` retired an
outing whenever `access` was `private|no|residents|permit`. But on a `highway=path`,
`access=no` with `foot=yes` in the SAME dictionary means "closed to vehicles", and
`access=permit` means "ring the Gemeinde first". Ten real places went out silently, including
a barefoot park with a Kletterwald and three municipal Grillplätze, and because
`no_public_access` is a HARD reason none of them could ever come back on its own. Exactly the
`/^wald/` failure above in a different tag: the fix is to read the qualifying tag, not to
loosen the rule — an access value with no `foot` tag is still refused, and 105 sealed caves
and private Burgen stayed out.

**A namespace that made every answer look like a refusal.** The Wikipedia stage reads the files
on an article page and looks each one up on Commons for its licence. German Wikipedia answers in
its OWN file namespace — `Datei:Nebelhoehle 2006.jpg` — and commonswiki does not recognise that
prefix: it reports the title *missing*, which is exactly what a locally hosted file we may not
license looks like. So all thirty-nine article images in the first live run were discarded, and
the run summary reported it in a column ("image not on Commons: 39") that nobody would have
questioned. What exposed it was not the summary but reading one article by hand and finding four
perfectly good Commons photographs on it.

**A name that belonged to a street.** The name sweep promotes anything whose NAME matches, with
no tag vouching for it, and every word in it has a namesake: "Kneipp" names 14 streets and a
cosmetics outlet before it names a Kneippanlage, "Zwerg" names 30 kindergartens, "Höhle" names
the road to the cave. 45 published cards were one of those. They were invisible in a coverage
report — they have names, coordinates, drive times and payoff tags, and they look exactly like
outings — and they were maximally visible on the phone, because a Kita can never earn an
endorsement and "Entdecken" shows least-endorsed first.

The fix (`notADestination`) is the mirror of the "Wald-" one above and was nearly the same
mistake in reverse: a first pass at the suspect list flagged `highway=path`, `footway`, `track`
and `steps` too, which would have thrown away the Barfußpfade, the Märchenpfad and the steps up
to the Nebelhöhle — the actual product. The discrimination is a way you WALK against a road that
merely has a name, and it was settled by reading all 81 flagged rows rather than by reasoning
about the tag values. Three of the classes on that first list turned out to be legitimate.

**A backslash a shell ate.** `wikipedia-geo` refuses article files whose NAME says they are not
photographs — coats of arms, locator maps, footer icons — with one regular expression, and three
of its alternatives were written `\bmap\b`, `\blogo\b` and `\bflag\b`. The script that wrote
that line passed it through a shell which swallowed the backslashes, so what reached the file was
a literal backspace character on each side of the three words. The expression still compiled, it
still read correctly in an editor and in `git show`, and it still rejected `Wappen`, `Karte` and
`.svg` — it simply could no longer reject anything called a map. Run 85 put
`Baden-Wuerttemberg relief location map.jpg` on thirty-four cards as their photograph, credited,
licensed and 0 m away, and every count in the run summary looked healthy. The tell was a card
whose picture was a relief map of the state; the diagnosis was `od -c`, not reading the line
again. Repaired, tested by the three words rather than by eye, and worth a repository-wide scan
for control characters — those three were the only ones.

The pattern in all eight: the failure was silent and the output looked plausible. Under
[ADR 0002](adr/0002-evidence-only-enrichment.md) a NULL is a correct answer and a confident
wrong value is not, so when a rule cannot tell two cases apart, it must decline both.
