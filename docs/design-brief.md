# was-geht — design brief

> **Historical.** This is the brief the first design was made from (August 2026), when the app was
> one family's private tool. Since then it has gained accounts, households and a public guest mode
> ([ADR 0006](adr/0006-public-guest-mode-and-open-data.md)), so "no accounts, no login" and "one
> household" below describe that starting point, not today's app. What the product is for, and the
> three hard problems, still hold.

**You are designing the product. We are building the data and the backend.**

This document gives you context, constraints, and the capabilities we can provide. It deliberately
does **not** tell you what the screens are, how it should look, or how information should be
organised. Those are yours to decide, and we would rather be surprised than obeyed.

It is written to be self-contained — you should not need to ask us anything to start.

---

## 1. Context

A private family tool for finding outdoor things to do with children aged 3–10, within one hour's
drive of Eningen unter Achalm in Baden-Württemberg, at the foot of the Schwäbische Alb.

The family already knows the four places everyone goes. There are roughly six hundred others within
range — forest playgrounds, unmarked castle ruins, caves, gorges, old quarries, themed trails,
streams — that they have never heard of, because nothing promotes them and no tourism site lists
them. We are harvesting those from open geodata registers, state geological catalogues, and the
regional web.

**The point of the product is discovery, and learning your own surroundings over years.** It is not
trip planning, and it is not a tourism guide.

## 2. Who uses it, and when

Two parents, one household, one unlisted URL.

The decisive moment is **Saturday morning, around 08:40, on a phone, kids already restless.** The
weather is known, the day is four to six hours long, and a decision is needed quickly.

There is a second, slower moment: **an evening on the sofa**, browsing with no particular goal, and
discovering that there is a Roman ruin fifteen minutes away that nobody in the family knew existed.
We think that second moment is what would make this thing loved, but we may be wrong about its
relative weight — that is a judgement we would like you to make.

**Design for the phone. Not phone-first with a desktop version — phone, essentially only.** The
family is rarely at a computer, and both moments above happen on a handset. A desktop layout is
welcome only where the larger surface genuinely unlocks something (a map worth spreading out, or the
long-arc exploration record), and it is a bonus, never a target.

Practical realities of use: often one-handed, often outdoors in bright sunlight, sometimes in a car
park with poor mobile coverage. All content is German, and German place names are long and compound
("Kalktuff-Lehrpfad Wiesaztal", "Burgruine Hohenwittlingen").

### 2.1 The decision is collaborative

This is not one person choosing. It is a phone held between two adults with children leaning in,
forming an opinion together, out loud, in a couple of minutes. Whatever the product turns out to be,
it has to be **discussable** — several people considering the same option at the same moment, saying
no to it, and moving on. Rejecting quickly matters as much as choosing.

### 2.2 Our stated goals, and some instincts

The goals, in order: **ease of use**, and **supporting a fast decision**.

Some instincts we have had, offered as input rather than instruction:

- The family looks at the same set of places quite differently at different moments, so several
  distinct views of one dataset may serve better than a single compromise view.
- A map view, a search-and-filter view, and a one-at-a-time browsing view were the three we
  imagined.
- Swipeable cards appealed to us specifically because they surface exactly one option at a time,
  which is what makes a group discussion possible — everyone is looking at the same thing, decides,
  and moves on.

Treat all of that as our hunches. If one well-designed view beats three, build one. If swiping is the
wrong mechanic for a group decision, tell us so.

## 3. The three hard problems

We think these are what make this different from a generic "places near me" app. Solving them is the
brief. How you solve them is entirely open.

### 3.1 Most facts are unknown, on purpose

Our pipeline refuses to guess. If no source states whether a trail takes a pushchair, the field stays
empty until the family goes there and finds out. **A typical outing has around four known facts and
eight unknown ones**, and that ratio improves only slowly, one visit at a time.

So the product has to be genuinely comfortable with not knowing things. "Nobody has checked this
yet" is a true and arguably interesting statement about a place, not a defect to be hidden or
apologised for. We have no idea what the right treatment is; we know that making it look like
missing or still-loading data would be wrong.

### 3.2 Novelty is the goal, not relevance

Almost every recommendation system promotes what is popular and what you engaged with before. This
one needs to invert that: **what the family has already seen is close to worthless to show them, and
the unknown is the product.**

There is also a longer arc than a single Saturday. Over several years this becomes a record of how
much of their own region a family has actually explored, and how much is still blank. We suspect
there is something good to design there. We have not thought it through.

### 3.3 A dull outing is expensive

