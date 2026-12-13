# Plan: from one hour around Eningen to Baden-Württemberg

**Status: planned, not started (2026-12-11).** The owner agreed to the distance approach and to a
routing service running permanently beside the app. Nothing here is built. The content
part (places, calendars) has not had its planning round yet; see "Still to plan".

**Goal:** families anywhere in Baden-Württemberg use the app, and each sees only what is near
their own town. A bigger corpus must not make a phone load more or show Termine too far away.

## Where we stand

| | Today | All of BW (estimate) |
|---|---|---|
| Municipalities | 218 within the hour | 1,101 |
| Published places | 645 | about 3,300 |
| Upcoming Termine | 3,665 | about 18,000 |
| Towns with a readable calendar | 71 of 218 | about 350 |

Today's column was measured on the live database on 2026-12-11. The estimates scale it by the
number of municipalities and assume other regions are like ours; the pilot has to confirm that.
About 3,500 unpublished places beyond the hour are already in the database (harvest radius
75 km), and only 142 of them (4%) have a description.

**The obstacle:** every drive time is measured from Eningen (`ENINGEN` in `src/lib/geo.ts`, `HOME`
in `public/js/format.js`) and stored on the place or Termin as one number. About two dozen files
read it: to publish, filter, rank, and choose what the pipeline enriches.

## What a family sees

- **A home town.** Each household picks one; a guest's stays in the browser. "Standort verwenden"
  finds the nearest town on the phone from a list of town centres, so no coordinates are sent.
  We store a town, never an address.
- **Only what is in range.** The server filters by the household's drive times before it answers,
  so a phone loads about as much as now. Suggested defaults: places 60 minutes, Termine 40, both
  adjustable.
- **The rest follows the home town too:** weather, daylight, the map's centre, "x von y Orten".
- **Eningen stays the default** for the owner's household, paired devices and the read and
  assist tokens, so the contract with voice assistants does not change. The public API and MCP
  keep times from Eningen unless the caller names a town.

## Drive times: per town, on demand

Three ideas were compared on 2026-12-11 against OSRM road times from Ulm, Stuttgart, Reutlingen
and Albstadt, 90 places within 75 km of each:

| Idea | Median error | 90% within | Wrong side of the hour | Verdict |
|---|---|---|---|---|
| Straight-line distance, formula fitted on Eningen | 3.4–6.7 min | 12–22 min | 7–21 of 90 | Rejected |
| Town to town, a place counts as its town | 2.6–3.6 min | 11–15 min | 4–11 of 90 | Only for Termine without a venue coordinate |
| Road time per place, only for towns in use | – | – | – | **Chosen** |

Calculating every town in advance was dropped as well: about 1 million rows, nearly all for towns
nobody has picked.

How it works:

1. A household picks a town. If the town is already calculated, its times are used at once.
2. Otherwise a straight-line limit of 100 km drops what is certainly too far. From Eningen,
   nothing within 60 minutes was more than 62 km away; towns on a motorway reach further. This
   distance is a filter only and is never shown as a drive time.
3. One-to-many routing requests give the rest. The public demo answered 90 destinations in
   0.07–0.22 s.
4. The result is stored per town and shared by every household there: one row per town and place
   within the hour, and one per town and municipality for Termine that only state a town. Fifty
   active towns come to roughly 45,000 rows.
5. Each night new or moved places are calculated for the towns in use. A town unused for 90 days
   is dropped.

**If routing is down,** calculated towns keep working. A new town shows "Fahrzeiten werden
berechnet" instead of an estimate: a confidently wrong drive time is worse than none.

### The routing service

- OSRM in its own container beside the app, reachable only by the app, always on. The public
  server (`router.project-osrm.org`) is a shared demo: 100 coordinates a request, not meant for
  this volume.
- Road data from Geofabrik: 656 MB for Baden-Württemberg, plus a strip of the neighbouring states
  and countries. The quickest way from Ulm often runs through Bavaria.
- Expected memory 1–3 GB, unmeasured. Preparing the road data needs more than running it, so
  prepare it on a workstation and copy the result.
- Refresh the road data about twice a year, then recalculate the towns in use.

## Order of work

Each step ends with something to look at, and the next one starts only after that.

1. **Routing test.** Measure memory, speed and preparation time, and compare with the stored
   Eningen times. *Done when* a new town takes a few seconds and the Eningen times agree, or the
   differences are explained.
2. **Home town per household,** on today's data. "Within an hour of Eningen" becomes "inside the
   covered area" for the pipeline, and drive time becomes a per-household question. The existing
   `too_far` exclusions (3,373) are lifted only inside an opened region. *Done when* Eningen sees
   exactly what it sees today and a family in Tübingen sees its own times.
3. **Pilot: Ulm and the eastern Alb.** About 800 places east of the hour are already harvested.
   Enrich them, survey the town calendars, hand-check 50 cards. *Done when* the cards are as
   reliable as around Eningen and enough calendars are readable; the thresholds are set before the
   check. Otherwise stop.
4. **Further regions, one by one,** each opened only after the same check. Until then the app says
   "Hier sammeln wir noch".

## Risks

- **Quality.** The owner knows this area and removed bad places by hand. Elsewhere the checks must
  be stricter, and local families need a way to report a bad card.
- **Termine.** Other regions may use calendar systems we cannot read yet. Of the next 28 days'
  Termine about 85 are marked family-friendly, so reading more calendars matters more than
  filtering.
- **Collection time.** The slowest stages took 10–15 hours each for today's area. Public Overpass
  and Nominatim are not meant for five times that; use the downloaded OpenStreetMap data.

## Still to plan

- Where places and descriptions come from outside the Schwäbische Alb.
- The calendar survey for the remaining towns: which systems, how many we can already read.
- What happens to the owner's "discard for everybody" when the owner does not know the region.
