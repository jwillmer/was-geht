# Ideas not built

Things worth doing that nobody has decided to do. Nothing here is committed, and a good
outcome for an entry is being deleted because it turned out to be a bad idea.

Each says what it is, why it is worth it, and what makes it hard — the last part matters most,
because the reason an idea is still sitting here is usually the interesting bit.

Defects we HAVE decided to fix live in [open-issues.md](open-issues.md) instead. The line
between the two files is a decision, not a severity.

---

## Give something back to OpenStreetMap

Most of what this app learns, it learns from OSM. Some of what the family learns could go back.

**The ratings cannot.** OSM and Wikidata are factual databases with no rating field, by design
and by community norm. "Die Kinder fanden es toll" has nowhere to live, and that is correct —
it is also why our ratings are the one signal in the system nobody else has.

**But most of what the family generates is not a rating.** Two of the three permanent discard
reasons are plain facts about the world:

| we record | OSM would want |
|---|---|
| `no_public_access` | `access=private` — a correction |
| `gone` | the object no longer exists |
| `stroller_ok` (human-answered) | `wheelchair=yes/no` |
| `toilets`, `picnic_ok`, `bbq_ok` | `amenity=toilets`, `tourism=picnic_site`, `leisure=firepit` |
| `opening_hours`, cost | `opening_hours`, `fee`, `charge` |

Only `dull_for_kids` is a judgement. Everything else is an observation made by someone standing
in the place, which is exactly the evidence OSM is short of.

The right channel is **OSM Notes** — a free-text pin saying "something is wrong here", which a
local mapper picks up and acts on. No schema argument, no risk of mangling somebody's tags, and
it is the socially correct way to report what you saw rather than reaching into the database
yourself. The natural shape in the app is a "melden" action on the detail sheet that drafts a
note from a hard discard, shows it to the family, and sends only when they say so.

**What makes it hard, and what would make it wrong:**

- **Do not automate it.** OSM has an Automated Edits code of conduct. Bulk or derived edits
  pushed without community consultation get reverted and accounts blocked, deservedly. One item
  at a time, from a real account, with a human reading it first. A note is fine; a bot writing
  tags is not.
- **The visit log must never go.** Ratings, dates and `kids_ages` together describe where a
  specific family with small children goes and when. The facts about a place carry no such
  trace; "we were here on Saturday with a toddler" does. Contribute place-facts, never
  visits.
- Our corpus is derived from OSM under ODbL. Contributing back is welcome and in the spirit of
  it, but nothing obliges us to hand over observations we made ourselves.

## Photographs the family took

The strongest version of the idea above, and the answer to the app's largest visible gap.

576 published outings have no picture, and that is not our gap — it is everyone's. Commons
geosearch came up empty for those places because nobody has ever photographed them under a free
licence. A forest playground on the Alb is not in anyone's archive.

The family goes to these places. A photo taken on a Saturday, attached when the visit is logged,
would be the best picture in the system: correct by construction, current, and of the actual
place rather than something 400 m away that a matcher had to be talked out of accepting.

Uploaded to Wikimedia Commons under a free licence it also fixes the hole for every other app
that ever looks — the one contribution where we would be the original source rather than a
downstream consumer of other people's work.

**What makes it hard:** storing and serving user photos is the first thing in this project that
needs real file handling (the `image` table currently holds URLs, and `local_path` is unused).
Orientation, size, and where the files live under a bind mount all need answering. The Commons
upload half is optional and can come later — the in-app half is worth it on its own.

## The gem pass

Designed in [ADR 0001](adr/0001-two-layer-poi-outing-model.md) and never built: `gem_candidate`
is 0 rows. The idea is to find places that are *unusually good for how unknown they are* — high
payoff, low endorsement, and isolated from the tourist infrastructure — rather than ranking on
endorsement alone, which by construction surfaces what is already famous.

This is the closest thing the app has to an original insight and it is the least built. It is
also the one that would most improve the deck, since "Entdecken" currently just inverts the
endorsement sort.

**What makes it hard:** deciding what "unusually good" means without a training set. Also worth
knowing that the same correlation that makes it interesting makes it awkward — low endorsement
means no Wikipedia article, which means no summary and no photograph, so a successful gem pass
would surface places the app can say the least about.

## Attach the photographs to the visit, not just the place

Once the family is taking photographs, the interesting ones are dated. "The stream in August
when it was dry" and "the same stream in March" are different answers to whether to go this
weekend, and the app currently has one picture per place forever.

## Settings that were promised and never built

The settings sheet showed four dashed rows under "Später hier" until 2026-12-26. A row that does
nothing is a promise, so they are gone from the app; the ideas stay here:

- **Zuhause & Fahrzeiten** — change the start address and the ring boundaries (10/20/40/60 min).
  Currently `HOME` is a constant in `app.js` and the rings are fixed.
- **Wetterquelle** — which forecast feeds the weather line in the header. The source is now
  settled (Bright Sky over DWD open data, `src/core/weather.ts`); what the settings row would
  still offer is a choice of station, or turning the line off.
- **Offline-Vorrat** — preload map tiles and images for the Alb, so a valley with no signal
  still shows the deck. The corpus already mirrors to localStorage; tiles and photos do not.
- **Daten & Abgleich** — when the two phones last agreed, and how old the database is. Half
  exists: `/api/meta` now reports `dataDate`.

## Stop the pipeline rate-limiting itself

`docs/pipeline.md` says "run them one at a time" and that instruction has now been ignored
twice, both times by someone who had read it — because nothing enforces it and the failure
does not look like a collision. Two stages hitting Wikimedia at once trip the per-IP limit,
`cachedFetch` backs off exponentially, and both runs simply become slow. Neither reports an
error. On the second occasion a photo stage stored four pictures in ten minutes and looked
like it was working.

**Done.** `UPSTREAMS_OF` in `src/pipeline/run.ts` declares what each stage talks to, `startRun`
refuses while another `running` row holds the same upstream, and `cli.ts run` puts several
stages in flight from one command. Read it as the inverse of how the paragraph above reads: the
enforcement matters far less than the permission it grants, which is that `wikipedia:geo`,
`geocode` and `photos:web` may all run at once. See
[Running several stages at once](pipeline.md#running-several-stages-at-once).

What is still open is the escape hatch this section asked for: a legitimate parallel run — two
Overpass harvests against different mirrors, say — has no way to say so, and would have to clear
the other run's row by hand.

## Smaller things, noted so they are not rediscovered

- **Vanished places are only detected by name.** "Burg Wildenau" is published with a summary
  that says it is *abgegangen* — demolished. The summary text is evidence we already hold and
  do not read.
- **Dark mode does not reach the map pins.** Leaflet paints markers into a canvas, so they
  cannot read the CSS custom properties the rest of the app themes with; every pin colour is a
  light-theme literal. The tiles are dimmed for dark mode, the pins are not.
- **`walk_km` is NULL for all but 27 outings, 6 of them published.** The public OSRM server
  answers `/route/v1/foot/` with the driving profile — verified, all three profiles return
  byte-identical routes — so there is no pedestrian router and `parking_distance_m` is
  straight-line and named as such. The 27 do not come from a router at all: `route-link`
  reads the `distance` tag off the outing's own OSM route relation and checks it against the
  relation's traced geometry, which is why it can only ever answer for a waymarked trail.
  A real foot-profile router would turn the other 5 202 into honest walking distances.
- **`shade` is thin on purpose.** It comes from OSM tags and a closed whitelist of descriptive
  names. Forest polygons would settle it properly for every outing at once, and are not
  harvested.