Children aged 3–10 stop agreeing to go out if outings keep disappointing them. One boring afternoon
costs far more than ten spots never discovered. This is the binding constraint on the whole product:
we want breadth in the database but a high hit rate in what actually gets driven to.

We can give you three signals bearing on this, described in the next section — payoff, endorsement,
and a fallback. What to do with them, whether to expose them directly or fold them into something
else, and how much of this risk a person should have to think about at all, is your call.

### 3.4 The family has to agree, fast

The decision is made out loud by several people in about two minutes, so an option has to become
*graspable* almost instantly. Our strong intuition is that this means **a picture and a very short
summary, immediately** — enough for everyone looking at the phone to form an opinion without reading
or tapping further. Detail should be available, but never required to reach a decision.

We would rather you treated "can four people agree on this in fifteen seconds" as the actual test of
the design than any conventional information-architecture goal.

A note on the pictures. Every outing will have *a* visual, but of markedly different kinds, and the
difference is worth designing around rather than hiding:

- a real licensed photograph, for maybe a quarter of entries — skewed hard toward the well-known
  places, i.e. the ones the family least needs help with
- open street-level or geotagged imagery near the spot, which is often oblique, unflattering and
  taken from a road, but real
- a **generated card** for everything else — rendered from terrain, hillshade, the shape of the walk
  and the payoff icons. Not a placeholder and not an apology: for a place nobody has ever
  photographed it is arguably a more honest depiction than a stock image would be.
- a **family photograph** from a past visit, which overrides all of the above and is the only image
  the family took themselves

The undiscovered spots that justify this whole product are precisely the ones with no photograph. So
the generated case is the important one to get right, not the exception to tolerate.

## 4. What the backend provides

### 4.1 Per outing — always present

| Field | Example |
|---|---|
| `name` | Uracher Wasserfall |
| `summary` | one or two factual sentences, plain German |
| `lat`, `lon` | 48.4913, 9.4102 |
| `drive_minutes` | 34 — real driving time, precomputed |
| `proximity_ring` | which band it falls in: 10 / 20 / 40 / 60 minutes |
| `municipality` | Bad Urach |
| `payoff_tags` | zero to five of: klettern, wasser, tiere, höhle, aussicht, rutschen, feuer, buddeln, verstecken |
| `endorsement` | 0–10: how strongly independent sources, especially family-focused ones, vouch for it |
| `sources` | one to eight links, each with source name and licence |
| `visited` | whether the family has been, and how often |

### 4.2 Computed, usually present

`walk_km` (round trip from the car park), `ascent_m`, `parking_distance_m`, and separate
`parking_lat` / `parking_lon` — navigation should target the car park, not the spot itself, which is
often in a forest with no road to it.

### 4.3 Frequently empty — this is the norm, not the exception

`age_min`, `age_max`, `duration_minutes`, `stroller_ok`, `carrier_needed`, `toilets`,
`changing_table`, `food_onsite`, `picnic_ok`, `bbq_ok`, `shade`, `cost`, `opening_hours`, `season`

### 4.4 Flags

- `look_at_only` — nothing here for a child to *do*; it is a view or a monument, for adults
- `gem_candidate` — found by density analysis of raw geodata, with no web presence whatsoever;
  nobody has written about it, and we do not know what it is like
- `seasonal`, `weather_dependent`

### 4.5 Supporting features

Each outing carries nearby points with distances — toilets 80 m, Einkehr 300 m, playground at the car
park, fire pit 150 m. Individually trivial, collectively decisive for a family with a small child.

### 4.6 Fallback

Every outing knows the nearest kid-proven spot within about ten minutes' drive of it. This exists so
that gambling on an unknown place cannot ruin a whole afternoon.

### 4.7 Visits — the family's own record

Zero to many per outing: date, rating 1–5, ages of the children at the time, weather, and a free-text
note. This is the highest-trust data in the system and the only data the family authors themselves.
It accumulates for years.

### 4.8 Things we can add if you want them

These are cheap for us and not currently planned. Ask and you get them:

- today's and the coming week's weather, matched against `weather_dependent` and `season`
- sunset time, and daylight remaining
- distance and travel time *between* two outings, for combining them into one trip
- elevation profile of the walk
- photographs, where a source licence permits reuse
- "how long since we last went anywhere at all"
- arbitrary derived groupings — by valley, by theme, by terrain type
- any write action you decide the family needs: ratings, dismissals, snoozes, "we went here",
  shortlists, notes
- named collections and favourites, with whatever structure you think serves finding things again

If you need something not on this list, ask. Most read-only data is easy for us.

## 5. Technical constraints

- **Self-hosted.** The app runs as a Docker container on the family's own machine, with a real API
  over a SQLite database. There is a backend and it can be written to. No accounts, no login, no
  multi-tenancy — one household, and everyone who reaches the app is trusted.
- **The family can write**, and this is central rather than incidental: rating a place, dismissing
  one, and recording that they went. Design those as first-class interactions.
- **Two phones must agree.** Both parents use it; a place dismissed on one phone must be dismissed on
  the other. State is shared, not per-device.
- **Bulk content editing stays out.** Summaries, facts and corrections are still written by the
  parents talking to an AI assistant on a laptop, which updates the same database directly. Do not
  design admin, moderation or content-management surfaces — but expect data to change underneath the
  app between sessions.
- **Connectivity.** The main decision happens at home on wifi, so assume a connection for the primary
  flow. Out in the field, coverage on the Alb is patchy and the app is most wanted exactly where
  there is no signal — so degrading gracefully offline, and not losing a rating typed with no bars,
  is worth designing for.
- The map is a vector map (MapLibre with self-hosted tiles), so the base map style is fully under
  your control rather than a fixed third-party look.
- Light and dark are both needed.
- Offline tolerance is a bonus, not a requirement — coverage on the Alb is patchy, and the app is
  most needed precisely where there is no signal.

## 6. Explicitly out of scope

No booking, ticketing or live availability. No reviews or ratings from anyone outside the household.
No social features or sharing. No onboarding — the data is fully populated on day one and there is no
new-user state to design.

**No user accounts, but do design collections.** There is no login and no per-person identity; all
state is shared by the household. The family does however want to gather places into named lists and
mark favourites, so that things found once can be found again quickly — "für Regentage", "wenn Oma
dabei ist", "nächsten Sommer". Design those as shared, unowned lists. Per-person lists may arrive
much later; nothing you design now needs to anticipate them.

## 7. Real sample content

Please use these rather than placeholder text. All real, all within range, and chosen to include the
awkward cases.

- **Gönninger Seen** — 10 min. Three lakes in a former quarry. Payoff: wasser, buddeln. Strongly
  endorsed, visited three times, rated 5/5.
- **Uracher Wasserfall** — 34 min. Well known, steep, 3.5 km round trip, 120 m ascent. Payoff:
  wasser, klettern. Not pushchair-suitable. Strongly endorsed.
- **Nebelhöhle** — 22 min. Show cave, cool year-round, treasure hunts for children on some Fridays.
  Payoff: höhle. Has opening hours and an entry cost. Never visited.
- **Marienkäferweg, Sonnenbühl** — 20 min. A themed children's trail, known locally, barely online.
  Payoff: verstecken. Almost every field empty.
- **Wimsener Höhle** — 45 min. Germany's only navigable water cave. Payoff: höhle, wasser. Seasonal.
- **Bolberg** — 25 min. Highest point in the district at 880 m, wide view. `look_at_only`, no payoff
  tags — an example of something that should probably not be offered as a family outing at all.
- **Unnamed cluster near Ohnastetten** — 14 min. `gem_candidate`. Forest playground, fire pit and a
  stream, found by analysing geodata density. Zero web mentions, endorsement 0, every optional field
  empty. Nobody knows if it is any good.

The last four are where the design is really decided.

## 7a. Dismissing and rating — the one rule

How dismissal works is yours to design; swiping left and right is what we imagined, but the mechanic
is your call. There is a single constraint:

**A permanent discard must take more than one gesture.** A quick dismissal on a restless Saturday
morning almost always means *not today*, not *never again* — and if a flick of the thumb permanently
removed places, the family would quietly erase the six hundred spots we built the whole system to
find. Something can absolutely be killed for good, but that should be a deliberate act with a reason
attached, not the fast path. The fast path should be harmless and reversible.

Ratings work the other way: they should be as easy as possible. They are the most valuable data in
the system and the only thing that makes the app smarter over time.

## 8. What we would like back

1. **Your proposed structure**, and briefly why — what the product is made of, how someone moves
   through it, and what you chose to foreground. We have no fixed opinion on this.
2. **Mockups** covering that structure, at phone width. Desktop only if you believe a particular
   view is genuinely wasted on a handset — it is optional and low priority.
3. **The awkward states**, wherever they land in your structure: an outing where almost nothing is
   known, a `look_at_only` spot, a `gem_candidate` with zero endorsement, and an outing with three
   past visits recorded.
4. **Features you think we are missing.** You have full licence to invent here — if the requirements
   imply something we have not thought of, design it and label it as an addition. We may decline it,
   and no harm done; we would much rather see the idea and say no than never see it.
5. **Anything you think we got wrong.** Including in this brief.
