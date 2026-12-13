import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/index.ts";
import { laneUpstreams, planLanes } from "./lanes.ts";
import { reapStaleRuns, UpstreamBusyError, upstreamHolder } from "./run.ts";
import { harvestOsm } from "./stages/harvest-osm.ts";
import { harvestWikidata } from "./stages/harvest-wikidata.ts";
import { harvestDestinationOne } from "./stages/harvest-destination-one.ts";
import { fillDestinationOneCards } from "./stages/destination-one-cards.ts";
import { harvestEvents } from "./stages/harvest-events.ts";
import { harvestVenueEvents } from "./stages/harvest-venue-events.ts";
import { judgeEventFamily } from "./stages/events-family.ts";
import { clusterAnchors } from "./stages/cluster.ts";
import { computeDriveTimes } from "./stages/drive-times.ts";
import { computeEndorsement, publishCandidates } from "./stages/score.ts";
import { mergeDuplicateOutings } from "./stages/outings-dedupe.ts";
import { summariseOutings } from "./stages/summarise.ts";
import { qualifyOutingNames } from "./stages/names-qualify.ts";
import { linkRouteRelations } from "./stages/route-link.ts";
import { harvestHeritageText, rejectCompression, replaceVanishedStubs } from "./stages/denkmal.ts";
import { harvestTowerFacts } from "./stages/towers.ts";
import { geocodeOutings } from "./stages/geocode.ts";
import { geocodeEventVenues } from "./stages/events-geocode.ts";
import { fetchKommoneDetails } from "./stages/kommone-detail.ts";
import { assignEventHosts } from "./stages/events-hosts.ts";
import { applyKommoneCategories } from "./stages/kommone-categories.ts";
import { runPressPhotos } from "./stages/press-photos.ts";
import { fetchEventDetails } from "./stages/events-detail.ts";
import { refreshEvents } from "./events-refresh.ts";
import { backupSettingsFromEnv, describeBackup, runBackup } from "./backup.ts";
import { describeDumps, dumpSettingsFromEnv, runDumps } from "./dumps.ts";
import { coverage } from "./stages/coverage.ts";
import { deriveFacts } from "./stages/facts.ts";
import { restoreWronglyRefused } from "./stages/facts-repair.ts";
import { computeApproach } from "./stages/approach.ts";
import { harvestNearby } from "./stages/nearby.ts";
import { harvestPhotos, backfillPhotoLicences } from "./stages/photos.ts";
import { harvestWebPhotos } from "./stages/photos-web.ts";
import { harvestTagPhotos } from "./stages/photos-tags.ts";
import { harvestCommonsSearchPhotos } from "./stages/photos-commons-search.ts";
import { harvestMapsPhotos, RunStoppedError } from "./stages/photos-maps.ts";
import { harvestMapillaryPhotos } from "./stages/photos-mapillary.ts";
import { harvestPanoramaxPhotos } from "./stages/photos-panoramax.ts";
import { pruneOrphans, storePhotos } from "./stages/photos-store.ts";
import { harvestHostPhotos } from "./stages/photos-hosts.ts";
import { dedupeOutingPhotos, repairClusterPhotos } from "./stages/photos-repair.ts";
import {
  clearJunkSummaries,
  clearSettlementSummaries,
  clearWrongArticleSummaries,
  repairWikipediaRun,
} from "./stages/wikipedia-repair.ts";
import { retireNonDestinations } from "./stages/cluster-repair.ts";
import { retireVanishedEmpty } from "./stages/vanished-repair.ts";
import { repairTags } from "./stages/tags-repair.ts";
import { repairEnglishNames } from "./stages/names-english.ts";
import { NoBrowserError } from "./sources/chrome.ts";
import { harvestWikipediaNearby } from "./stages/wikipedia-geo.ts";
import { buildIndex } from "../core/semantic.ts";
import { pushCorpus } from "../sync/push.ts";

const [, , command, ...rest] = process.argv;

const flag = (name: string): string | undefined => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (name: string): boolean => rest.includes(`--${name}`);

const USAGE = `
was-geht pipeline — run in this order on a fresh database.

Every stage is idempotent, cached for 30 days, and safe to re-run or resume.

  harvest:osm       [--radius 75] [--force] [--only kind,kind] [--sweep-tiles 4]
                    OpenStreetMap anchors plus the German name sweep, into the raw
                    poi layer. --only name-sweep runs just the sweep.

  harvest:wikidata  [--radius 75] [--force]
                    Wikidata classes. Sparser than OSM but carries Wikipedia
                    articles and freely licensed photographs.

  harvest:destination-one  [--radius-km 60] [--force]
                    The destination.one open-data pool (Toubiz, meta.et4.de) — what
                    Baden-Wuerttemberg municipalities publish under a CC licence. New
                    PLACES: Grillstellen on the Alb reachable only on foot, visitor
                    mines, water playgrounds, Wassertretanlagen. Anonymous, no key.
                    Admission is a whitelist of categories, because two thirds of the
                    pool is car parks, cafes, farm shops and the tourist office's own
                    guided tours filed as POIs at the town-hall coordinate.
                    It does NOT enrich the outings we already have — measured, and the
                    populations barely intersect. See the note on the stage.

  destination-one   [--limit N]
                    The description and the photographs for the outings the harvest
                    above created, from the record each one is ANCHORED on — a
                    zero-metre identity, never a coordinate match. Every picture
                    carries the pool's own licence and its named photographer, so
                    these are rights = 'free' with a real credit line. No network.

  harvest:events    [--force] [--limit N] [--max-drive 60] [--only family|town]
  harvest:venue-events [--force] [--limit N] [--only family|venue] [--no-details]
  events:family     [--only-null]   judge harvested events; writes no cards
                    Municipal event calendars into the event table. 66 towns across five
                    parser families, each one verified against real markup by the source
                    census; a town whose family was never confirmed is simply absent.
                    Nothing here reaches a card: rows land with family_ok NULL, and the
                    read path treats NULL as "not shown" until suitability is measured.
                    robots.txt is checked per host before the first fetch and four hosts
                    are permanently off-limits. One host at a time, 1.1 s apart.

  events:refresh    The six event stages in order, as the server runs them every night
                    (WASGEHT_EVENTS_REFRESH): harvest:events, harvest:venue-events,
                    events:family, events:geocode, events:hosts, events:detail. Unlike
                    a lane, a failed stage does not stop the ones after it: each works
                    over the rows already stored. Prints one line per stage.

  backup:run        One consistent copy of the database into WASGEHT_BACKUP_DIR, as the
                    server takes it every night: was-geht-YYYYMMDD-HHMM.db, the newest
                    WASGEHT_BACKUP_KEEP (default 14) kept, nothing else in the directory
                    touched. Fails when WASGEHT_BACKUP_DIR is unset or not writable.

  dumps:write       [--dir D]
                    Today's open-data download, as the server writes it every night with
                    WASGEHT_DUMPS=on: places- and events-YYYY-MM-DD.geojson.gz plus
                    manifest.json into D (default WASGEHT_DUMP_DIR, else dumps/ beside the db),
                    the newest 7 per kind kept. Links use APP_ORIGIN when it is set.

  cluster           [--radius-m 800]
                    Anchors -> outings. Merges the OSM and Wikidata records of the
                    same place, and attaches companions as supporting features.
                    Drops a name-swept anchor whose own tags say it is a road, a
                    Kita, a bus stop or a shop - before the grid is built, so it
                    cannot seed a cluster, name one, or lend it a payoff.

  tags:repair       [--apply]
                    Re-derive the payoff and theme tags clustering wrote, from each outing's
                    own anchor and linked members. Never touches a hand-set tag, a field
                    layer, visits, snoozes or ids. Prints before/after counts per tag.
  cluster:repair    [--apply]
                    ONE-OFF. Reject the outings clustering anchored on one of those
                    before it refused them: 45 published cards that are a residential
                    street, a kindergarten or a children's clothes shop, plus 75
                    candidates of the same shape further out. They can never earn an
                    endorsement, so "Entdecken" - least endorsed first - deals them
                    off the top of the deck. Sets status = 'rejected' and records a
                    hard exclusion; deletes nothing, and never touches an outing the
                    family has visited, snoozed, collected or answered a field on.
                    Lists what it would reject; changes nothing without --apply.

  outings:dedupe    [--apply]
                    One place, one card. Retires the rows that are a second record
                    of an outing already on the deck - same base name, same
                    municipality, close enough that the coordinates agree - after
                    moving their photographs, sources, payoff tags and (where the
                    survivor has none) their summary onto the row that stays. The
                    distance ceiling follows what the name is worth as evidence:
                    3500 m for a named path, 2000 m for a name unique to its town,
                    500 m for one another town uses too. Rejects, never deletes,
                    and records the survivor in the loser's extras.duplicate_of.
                    Lists what it would merge; changes nothing without --apply.

  drive-times       [--force] [--limit N]
                    Real road routing from Eningen via OSRM. Computed once and
                    cached; anything beyond an hour is soft-excluded.

  endorse           Score how strongly independent sources vouch for each outing.
                    The defence against dull outings.

  summarise         [--force] [--limit N] [--dry-run]
                    Wikipedia extracts, compressed locally by Ollama when too long.
                    No paid model involved. Outings with no source text stay null.
                    A cluster carries the wikipedia tags of everything in it, so the
                    article is chosen by NAME as well as by POI rank: one that names
                    the outing beats one the gate cannot judge, and one that names
                    somewhere else is refused outright - that is how Wolfertturm came
                    to be described as Schloss Ehingen. --dry-run prints the choice
                    and its verdict per outing and writes nothing.
  names:qualify     [--apply] [--show N]   qualify ambiguous names with the municipality;
                    DRY unless --apply. Run after geocode, then re-run index.
  names:english     [--apply]
                    ONE-OFF. Put back into German the cards an upstream published in
                    English: two Burladingen municipalities machine-translated
                    destination.one export, and Wikidata's English label for a castle.
                    Only an English CATEGORY noun in the category position, and only
                    where the anchor's own kind agrees - Adventure Golf 817 and M3ELF
                    Adventure Park are the operators' own names and are left alone.
                    An English summary is set to NULL rather than translated, and only
                    when it is byte-for-byte the source record's own sentence.
                    Lists what it would change; writes nothing without --apply.

  vanished:retire   [--apply] [--show N]
                    ONE-OFF. Reject the cards that promise a castle, stand where one
                    was, and have nothing else: a source says it is gone, neither the
                    name nor the summary names anything on the ground, and there is no
                    companion POI, no picture and no payoff. Most abgegangen cards are
                    fine and are kept - the deck already labels the quiet ones
                    look_at_only. Writes a SOFT "gone" exclusion, because one bench or
                    one photograph would make the row admissible again. Deletes
                    nothing, and never touches an outing the family has visited,
                    snoozed, collected or answered a field on.

  route-link        [--force] [--max-metres N]  walk_km from an OSM route relation, but
                    only where its geometry backs up the distance it claims.

  wikipedia:geo     [--force] [--limit N] [--max-drive 60] [--radius-m 400]
                    Look for a German Wikipedia article NEAR an outing, for the ones
                    whose OSM node carries no wikipedia or wikidata tag. Takes the
                    extract as a summary and the page image as a freely licensed
                    photograph — but only when the article genuinely names the place,
                    in either direction, and is not about the village or the river.

  denkmal           [--force] [--limit N] [--max-drive 60]
                    A description from the Landesamt für Denkmalpflege, asked BY
                    COORDINATE — a WMS point query, so no name is matched and no
                    wrong place can be picked. Only ever writes where the summary
                    is still null, --force included: this register is the fallback
                    behind Wikipedia, and --force means refetch, not overwrite.
                    Declines a record whose polygon is bigger than 12 ha (a district,
                    not a place) and one longer than 1500 characters (a component
                    inventory of a complex, not a description).

  denkmal:vanished  [--apply] [--limit N] [--max-drive 60] [--force]
                    [--reject <outingId> --why "..."]
                    The ONE exception to that. German Wikipedia opens an article on
                    a vanished castle with a sentence about the absence - "Die Burg
                    Wildenau ist eine abgegangene Niederungsburg im Ortsteil
                    Rübgarten" - and 121 published cards carry one. Where such a
                    stub says NOTHING about what is on the ground, the register's
                    record for the same coordinate is offered in its place: "liegen
                    im Wald die Überreste ... durch zwei noch etwa 5 m breite und
                    tiefe Gräben von der Umgebung abgeschnitten". A stub that names
                    surviving remains is left alone, and so is one whose only remains
                    word is ambiguous. The register's record must itself describe
                    remains - a stub replaced by a worse stub is a regression - and
                    nothing is compressed, so what the dry run prints is exactly what
                    --apply writes. Lists every swap, both texts; changes nothing
                    without --apply.

  towers            [--force] [--max-drive 60]
                    Kinderspielplatz, Feuerstelle, Kiosk and the nearest parking at
                    the Schwäbischer Albverein's lookout towers, from the club's own
                    pages, matched on the GPS they publish. Facts only: the pages
                    carry no licence, so no prose and no photographs are taken.

  nearby            [--force] [--only kind,kind]
                    Toilets, food, shelter, picnic tables and benches within
                    walking distance of an outing. One query per kind for the
                    whole region; only what lands near an outing is stored.

  approach          [--force] [--limit N] [--skip-elevation]
                    Where to park, how far the walk, how much climb. One Overpass
                    query for the whole region plus EU-DEM elevation.

  facts             [--keep-private]
                    Derive opening hours, cost, toilets and pushchair access
                    from OSM tags already harvested. No network, no tokens.
                    Also excludes places OSM marks as not publicly accessible -
                    access=private|no|residents, unless foot=yes|designated on
                    the same object says walking in is fine. access=permit is a
                    booking, not a barrier, and is NOT excluded.

  facts:repair      [--apply]
                    ONE-OFF. Let back in the places the older access rule
                    retired: 3 where access=no was read as a barrier while
                    foot=yes sat in the same tag dictionary (Barfusspark
                    Hallwangen among them), and 7 on access=permit, which is a
                    reservation with the Gemeinde rather than a locked gate.
                    Restores them to 'candidate' and lets publish decide;
                    deletes the no_public_access exclusion so clustering stops
                    skipping them. Everything still refused stays refused.
                    Lists what it would restore; changes nothing without --apply.

  photos:tags       [--force] [--limit N] [--max-drive 60]
                    Freely licensed photographs a mapper already pointed at, from the
                    wikimedia_commons / wikidata / wikipedia tags on an outing's ANCHOR
                    POIs. Free, and the first photo stage to run: it starts from
                    somebody's assertion rather than from a distance. A Commons CATEGORY
                    that names the place supplies two and three; every pointer is still
                    gated on the name and on licence + named author.

  photos            [--force] [--limit N] [--max-drive 60]
                    Freely licensed photographs from Wikimedia Commons geosearch, for
                    outings with no picture yet. A file is kept only if its own title
                    names the place AND it carries a usable licence and a named author;
                    anything else is refused rather than guessed at. Works up from the
                    LEAST endorsed outings, which are the ones with no picture.

  photos:commons    [--force] [--limit N] [--max-drive 60]
                    Freely licensed photographs from Wikimedia Commons SEARCH — by name,
                    not by distance — for outings the geosearch left short. It exists
                    because Commons holds photographs nobody geotagged: the file carries
                    the place in its title and nothing in its coordinates. Measured, it
                    improved 21 of the 428 imageless outings (4.9%). A file is kept only
                    if its own filename carries a distinctive word of the name, its
                    metadata names our municipality or district, it has a usable licence
                    AND a named author, and a cloud judge agrees it is the same place.
                    Runs AFTER photos (geosearch) and before photos:web, because a
                    geotagged file is the better evidence when there is one.

  photos:web        [--force] [--limit N] [--max-drive 60]
                    Photographs from the open web for outings Commons has never
                    heard of. Stored with rights = 'unverified': shown to nobody,
                    and removed by photos:purge-unverified. Two channels: a
                    search result is kept only if its title names the place AND its
                    municipality; a page's own og:image only if the page names the
                    place, publishes no coordinate further than 5 km away, and a
                    cloud judge reads the fetched text and agrees it is this place.
                    With no OLLAMA_CLOUD_KEY the second channel writes nothing at all
                    rather than run without the judge; the run says so.

  photos:panoramax  [--force] [--limit N] [--max-drive 60]
  photos:mapillary  [--force] [--limit N] [--max-drive 60]
                    Street-level photographs, CC BY-SA, for cards the Commons stages
                    left short. A picture is kept only if it is NOT a 360° panorama,
                    was taken within 30 m of our coordinate, faces the place (heading
                    within 30° of the bearing) and names its author. At most two per
                    outing. Stored as rights = 'free', tier 'mapillary' ("Straßenbild").
                    Panoramax needs no key. Mapillary needs MAPILLARY_ACCESS_TOKEN (the ACCESS
                    token of an app at mapillary.com/dashboard/developers) and writes nothing without it.
                    Run photos:store afterwards: Mapillary's file URLs expire.

  photos:maps       [--force] [--limit N] [--max-drive 60]
                    LAST resort, and only for cards the free tiers left short: one
                    photograph per place from Google Maps, read with a headless Chrome.
                    rights = 'unverified' like photos:web. Accepted only when Google's
                    own pin lands within 400 m of our coordinate; the heading is asked
                    for corroboration, not for an exact match. Needs Chrome installed
                    (or CHROME_PATH set). Run the free stages FIRST — that order is the
                    household's preference, not a performance choice.

  photos:hosts      [--limit N] [--force] [--dry-run]
                    One freely licensed photograph per Gemeinde, for the Termine
                    nobody photographed. 1 002 of 2 517 upcoming Termine reach no
                    picture at all and 63 hosts account for all of them; the card
                    ladder already reads image.host_key and the table held one row.
                    A picture of the village is an honest answer to "where am I
                    driving" and it is the fallback the brief asks for.
                    Commons, not the Gemeinde's og:image - nine of eleven of those
                    are the site's own banner (findings.md). Refuses crests, logos,
                    maps and seals, refuses a title carrying a year before 1950,
                    then the usual name gate and the usual licence-and-author gate.
                    Measured on the ten hosts with the most imageless Termine
                    before it was written: 10 of 10 found one.

  photos:purge-unverified  [--apply]
                    The launch-day purge: every picture we have no licence to show
                    (rights = 'unverified': Google Maps, web and press pictures) goes,
                    rows and files. Without --apply it only counts. With --apply it
                    first runs backup:run (WASGEHT_BACKUP_DIR must be set) and stops if
                    that fails, then deletes in one transaction and removes the files.
                    Cannot be undone except from that backup. photos:web and
                    photos:maps write such pictures again: do not run them afterwards.

  photos:store      [--limit N] [--force] [--prune]
                    Fetch every picture ONCE and serve our own copy. Renders two
                    WebP widths (480 for rows, 1080 for heroes) into data/media
                    and writes the stem onto image.local_path; the client prefers
                    it and falls back to the remote url where there is none yet.
                    Two reasons, both measured: a list row was downloading a
                    900 KB original to paint it 96 px wide, and every scroll of
                    the deck hit sixty-six municipal servers that never agreed to
                    serve this household's calendar.
                    --prune deletes rendition files no image row points at any
                    more. Run it after DELETE FROM image WHERE rights =
                    'unverified' or the files stay on disk after the rows are gone.
                    Changes no rights and rewrites no url.

  photos:licences   [--force] [--limit N]
                    Resolve licence and author for photographs harvested from Wikidata
                    P18 before that was recorded. A file Commons will not give both for
                    is deleted: an uncreditable photo is worse than none.

  photos:repair     [--delete]
                    ONE-OFF. Remove the photographs clustering promoted before it
                    had a host rule or a name gate: pictures served from municipal
                    websites and a Wayback capture, stored as rights = 'free' and
                    therefore surviving the unverified purge, plus the ones that
                    show somewhere else entirely. Lists what it would remove and
                    what that costs in coverage; deletes nothing without --delete.
                    RUN IT BEFORE photos:licences, never after: the backfill credits
                    a wrong-place photograph just as happily as a right one, and a
                    row with a licence is invisible to this.

  photos:dedupe     [--delete]
                    ONE-OFF. Remove the second copy of a photograph an outing
                    already holds. Clustering guarded itself on the URL string and
                    photos:licences rewrites URLs, so the same Commons file was
                    stored twice on 291 cards - a gallery cycling between two copies
                    of one picture. Keeps the credited row, drops the twin. Costs no
                    coverage: every group leaves one row behind.

  wikipedia:repair  [--delete]
                    ONE-OFF. Undo run 85 of wikipedia:geo, which stored locator
                    maps and coats of arms as photographs (three alternatives of
                    NOT_A_PHOTOGRAPH were literal backspace bytes, so the regex
                    compiled, read correctly and never rejected a map again) and
                    took five village articles as descriptions. Replays the stage's
                    own parser and gate over its own cached bodies - no network.
                    Window is pinned to that one run, both ends closed, so the
                    re-run with the fixes in place is not touched.

  summaries:repair  [--delete]
                    ONE-OFF, not run-scoped. Clear summaries that describe a
                    SETTLEMENT the outing is not - a viewing tower whose OSM
                    wikipedia tag carried the municipality's article, so the card
                    reads "Pliezhausen ist eine Gemeinde". Requires both that the
                    text declares a settlement AND that the outing's own name is
                    absent from the opening, which is what keeps correct summaries
                    that merely mention a town. Leaves source_ref alone: those name
                    the outing's own article and are correct evidence.

  summaries:junk    [--delete]
                    ONE-OFF, not run-scoped. Clear summaries that are not a
                    description of the place at all, on two rules. ONE: German
                    Wikipedia's extract API answers with the article's Wikidata
                    link when the article has no lead prose, so thirteen cards
                    read "Wikidata: Unterhausen (Q47525111)" - 33 characters,
                    past every length gate. Uses summarise.ts's own
                    usableExtract, the same predicate the writing stages now gate
                    on. TWO: the opening names a German state other than
                    Baden-Wuerttemberg and the text never names ours - outing
                    1067 Kirschbaumhoehle, described as a cave in Landkreis
                    Forchheim because Wikidata gave a Bavarian cave a Swabian
                    coordinate. Both halves are needed: "die Opfer stammten aus
                    Bayern" is a sentence about people, not about where the place
                    is. Leaves source_ref alone.

  summaries:article [--delete]
                    ONE-OFF, not run-scoped. Clear a summary that is demonstrably
                    the text of an article about somewhere else - Wolfertturm
                    described as Schloss Ehingen, Egelsee as Burg Wartenberg, two
                    petting zoos as the Killesbergturm. Two conditions, and the
                    first is what makes the second safe to delete on: the article's
                    title must be NAMED in the summary's opening (the source_ref
                    rows say which articles an outing has, never which one the text
                    came from, and 161 of 471 have several), and only then may
                    summarise's own name gate contradict it. An article the gate
                    cannot judge is kept. Deliberately scoped to the Wikipedia
                    channel: asked of the summary's own opening instead - the only
                    way to reach the register and OSM-description channels - the
                    same test condemns 64 of 546 non-flagged published summaries
                    (11.7%), most of them correct, because a Denkmalpflege record
                    describes what is on the ground without naming it. Drops only
                    the wrong article's source_ref, so summarise can put a right
                    summary back.

  geocode           [--force] [--limit N]
                    Reverse-geocode outings to a municipality and district via
                    Nominatim. One request per second, cached for a year.

  events:detail     [--force] [--limit N]
                    Read each Termin's own detail page for a photograph an editor
                    actually uploaded for it, and for a description of the Termin.
                    Refuses the CMS's furniture: a dummy_teaser.jpg, a file named
                    ChangeMe, and anything shared by more than two events — a
                    picture on twelve Termine is a picture of none of them. Stored
                    as rights=unverified. The text half refuses the town hall's
                    address, disclaimers and the date printed twice (100%/93.2%
                    over 133 labelled pages) and only fills summary where it is
                    NULL. Uses one free cloud call per undecided block, roughly one
                    page in five.

  kommone:categories [--force] [--dry-run]
                    Read the komm.ONE portals' own category labels as evidence.
                    Deliberately narrow: "Familie & Kinder" alone was hand-read
                    over all 103 rows it would newly accept and scored 23%, because
                    the label is inherited from the publishing department rather
                    than stated per Termin — one organiser files its whole adult
                    catalogue under it. Only a child audience AND a public-festival
                    topic accepts. Writes only where family_ok IS NULL, so it can
                    never fight the keyword rule. Run it AFTER events:family, and
                    again after every events:family run.

  press:photos      [--force]
                    Read a venue's Pressebilder page, where the publisher states
                    both a reuse grant and a per-image Bildnachweis. One page in
                    the corpus qualifies: 0 of 63 municipalities state a grant, and
                    "Presse" on a town site means press RELEASES. The credit is
                    stored verbatim in attribution; licence and author stay NULL
                    and rights stays unverified, because a grant naming an audience
                    we are probably not is undecided, and undecided belongs inside
                    the pre-public purge.

  events:hosts      [--limit N]
                    Write each event's Veranstalter key onto the row, so the image
                    ladder can join on it. Derived from the calendar registry, not
                    from the free-text organizer field: that one is populated on
                    12% of upcoming events and reuses one name across up to six
                    different towns. No network.

  kommone:detail    [--force] [--limit N]
                    Read the komm.ONE portal behind Ludwigsburg, Esslingen,
                    Winnenden and Schwieberdingen. Their .ics feed carries no URL,
                    no ORGANIZER and no picture on any of 1 695 events; the portal
                    the feed was exported from carries all three, as JSON, in one
                    request per town. Joins on the node id inside our external_id
                    and refuses any row whose title disagrees. Pictures are stored
                    rights=unverified with the town's own credit line.

  events:geocode    [--force] [--limit N]
                    Move events off the town centroid onto the street address
                    their own venue_text carries. Nominatim for the point, OSRM
                    for the drive time that follows. Refuses anything short of a
                    house number, and anything more than 25 km from the town the
                    event claims: a confidently wrong pin is worse than the
                    centroid it replaced.

  publish           [--max-drive 60] [--include-look-at-only]
                    Promote candidates the family can be shown, and take back the
                    published rows that no longer clear the same gate. Routed,
                    named - and now with a SUMMARY: a card with an empty body tells
                    nobody anything, and a summary is the one gate that can go
                    backwards (summaries:repair, :junk and :article all clear wrong
                    ones). A row it takes back becomes a candidate again, not a
                    rejection, and one the family has decided anything about is
                    never taken back. Both flags apply to the PROMOTE half only: a
                    policy in the retire half means one run undoes another's.

  index             [--force] [--limit N]
                    Embed every outing locally with Ollama so the app can answer
                    "Hoehle wo die Kinder klettern koennen". Free, offline,
                    re-run after summarise.

  coverage          [--max-drive 60]
                    Field-by-field: what the design needs against what the
                    database can answer, and how each gap would be closed.

  stats             What is currently in the database.

  push              [--to https://…] [--token …] [--only table,table]
                    [--no-media] [--no-prune] [--force-prune]
                    Send this database's CORPUS to a running deployment, over its
                    token-secured /api/sync endpoint, and the pictures with it.
                    The family's own rows — visits, ratings, snoozes, lists,
                    people, bookmarks, subscriptions and their own answered
                    fields — are neither read nor written; see src/sync/tables.ts
                    for the allowlist and what each table's removal rule is.
                    Nothing is remembered between runs on either side, so a push
                    that dies is finished by running it again, and a second run
                    against an up-to-date deployment sends nothing.
                    --to defaults to WASGEHT_SYNC_URL, --token to
                    WASGEHT_SYNC_TOKEN. Both ends must be at the same schema
                    version; the push refuses before sending anything if not.

  run <lane> [<lane> ...] [flags]
                    Several stages at once. A LANE is a comma-separated list of
                    stages that run one after another; lanes run at the same
                    time as each other, because stages that talk to different
                    services have entirely separate rate budgets.

                      run photos:tags,photos,wikipedia:geo geocode photos:web

                    is Wikimedia, Nominatim and Bing going together and costs
                    what the longest lane costs, not the sum. Two lanes that
                    touch ONE service are refused before anything starts - put
                    them in the same lane instead. Lanes come first, flags
                    after, and the flags apply to every stage in the run.

                    A stage that fails stops its own lane and nothing else. It
                    stops the rest of ITS lane on purpose: a lane is also how
                    you write a dependency chain, and continuing past a failed
                    harvest is what strands anchors.

                    The stages that touch no network (cluster, facts, endorse,
                    publish, every *:repair) are SYNCHRONOUS, so while one runs
                    every other lane is frozen. Put them in a lane of their own
                    and expect the others to pause for them, or run them first.

                    photos:maps is deliberately not something to put beside the
                    free photo stages - see docs/pipeline.md on the photo order.
`;

/**
 * Which stage is writing, so that four lanes' progress lines can be told apart.
 *
 * `AsyncLocalStorage` rather than a parameter threaded through every stage: the stages write
 * straight to stdout and there is no reason for any of them to know it is being run beside
 * others. It propagates across awaits, so a line written deep inside a fetch loop still
 * carries the tag of the lane that started it.
 */
const stageTag = new AsyncLocalStorage<string>();

/**
 * Prefix every line with the stage that wrote it, for the duration of a multi-lane run.
 *
 * Interleaved output from four stages is genuinely unreadable without this: the lines are
 * all "  1234  Some Place  ..." and only their shape says which stage produced them. The
 * patch is installed only when more than one lane is running, and it prefixes only string
 * chunks — a stage that ever wrote a partial line would get the tag mid-line, which is
 * acceptable because every writer here ends its chunk with a newline.
 */
function tagConcurrentOutput(): void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
    const tag = stageTag.getStore();
    const out =
      tag !== undefined && typeof chunk === "string"
        ? chunk.replace(/^(?!$)/gm, `${tag} `)
        : chunk;
    return (write as (...a: unknown[]) => boolean)(out, ...args);
  }) as typeof process.stdout.write;
}

/**
 * A stage that did not throw but did not work either.
 *
 * Four commands report failure by printing what went wrong and setting `process.exitCode`:
 * the two harvests when selectors fail, `nearby` when a kind fails, `photos:maps` when there
 * is no browser. That is a fine signal for one command and useless for a lane, because
 * `process.exitCode` is ONE global that every concurrent lane writes to — a lane cannot read
 * it after an await and know whether the change was its own. So they throw this instead, and
 * a lane stops where it should. Without it `run harvest:osm,cluster` would carry on to
 * cluster a half-empty `poi` table and report the lane as ok, which is precisely the
 * stranded-anchor failure `docs/pipeline.md` opens with.
 */
class StageFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StageFailed";
  }
}

/** Lanes finish in hours and fail in seconds, and both readings have to be useful. */
const elapsed = (ms: number): string =>
  ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;

type LaneResult = {
  lane: string[];
  done: string[];
  failed?: { command: string; message: string };
  ms: number;
};

async function runLane(db: Db, lane: string[]): Promise<LaneResult> {
  const started = Date.now();
  const done: string[] = [];

  for (const command of lane) {
    try {
      await stageTag.run(`[${command}]`, () => dispatch(db, command));
      done.push(command);
    } catch (err) {
      // Every failure is contained here, so one lane can never reject the others' work.
      //
      // A busy upstream and a stage that reported itself are messages, and a stack trace
      // would bury them. Anything else keeps its stack and its `cause`: `cachedFetch` throws
      // "fetch failed after 4 attempts: <url>" and puts the real reason — ETIMEDOUT, a DNS
      // failure, an abort — in the cause, and that is exactly the error you need the detail
      // of. The single-command path prints a full stack; the lane path must not be worse.
      const message =
        err instanceof UpstreamBusyError || err instanceof StageFailed
          ? err.message
          : err instanceof Error
            ? `${err.stack ?? err.message}${err.cause ? `\ncaused by: ${String(err.cause)}` : ""}`
            : String(err);
      return { lane, done, failed: { command, message }, ms: Date.now() - started };
    }
  }
  return { lane, done, ms: Date.now() - started };
}

async function runLanes(db: Db): Promise<void> {
  // Lanes first, flags after: collection stops at the first `--`, so no lane name can be
  // swallowed as the value of a flag and no flag value can be mistaken for a lane.
  const laneArgs: string[] = [];
  for (const arg of rest) {
    if (arg.startsWith("--")) break;
    laneArgs.push(arg);
  }

  // Reap BEFORE the pre-flight asks who holds what. `startRun` reaps on its way in, but the
  // pre-flight loop below returns on a holder and never reaches `startRun` — so a row left by a
  // run killed at the keyboard refused `run` on every invocation, permanently, while the message
  // it printed promised the row would be reaped after six hours. That cost an hour of this
  // session: three store runs in a row printed the lock notice into a pipe nobody was reading
  // and looked exactly like a stage that was working and slow.
  reapStaleRuns(db);

  const plan = planLanes(laneArgs);
  if (!plan.ok) {
    console.log(plan.message);
    process.exitCode = 1;
    return;
  }

  // The planner only sees this command. A run somebody killed leaves its row behind holding
  // an upstream, and without this the lane that wants it starts anyway, waits however long
  // the lane in front of it takes, and only then dies on a lock that was already taken when
  // the command was typed. `startRun` is still the gate — between here and there another
  // process can begin — but the common case gets its answer immediately.
  for (const [i, lane] of plan.lanes.entries()) {
    const holder = upstreamHolder(db, laneUpstreams(lane));
    if (holder) {
      console.log(`\n${new UpstreamBusyError(`lane ${i + 1} (${lane.join(",")})`, holder).message}`);
      process.exitCode = 1;
      return;
    }
  }

  console.log(`running ${plan.lanes.length} lane(s) at once:`);
  for (const [i, lane] of plan.lanes.entries()) {
    const upstreams = laneUpstreams(lane);
    console.log(
      `  ${i + 1}. ${lane.join(" -> ").padEnd(44)} ` +
        `${upstreams.length > 0 ? upstreams.join(", ") : "no upstream"}`,
    );
  }
  console.log("");

  if (plan.lanes.length > 1) tagConcurrentOutput();
  const started = Date.now();

  const settled = await Promise.allSettled(plan.lanes.map((lane) => runLane(db, lane)));

  console.log(`\n${elapsed(Date.now() - started)} for the whole run\n`);
  for (const [i, s] of settled.entries()) {
    if (s.status === "rejected") {
      console.log(`  lane ${i + 1}  CRASHED  ${String(s.reason)}`);
      process.exitCode = 1;
      continue;
    }
    const r = s.value;
    if (r.failed) {
      console.log(
        `  lane ${i + 1}  FAILED at ${r.failed.command} after ${elapsed(r.ms)}` +
          `${r.done.length > 0 ? ` (ran ${r.done.join(", ")})` : ""}\n` +
          r.failed.message.replace(/^/gm, "            "),
      );
      process.exitCode = 1;
    } else {
      console.log(`  lane ${i + 1}  ok in ${elapsed(r.ms)}  ${r.done.join(", ")}`);
    }
  }
}

async function main(): Promise<void> {
  const db = openDb();

  if (command === "run") {
    await runLanes(db);
    db.close();
    return;
  }

  try {
    await dispatch(db, command ?? "");
  } catch (err) {
    // The upstream lock is a refusal aimed at the person at the keyboard, and its message
    // already says which run holds what and how to release it; a stage that reported its own
    // failure has already printed the detail. A stack trace on top of either would bury it.
    if (err instanceof UpstreamBusyError || err instanceof StageFailed) {
      console.log(`\n${err.message}`);
      process.exitCode = 1;
      db.close();
      return;
    }
    db.close();
    throw err;
  }

  db.close();
}

async function dispatch(db: Db, command: string): Promise<void> {
  switch (command) {
    case "harvest:osm": {
      const radiusKm = Number(flag("radius") ?? 75);
      const only = flag("only")?.split(",").filter(Boolean);
      console.log(`harvesting OSM within ~${radiusKm} km of Eningen unter Achalm`);
      const stats = await harvestOsm(db, {
        radiusKm,
        force: has("force"),
        ...(only ? { only } : {}),
        ...(flag("sweep-tiles") ? { sweepTiles: Number(flag("sweep-tiles")) } : {}),
      });
      console.log(
        `\n${stats.fetched} elements -> ${stats.inserted} new, ${stats.updated} updated, ` +
          `${stats.anchors} anchors, ${stats.skippedNoCoords} without coords, ` +
          `${stats.skippedExcluded} excluded`,
      );
      if (stats.failed.length > 0) {
        console.log(
          `\n${stats.failed.length} selector(s) failed; re-run to fetch only these ` +
            `(everything else is cached):`,
        );
        for (const f of stats.failed) console.log(`  ${f.label}: ${f.error}`);
        throw new StageFailed(`${stats.failed.length} selector(s) failed`);
      }
      break;
    }

    case "harvest:wikidata": {
      const radiusKm = Number(flag("radius") ?? 75);
      console.log(`harvesting Wikidata within ${radiusKm} km of Eningen unter Achalm`);
      const stats = await harvestWikidata(db, { radiusKm, force: has("force") });
      console.log(
        `\n${stats.fetched} items -> ${stats.inserted} new, ${stats.updated} updated, ` +
          `${stats.withArticle} with a Wikipedia article, ${stats.withImage} with a photo`,
      );
      if (stats.failed.length > 0) {
        console.log(`\n${stats.failed.length} class(es) failed:`);
        for (const f of stats.failed) console.log(`  ${f.label}: ${f.error}`);
        throw new StageFailed(`${stats.failed.length} class(es) failed`);
      }
      break;
    }

    case "harvest:destination-one": {
      const radiusKm = Number(flag("radius-km") ?? 60);
      console.log(
        `harvesting the destination.one open-data pool within ${radiusKm} km of Eningen`,
      );
      const stats = await harvestDestinationOne(db, {
        radiusM: radiusKm * 1000,
        force: has("force"),
      });
      const byKind = Object.entries(stats.byKind)
        .sort((a, b) => b[1] - a[1])
        .map(([kind, n]) => `  ${String(n).padStart(4)} ${kind}`)
        .join("\n");
      console.log(
        `\n${stats.returned} records (${stats.overallCount} in the pool) -> ` +
          `${stats.places} places we recognise\n` +
          `${stats.inserted} new, ${stats.updated} updated, ` +
          `${stats.skippedExcluded} excluded, ${stats.beyondRadius} beyond the radius\n` +
          `${stats.withText} with a description (${stats.englishText} of them in English), ` +
          `${stats.withImage} with ${stats.images} freely licensed photographs\n` +
          byKind,
      );
      console.log(
        `\nRun cluster next, or these anchors are stranded — see docs/pipeline.md, ` +
          `"the failure that looks like success".`,
      );
      break;
    }

    case "destination-one": {
      console.log("filling destination.one cards from the record each one is anchored on");
      const stats = fillDestinationOneCards(db, {
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `\n${stats.considered} outings anchored on a destination.one record\n` +
          `${stats.summariesWritten} summaries written ` +
          `(${stats.summaryAlreadySet} already had one, ${stats.noText} have no source text)\n` +
          `${stats.imagesWritten} photographs on ${stats.outingsGivenAPicture} previously ` +
          `blank cards (${stats.cardsAlreadyFull} already full, ` +
          `${stats.noUsableImage} had no usable image)`,
      );
      break;
    }

    case "harvest:events": {
      console.log("harvesting municipal event calendars");
      const stats = await harvestEvents(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
        ...(flag("only") ? { only: flag("only") as string } : {}),
      });
      const byFamily = Object.entries(stats.byFamily)
        .sort((a, b) => b[1] - a[1])
        .map(([f, n]) => `  ${String(n).padStart(4)} ${f}`)
        .join("\n");
      console.log(
        `\n${stats.townsFetched}/${stats.towns} calendars read ` +
          `(${stats.townsBlocked} refused by robots.txt, ${stats.townsFailed} failed)\n` +
          `${stats.parsed} events parsed -> ${stats.inserted} new, ${stats.updated} updated\n` +
          `${stats.skippedPast} already over, ${stats.withVenue} carry a venue line\n` +
          (stats.pruned ? `${stats.pruned} deleted: their town left the config\n` : "") +
          byFamily,
      );
      console.log(
        `\nRun events:family to judge these rows. ` +
          `Counts are a FLOOR: the hw_ template paginates at ten per town.`,
      );
      break;
    }

    case "harvest:venue-events": {
      console.log("harvesting venue calendars");
      const stats = await harvestVenueEvents(db, {
        force: has("force"),
        ...(has("no-details") ? { details: false } : {}),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("only") ? { only: flag("only") as string } : {}),
      });
      console.log(
        `
${stats.venuesFetched}/${stats.venues} calendars read ` +
          `(${stats.venuesBlocked} refused by robots.txt, ${stats.venuesFailed} failed, ` +
          `${stats.skippedNoOuting} without a published outing)
` +
          `${stats.parsed} events parsed -> ${stats.inserted} new, ${stats.updated} updated
` +
          `${stats.skippedPast} already over, ${stats.detailsFetched} detail pages read
` +
          `${stats.withPrice} state a price, ${stats.withSignup} state a registration condition
` +
          (stats.pruned ? `${stats.pruned} deleted: their venue left the config
` : ""),
      );
      console.log(
        `
Every row is attached to its outing by identity, carries the venue's own ` +
          `coordinate, and still needs events:family before anything reaches a card.`,
      );
      break;
    }

    case "events:family": {
      console.log("judging harvested events for family suitability");
      const stats = judgeEventFamily(db, { ...(has("only-null") ? { onlyNull: true } : {}) });
      console.log(
        `\n${stats.considered} events judged, ${stats.changed} verdicts changed\n` +
          `${stats.accepted} accepted, ${stats.refused} refused, ${stats.undecided} undecided\n` +
          `${stats.acceptedUpcoming} accepted and still to come`,
      );
      console.log(
        `\nUndecided is the common answer and is not a failure: it means the municipality ` +
          `did not publish enough to tell, and those rows stay off the deck.`,
      );
      break;
    }

    case "events:refresh": {
      console.log("refreshing events: six stages, one after another");
      const summary = await refreshEvents(db);
      console.log(`\n${elapsed(summary.ms)} for the whole refresh`);
      for (const st of summary.stages) {
        const counts = Object.entries(st.counts).map(([k, v]) => `${k} ${v}`).join(", ");
        console.log(
          `  ${st.command.padEnd(22)} ${st.status.padEnd(6)} ${elapsed(st.ms).padStart(7)}  ` +
            (st.status === "ok" ? counts : (st.error ?? "")),
        );
      }
      if (!summary.ok) throw new StageFailed("events:refresh: a stage failed (see above)");
      break;
    }

    case "backup:run": {
      const { settings, error } = backupSettingsFromEnv();
      if (error) console.error(error);
      if (settings.dir === null) throw new StageFailed("backup:run: WASGEHT_BACKUP_DIR is not set");
      const result = await runBackup(db, { dir: settings.dir, keep: settings.keep });
      console.log(describeBackup(result));
      if (!result.ok) throw new StageFailed("backup:run: the backup failed (see above)");
      break;
    }

    case "dumps:write": {
      const settings = dumpSettingsFromEnv();
      if (!settings.origin) console.warn("APP_ORIGIN is not set: the links in the dumps are relative and carry no source");
      const result = await runDumps(db, { dir: flag("dir") ?? settings.dir, origin: settings.origin });
      console.log(describeDumps(result));
      if (!result.ok) throw new StageFailed("dumps:write: the dumps were not written (see above)");
      break;
    }

    case "cluster": {
      const radiusM = Number(flag("radius-m") ?? 800);
      console.log(`clustering anchors within ${radiusM} m into outings`);
      const stats = clusterAnchors(db, { radiusM });
      console.log(
        `\n${stats.anchors} anchors -> ${stats.clusters} clusters ` +
          `(${stats.merged} POIs absorbed as duplicates or companions)\n` +
          `${stats.created} outings created, ${stats.updated} updated, ` +
          `${stats.skippedExcluded} excluded, ` +
          `${stats.skippedNotADestination} refused by their own tags\n` +
          `${stats.withPayoff} with a payoff, ${stats.lookAtOnly} look-at-only`,
      );
      break;
    }

    case "outings:dedupe": {
      const apply = has("apply");
      console.log(
        apply
          ? "merging outings that are a second record of one place"
          : "outings that are a second record of one place (dry run)",
      );
      const { stats, groups } = mergeDuplicateOutings(db, { apply });
      for (const g of groups) {
        console.log(
          `
  ${g.key} [${g.municipality}] — ${g.ceilingReason}, ` +
            `${g.spanM} m apart, ceiling ${g.ceilingM} m`,
        );
        console.log(
          `    KEEP  ${String(g.survivor.outingId).padStart(5)} ` +
            `${g.survivor.name.slice(0, 44).padEnd(44)} ` +
            `${g.survivor.hasSummary ? "summary" : "       "} ` +
            `${g.survivor.images} pic`,
        );
        for (const d of g.doomed) {
          console.log(
            `    drop  ${String(d.outingId).padStart(5)} ${d.name.slice(0, 44).padEnd(44)} ` +
              `${d.hasSummary ? "summary" : "       "} ${d.images} pic  ${d.distanceM} m`,
          );
        }
        for (const sp of g.spared) {
          console.log(
            `    LEFT ALONE ${String(sp.outingId).padStart(5)} ` +
              `${sp.name.slice(0, 44).padEnd(44)} — ${sp.protectedBy}`,
          );
        }
      }
      console.log(
        `
${stats.groups} groups, ${stats.publishedRetired + stats.candidatesRetired} rows ` +
          `retired of ${stats.considered} the app shows` +
          `${apply ? "" : " (nothing changed — re-run with --apply)"}
` +
          `  published           ${stats.publishedRetired}
` +
          `  candidates          ${stats.candidatesRetired}
` +
          `  left to the family  ${stats.humanProtected}
` +
          `
moved onto the surviving rows: ${stats.summariesMoved} summaries, ` +
          `${stats.imagesMoved} photographs, ${stats.sourcesMoved} sources, ` +
          `${stats.tagsMoved} payoff tags, ${stats.factsMoved} facts`,
      );
      break;
    }

    case "tags:repair": {
      const apply = has("apply");
      console.log(
        apply
          ? "re-deriving clustering's payoff and theme tags"
          : "clustering's payoff and theme tags, re-derived (dry run)",
      );
      const { stats, counts, removed } = repairTags(db, { apply });
      console.log("\n  tag            before  after");
      for (const [key, [b, a]] of counts) {
        console.log(`  ${key.padEnd(14)} ${String(b).padStart(6)} ${String(a).padStart(6)}`);
      }
      for (const [key, rows] of removed) {
        const published = rows.filter((r) => r.status === "published");
        console.log(
          `\n  ${key}: removed from ${rows.length} (${published.length} published), e.g. ` +
            published.slice(0, 5).map((r) => r.name).join("; "),
        );
      }
      console.log(
        `\n${stats.changedOutings}/${stats.outings} outings changed: ` +
          `${stats.tagsRemoved} tags removed, ${stats.tagsAdded} added, ` +
          `look_at_only on ${stats.lookAtOnlyOn}, off ${stats.lookAtOnlyOff}, ` +
          `${stats.noMainPlace} skipped for having no main place` +
          `${apply ? "" : " (nothing changed — re-run with --apply)"}`,
      );
      break;
    }

    case "cluster:repair": {
      const apply = has("apply");
      console.log(
        apply
          ? "rejecting outings anchored on something that is not a destination"
          : "outings anchored on something that is not a destination (dry run)",
      );
      const { stats, doomed, spared } = retireNonDestinations(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.outingId).padStart(5)}  ${d.status.padEnd(9)} ` +
            `end ${String(d.endorsement).padStart(2)}  ` +
            `${String(d.driveMinutes ?? "-").padStart(3)}min  ` +
            `${d.name.slice(0, 46).padEnd(46)} ${d.refusal}`,
        );
      }
      for (const s of spared) {
        console.log(
          `  ${String(s.outingId).padStart(5)}  LEFT ALONE  ${s.name.slice(0, 46).padEnd(46)} ` +
            `${s.refusal} — ${s.protectedBy}`,
        );
      }
      console.log(
        `\n${doomed.length}/${stats.considered} outings anchored on a name rejected` +
          `${apply ? "" : " (nothing changed — re-run with --apply)"}\n` +
          `  published or stale  ${stats.publishedRetired}\n` +
          `  candidates          ${stats.candidatesRetired}\n` +
          `  left to the family  ${stats.humanProtected}\n` +
          `\nNothing is deleted: a rejected outing is the record that we considered it, ` +
          `and publish only ever promotes a candidate.`,
      );
      break;
    }

    case "drive-times": {
      console.log("routing outings from Eningen via OSRM");
      const stats = await computeDriveTimes(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.routed}/${stats.considered} routed, ${stats.unreachable} unreachable, ` +
          `${stats.failedChunks} chunks failed
` +
          `${stats.withinRadius} within ${60} min, ${stats.tooFar} beyond (soft-excluded)`,
      );
      for (const ring of [10, 20, 40, 60]) {
        console.log(`  ${String(ring).padStart(3)} min ring: ${stats.byRing[ring] ?? 0}`);
      }
      break;
    }

    case "endorse": {
      console.log("scoring endorsement from available evidence");
      const stats = computeEndorsement(db);
      console.log(`
${stats.scored} outings scored above zero`);
      console.log("distribution (within 60 min):");
      for (const [score, n] of Object.entries(stats.distribution)) {
        console.log(`  ${String(score).padStart(2)}: ${"#".repeat(Math.min(40, Math.ceil(n / 8)))} ${n}`);
      }
      console.log("\nbest endorsed with a real payoff:");
      for (const e of stats.topExamples) {
        console.log(`  ${String(e.score).padStart(2)}  ${String(e.drive).padStart(3)}min  ${e.name}`);
      }
      break;
    }

    case "wikipedia:geo": {
      console.log("searching German Wikipedia by coordinate for outings with a blank card");
      const stats = await harvestWikipediaNearby(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
        ...(flag("radius-m") ? { radiusM: Number(flag("radius-m")) } : {}),
      });
      console.log(
        `\n${stats.accepted}/${stats.considered} outings matched an article\n` +
          `  no article nearby        ${stats.noArticle}\n` +
          `  nearby, wrong name       ${stats.rejectedName}\n` +
          `  right name, wrong thing  ${stats.rejectedSubject}\n` +
          `  failed                   ${stats.failed}\n` +
          `\n${stats.summaries} summaries added (${stats.compressedLocally} compressed locally, ` +
          `${stats.summaryAlreadyThere} already had one)\n` +
          `${stats.photos} photographs added\n` +
          `  article had no image     ${stats.photoNoImage}\n` +
          `  file names something else ${stats.photoRejectedName}\n` +
          `  image not on Commons     ${stats.photoNotCommons}\n` +
          `  licence not usable       ${stats.photoRejectedLicence}\n` +
          `  no named author          ${stats.photoRejectedAttribution}`,
      );
      break;
    }

    case "nearby": {
      console.log("harvesting supporting features near outings");
      const only = flag("only")?.split(",").filter(Boolean);
      const stats = await harvestNearby(db, {
        force: has("force"),
        ...(only ? { only } : {}),
      });
      console.log(
        `
${stats.fetched} features seen, ${stats.stored} kept, ` +
          `${stats.attached} links to outings`,
      );
      if (stats.failed.length > 0) {
        console.log(`
${stats.failed.length} kind(s) failed; re-run to retry only these:`);
        for (const f of stats.failed) console.log(`  ${f.kind}: ${f.error}`);
        throw new StageFailed(`${stats.failed.length} kind(s) failed`);
      }
      break;
    }

    case "approach": {
      console.log("finding car parks and measuring the climb");
      const stats = await computeApproach(db, {
        force: has("force"),
        skipElevation: has("skip-elevation"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.parkingFetched} car parks in the region
` +
          `  ${stats.parkingMatched} outings got a parking point
` +
          `  ${stats.ascentComputed}/${stats.elevationConsidered} got a climb, ` +
          `${stats.failed} failed`,
      );
      break;
    }

    case "facts:repair": {
      const apply = has("apply");
      console.log(
        apply
          ? "letting back in the places the older access rule wrongly retired"
          : "places the older access rule wrongly retired (dry run)",
      );
      const { stats, restored } = restoreWronglyRefused(db, { apply });
      for (const r of restored) {
        console.log(
          `  ${String(r.outingId).padStart(5)}  ${r.wasRefusedFor.padEnd(16)} ` +
            `${String(r.driveMinutes ?? "-").padStart(3)}min  ` +
            `${r.lookAtOnly ? "look-at-only " : "             "}` +
            `${r.name.slice(0, 40).padEnd(40)} ${r.because}`,
        );
      }
      console.log(
        `
${stats.restored} outings restored to 'candidate'` +
          `${apply ? "" : " (nothing changed — re-run with --apply)"}
` +
          `  still refused, correctly  ${stats.stillRefused}
` +
          `  exclusion keys removed    ${stats.keysDeleted}
` +
          `
This does not by itself put anything back on the phone: publish would promote ` +
          `${stats.wouldPublish} of them.
The rest are beyond the hour or look-at-only, ` +
          `which is a question about the drive radius, not about access.`,
      );
      break;
    }

    case "facts": {
      console.log("deriving facts from harvested OSM tags");
      const stats = deriveFacts(db, { discardPrivate: !has("keep-private") });
      console.log(
        `
${stats.updated}/${stats.considered} outings gained facts
` +
          `  opening hours ${stats.openingHours}
` +
          `  cost          ${stats.cost}
` +
          `  toilets       ${stats.toilets}
` +
          `  pushchair     ${stats.stroller}
` +
          `  picnic_ok     ${stats.picnic}
` +
          `  bbq_ok        ${stats.bbq}
` +
          `  shade         ${stats.shade}
` +
          `  indoor        ${stats.indoor}
` +
          `  summaries     ${stats.descriptions} (from OSM description)
` +
          `  discarded     ${stats.noAccessDiscarded} (no public access)`,
      );
      break;
    }

    case "photos:tags": {
      console.log("reading the image pointers mappers left on anchor POIs");
      const stats = await harvestTagPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `\n${stats.stored} photographs on ${stats.improved}/${stats.considered} outings\n` +
          `  from a commons File:      ${stats.fromCommonsFile}\n` +
          `  from a commons Category:  ${stats.fromCommonsCategory}\n` +
          `  from a wikidata P373 cat  ${stats.fromWikidataCategory}\n` +
          `  from a wikidata P18       ${stats.fromWikidataP18}\n` +
          `  from an article's image   ${stats.fromWikipediaPage}\n` +
          `\n  anchor points at nothing  ${stats.noPointer}\n` +
          `  points at somewhere else  ${stats.rejectedName}\n` +
          `  named, one vowel apart    ${stats.acceptedFuzzy}  (accepted)\n` +
          `  points nowhere (no file)  ${stats.pointerEmpty}\n` +
          `  not held by Commons       ${stats.rejectedMissing}\n` +
          `  licence not usable        ${stats.rejectedLicence}\n` +
          `  no named author           ${stats.rejectedAttribution}\n` +
          `  same view again           ${stats.rejectedDuplicate}\n` +
          `  failed                    ${stats.failed}`,
      );
      break;
    }

    case "photos": {
      console.log("searching Wikimedia Commons for photographs of outings with none");
      const stats = await harvestPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `\n${stats.stored} photographs on ${stats.improved}/${stats.considered} outings\n` +
          `  no file nearby        ${stats.noCandidate}\n` +
          `  nearby but unnamed    ${stats.rejectedName}\n` +
          `  licence not usable    ${stats.rejectedLicence}\n` +
          `  no named author       ${stats.rejectedAttribution}\n` +
          `  same view again       ${stats.rejectedDuplicate}\n` +
          `  failed                ${stats.failed}`,
      );
      break;
    }

    case "photos:commons": {
      console.log("searching Commons BY NAME for photographs nobody geotagged");
      const stats = await harvestCommonsSearchPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `\n${stats.stored} photographs on ${stats.improved}/${stats.considered} outings\n` +
          `  name identifies nothing   ${stats.skippedNoName}\n` +
          `  no municipality to test   ${stats.skippedNoMunicipality}\n` +
          `  already has a full card   ${stats.skippedFull}\n` +
          `  search returned nothing   ${stats.noCandidate}\n` +
          `  no filename names it      ${stats.rejectedName}\n` +
          `  own coordinate elsewhere  ${stats.rejectedGeo}\n` +
          `  metadata names nowhere    ${stats.rejectedUnplaced}\n` +
          `  judge says somewhere else ${stats.rejectedModel}\n` +
          `  licence not usable        ${stats.rejectedLicence}\n` +
          `  no named author           ${stats.rejectedAttribution}\n` +
          `  not held by Commons       ${stats.rejectedMissing}\n` +
          `  same view again           ${stats.rejectedDuplicate}\n` +
          `  no judge available        ${stats.noJudge}\n` +
          `  throttled, re-queued      ${stats.retried}\n` +
          `  failed                    ${stats.failed}`,
      );
      break;
    }

    case "photos:web": {
      console.log("searching the open web for photographs of outings Commons does not have");
      const stats = await harvestWebPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `\n${stats.stored} unverified photographs across ${stats.considered} outings\n` +
          `  name identifies nothing     ${stats.skippedNoName}\n` +
          `  no municipality known       ${stats.skippedNoMunicipality}\n` +
          `  nothing found at all        ${stats.noCandidate}\n` +
          `  found, but named elsewhere  ${stats.rejectedName}\n` +
          `  right place, blocked host   ${stats.rejectedHost}\n` +
          `  right place, site furniture ${stats.rejectedBoilerplate}\n` +
          `  right place, too small      ${stats.rejectedSize}\n` +
          `  right place, will not load  ${stats.rejectedUnreachable}\n` +
          `  failed                      ${stats.failed}\n` +
          `\nog:image channel\n` +
          `  pages opened                ${stats.ogPagesOpened}\n` +
          `  photographs stored          ${stats.ogStored}\n` +
          `  refused, robots.txt         ${stats.ogRefusedRobots}\n` +
          `  refused, coordinate >5 km   ${stats.ogRefusedGeo}\n` +
          `  refused, too small          ${stats.ogRefusedSize}\n` +
          `  refused, will not load      ${stats.ogRefusedUnreachable}\n` +
          `  refused, judged elsewhere   ${stats.ogRefusedModel}\n` +
          `  declined, no cloud judge    ${stats.ogNoJudge} outings\n` +
          `\nremove every one of them again with:\n` +
          `  photos:purge-unverified`,
      );
      break;
    }

    case "photos:hosts": {
      const dry = has("dry-run");
      console.log(
        dry
          ? "what one photograph per Gemeinde would look like"
          : "one photograph per Gemeinde, for the Termine nobody photographed",
      );
      const stats = await harvestHostPhotos(db, {
        force: has("force"),
        dryRun: dry,
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `\n${stats.stored} host photographs ${dry ? "would be stored" : "stored"} `
          + `of ${stats.considered} hosts considered\n`
          + `  already had one             ${stats.alreadyHeld}\n`
          + `  Commons answered nothing    ${stats.noHits}\n`
          + `  nothing named the place     ${stats.noNamedFile}\n`
          + `  named it, none licensable   ${stats.noLicensableFile}\n`
          + `  refused, coordinate >25 km  ${stats.vetoedByDistance} files\n`
          + `  named it, all of them far   ${stats.allTooFar}\n`
          + `  no coordinate of our own    ${stats.noHostCoordinate}\n`
          + `  failed                      ${stats.failed}\n`
          + `  upcoming Termine covered    ${stats.termineCovered}`,
      );
      break;
    }

    case "photos:purge-unverified": {
      const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      const rows = count("SELECT count(*) AS n FROM image WHERE rights = 'unverified'");
      const places = count("SELECT count(DISTINCT outing_id) AS n FROM image WHERE rights = 'unverified' AND outing_id IS NOT NULL");
      const events = count("SELECT count(DISTINCT event_id) AS n FROM image WHERE rights = 'unverified' AND event_id IS NOT NULL");
      const bare = count(
        `SELECT count(DISTINCT i.outing_id) AS n FROM image i
          WHERE i.rights = 'unverified' AND i.outing_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM image f WHERE f.outing_id = i.outing_id AND f.rights = 'free')`,
      );
      console.log(
        `unverified pictures: ${rows} rows on ${places} places and ${events} Termine\n` +
          `places left with no picture at all afterwards: ${bare}`,
      );
      if (!has("apply")) {
        console.log("\ncounted only; nothing changed. Run again with --apply to delete.");
        break;
      }
      const { settings, error } = backupSettingsFromEnv();
      if (error) console.error(error);
      if (settings.dir === null) throw new StageFailed("photos:purge-unverified: WASGEHT_BACKUP_DIR is not set; refusing to delete without a backup");
      const backup = await runBackup(db, { dir: settings.dir, keep: settings.keep });
      console.log(describeBackup(backup));
      if (!backup.ok) throw new StageFailed("photos:purge-unverified: the backup failed, nothing was deleted");
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM image WHERE rights = 'unverified'").run();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      const files = await pruneOrphans(db);
      console.log(`deleted ${rows} rows and ${files} files`);
      break;
    }

    case "photos:store": {
      console.log("fetching every picture once, so the phone stops asking strangers for them");
      const stats = await storePhotos(db, {
        force: has("force"),
        prune: has("prune"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        onProgress: (done, total) => {
          if (done % 25 === 0 || done === total) process.stdout.write(`  ${done}/${total}\r`);
        },
      });
      const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
      console.log(
        `\n${stats.stored} pictures stored of ${stats.considered} considered\n` +
          `  already had both widths     ${stats.alreadyStored}\n` +
          `  fetched                     ${stats.fetched}\n` +
          `  fetch failed                ${stats.fetchFailed}\n` +
          `  gave up, host throttling us ${stats.throttled}\n` +
          `  not a photograph            ${stats.notAnImage}\n` +
          `  refused, over 25 MB         ${stats.tooLarge}\n` +
          `  downloaded                  ${mb(stats.bytesIn)}\n` +
          `  written                     ${mb(stats.bytesOut)}` +
          (stats.bytesIn > 0
            ? ` (${Math.round((1 - stats.bytesOut / stats.bytesIn) * 100)}% smaller, two widths)`
            : "")
          + (has("prune") ? `\n  orphan files removed        ${stats.pruned}` : ""),
      );
      break;
    }

    case "photos:panoramax": {
      console.log("asking Panoramax for street-level pictures that face the place");
      const stats = await harvestPanoramaxPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `\n${stats.stored} photographs on ${stats.improved}/${stats.considered} outings\n` +
          `  nothing near the point    ${stats.noPicture}\n` +
          `  near, none passed         ${stats.noneAccepted}\n` +
          `\n  per picture refused:\n` +
          `  360° panorama             ${stats.rejectedPanorama}\n` +
          `  further than 30 m         ${stats.rejectedDistance}\n` +
          `  facing away               ${stats.rejectedHeading}\n` +
          `  licence not usable        ${stats.rejectedLicence}\n` +
          `  no named author           ${stats.rejectedAuthor}\n` +
          `  incomplete record         ${stats.rejectedIncomplete}\n` +
          `  refused by hand           ${stats.rejectedByHand}\n` +
          `  already had this one      ${stats.alreadyHeld}\n` +
          `  failed                    ${stats.failed}`,
      );
      break;
    }

    case "photos:mapillary": {
      console.log("asking Mapillary for street-level pictures that face the place");
      const stats = await harvestMapillaryPhotos(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      if (stats.skippedNoToken > 0) {
        console.log(`\nno MAPILLARY_ACCESS_TOKEN set: nothing asked, nothing written (${stats.skippedNoToken} outings waiting)`);
        break;
      }
      console.log(
        `\n${stats.stored} photographs on ${stats.improved}/${stats.considered} outings\n` +
          `  nothing near the point    ${stats.noCandidate}\n` +
          `  near, none passed         ${stats.noneAccepted}\n` +
          `  already full              ${stats.skippedFull}\n` +
          `\n  per picture refused:\n` +
          `  360° panorama             ${stats.rejectedPano}\n` +
          `  too far or too close      ${stats.rejectedDistance}\n` +
          `  facing away               ${stats.rejectedHeading}\n` +
          `  no named author           ${stats.rejectedAuthor}\n` +
          `  incomplete record         ${stats.rejectedIncomplete}\n` +
          `  already had this one      ${stats.alreadyHeld}\n` +
          `  failed                    ${stats.failed}`,
      );
      break;
    }

    case "photos:maps": {
      console.log("reading Google Maps for the cards every free source left blank");
      let stats;
      try {
        stats = await harvestMapsPhotos(db, {
          force: has("force"),
          ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
          ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
        });
      } catch (err) {
        // A missing browser, a refusal from Google and a tripwire that fired are all answers
        // rather than crashes: say what happened in one line instead of printing a stack
        // trace at somebody. Re-thrown as a StageFailed so a lane stops here too — the
        // caller is what prints it.
        if (err instanceof NoBrowserError || err instanceof RunStoppedError) {
          throw new StageFailed(err.message);
        }
        throw err;
      }
      console.log(
        `\n${stats.stored} unverified photographs across ${stats.considered} outings\n` +
          `  name identifies nothing     ${stats.skippedNoName}\n` +
          `  no municipality known       ${stats.skippedNoMunicipality}\n` +
          `  never landed on a place     ${stats.noPlace}\n` +
          `  landed somewhere else       ${stats.rejectedDistance}\n` +
          `  near enough, wrong name     ${stats.rejectedName}\n` +
          `  right place, no photograph  ${stats.noPhoto}\n` +
          `  already had this one        ${stats.alreadyHeld}\n` +
          `  failed                      ${stats.failed}\n` +
          `\nremove every one of them again with:\n` +
          `  photos:purge-unverified`,
      );
      break;
    }

    case "photos:licences": {
      console.log("resolving licence and author for photographs harvested before this existed");
      const stats = await backfillPhotoLicences(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `\n${stats.updated}/${stats.considered} photographs now carry a licence and author\n` +
          `  dropped, licence unusable  ${stats.deletedNoLicence}\n` +
          `  dropped, no named author   ${stats.deletedNoAuthor}\n` +
          `  dropped, file gone         ${stats.deletedMissing}\n` +
          `  dropped, not a free source ${stats.deletedNotFree}\n` +
          `  left alone, unresolvable   ${stats.unresolved}`,
      );
      break;
    }

    case "photos:repair": {
      const apply = has("delete");
      console.log(
        apply
          ? "deleting the photographs clustering promoted without a host rule or a name gate"
          : "photographs clustering promoted without a host rule or a name gate (dry run)",
      );
      const { stats, doomed } = repairClusterPhotos(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.id).padStart(5)}  ${d.outing.slice(0, 34).padEnd(34)} ` +
            `${d.reason.padEnd(25)} ${d.onlyPicture ? "ONLY PICTURE  " : "              "}` +
            d.found.slice(0, 70),
        );
      }
      console.log(
        `\n${doomed.length}/${stats.considered} promoted photographs removed` +
          `${apply ? "" : " (nothing deleted — re-run with --delete)"}\n` +
          `  not on a Wikimedia server  ${stats.deletedForeignHost}\n` +
          `  names somewhere else       ${stats.deletedWrongPlace}\n` +
          `  left in place              ${stats.kept}\n` +
          `\ncoverage cost: ${stats.outingsEmptied} outings left with no photograph at all, ` +
          `of which ${stats.publishedEmptied} are PUBLISHED — the rest are candidates the ` +
          `family is never shown.\n` +
          `${doomed.filter((d) => d.onlyPicture).length} of the rows were an outing's only one.` +
          `\n\nRead the count above as rows this rule cannot vouch for, not as wrong ` +
          `photographs found:\nabout a quarter of them are the right picture under another ` +
          `name and cannot be proved so.`,
      );
      break;
    }

    case "photos:dedupe": {
      const apply = has("delete");
      console.log(
        apply
          ? "removing the second copy of photographs stored twice on one outing"
          : "photographs stored twice on one outing (dry run)",
      );
      const { stats, doomed } = dedupeOutingPhotos(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.id).padStart(5)}  ${d.outing.slice(0, 34).padEnd(34)} ` +
            `keeping ${String(d.keptId).padStart(5)}  ${d.title.slice(0, 60)}`,
        );
      }
      console.log(
        `
${stats.surplus} duplicate rows across ${stats.groups} files on ` +
          `${stats.outings} outings` +
          `${apply ? " removed" : " (nothing deleted - re-run with --delete)"}
` +
          `  left alone, no single credited copy  ${stats.skippedAmbiguous}
` +
          `
coverage cost: ${stats.outingsEmptied} outings left with no photograph ` +
          `(must be 0 - every duplicate group keeps one row)`,
      );
      break;
    }

    case "wikipedia:repair": {
      const apply = has("delete");
      console.log(
        apply
          ? "undoing the photographs and summaries wikipedia:geo run 85 wrote"
          : "what wikipedia:geo run 85 wrote that its fixed gates would refuse (dry run)",
      );
      const { stats, photos, summaries } = repairWikipediaRun(db, { apply });
      for (const p of photos) {
        console.log(
          `  ${String(p.id).padStart(5)}  ${p.outing.slice(0, 30).padEnd(30)} ` +
            `${p.reason.padEnd(23)} ${p.onlyPicture ? "ONLY PICTURE  " : "              "}` +
            p.file.slice(0, 58),
        );
      }
      for (const s of summaries) {
        console.log(
          `  summary ${String(s.outingId).padStart(5)}  ${s.outing.slice(0, 30).padEnd(30)} ` +
            `<- ${s.article}: ${s.head.slice(0, 44)}` +
            (s.photosRemoved > 0 ? `  (+${s.photosRemoved} photos)` : ""),
        );
      }
      console.log(
        `
${photos.length} photographs + ${summaries.length} summaries` +
          `${apply ? " removed" : " (nothing changed - re-run with --delete)"}
` +
          `  cartography or heraldry   ${stats.refusedNotAPhotograph}
` +
          `  names somewhere else      ${stats.refusedNameGate}
` +
          `  from the wrong article    ${stats.refusedWrongArticle}
` +
          `  kept by the fixed gate    ${stats.keptByFixedGate}
` +
          `  not from this stage       ${stats.notFromThisStage}
` +
          `  article not in the cache  ${stats.articleNotCached}
` +
          `  of ${stats.rowsInWindow} rows in the run window
` +
          `
${stats.wrongArticles} outings took an article that was not about them; ` +
          `${stats.summariesCleared} still had its summary to clear
` +
          `
coverage cost: ${stats.outingsEmptied} outings left with no photograph, ` +
          `${stats.publishedEmptied} of them published`,
      );
      break;
    }

    case "summaries:repair": {
      const apply = has("delete");
      console.log(
        apply
          ? "clearing summaries that describe a settlement the outing is not"
          : "summaries that describe a settlement the outing is not (dry run)",
      );
      const { stats, doomed } = clearSettlementSummaries(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.outingId).padStart(5)}  ${d.status.padEnd(9)} ` +
            `${d.outing.slice(0, 34).padEnd(34)} ${d.head.slice(0, 58)}`,
        );
      }
      console.log(
        `
${doomed.length} summaries` +
          `${apply ? " cleared" : " (nothing changed - re-run with --delete)"}
` +
          `  declared a settlement     ${stats.declaresSettlement}
` +
          `  of those, its own article ${stats.keptItsOwnArticle} (kept)
` +
          `  harvested summaries seen  ${stats.considered}
` +
          `
source_ref is left alone: every one names the outing's OWN article, so the
` +
          `reference is correct evidence even though the stored text was not.`,
      );
      break;
    }

    case "summaries:junk": {
      const apply = has("delete");
      console.log(
        apply
          ? "clearing summaries that are not a description of this place"
          : "summaries that are not a description of this place (dry run)",
      );
      const { stats, doomed } = clearJunkSummaries(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.outingId).padStart(5)}  ${d.status.padEnd(9)} ` +
            `${d.outing.slice(0, 28).padEnd(28)} ${d.reason.padEnd(38)} ${d.head.slice(0, 46)}`,
        );
      }
      console.log(
        `
${doomed.length} summaries` +
          `${apply ? " cleared" : " (nothing changed - re-run with --delete)"}
` +
          `  an identifier, not a description   ${stats.identifier}
` +
          `  describes a place in another state ${stats.wrongState}
` +
          `  harvested summaries seen           ${stats.considered}
` +
          `
source_ref is left alone by both rules: rule one's article is usually the outing's
` +
          `own stub, and rule two's is a true statement about a Wikidata item whose
` +
          `COORDINATE is wrong rather than whose text is.`,
      );
      break;
    }

    case "summaries:article": {
      const apply = has("delete");
      console.log(
        apply
          ? "clearing summaries that are the text of an article about somewhere else"
          : "summaries that are the text of an article about somewhere else (dry run)",
      );
      const { stats, doomed } = clearWrongArticleSummaries(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.outingId).padStart(5)}  ${d.status.padEnd(9)} ` +
            `${d.outing.slice(0, 30).padEnd(30)} <- ${d.article.slice(0, 30).padEnd(30)} ` +
            `${d.head.slice(0, 44)}`,
        );
      }
      console.log(
        `\n${apply ? stats.cleared : doomed.length} summaries` +
          `${apply ? " cleared" : " (nothing changed - re-run with --delete)"}\n` +
          `  traced to one of the outing's own articles ${stats.articleIdentified}\n` +
          `  a person answered the field first, kept    ${stats.keptHumanAnswered}\n` +
          `  harvested summaries seen                   ${stats.considered}\n` +
          `\nOnly a contradiction condemns: an article the gate cannot judge is kept, and the\n` +
          `reference to the wrong article goes with the text while the outing's others stay,\n` +
          `so the next summarise run can put a right summary back.`,
      );
      break;
    }

    case "geocode": {
      console.log("reverse-geocoding outings via Nominatim (1 req/s, cached for a year)");
      const stats = await geocodeOutings(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.geocoded}/${stats.considered} geocoded, ` +
          `${stats.noResult} without a settlement, ${stats.failed} failed`,
      );
      break;
    }

    case "events:detail": {
      console.log("reading event detail pages for a picture (cached for a week)");
      const stats = await fetchEventDetails(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.stored} pictures stored on ${stats.events} events ` +
          `(${stats.fetched} pages read, ${stats.refusedRobots} refused by robots.txt, ` +
          `${stats.failed} failed, ${stats.candidates} distinct images seen)`,
      );
      console.log(
        `declined: ${stats.rejectedTemplatePath} in the CMS's own asset directory, ` +
          `${stats.rejectedPlaceholderName} a placeholder filename, ` +
          `${stats.rejectedNotPhoto} not a photograph, ` +
          `${stats.rejectedNotAPicture} a form or a QR code, ` +
          `${stats.rejectedShared} shared by too many events, ${stats.alreadyHad} already had one`,
      );
      console.log(
        `\n${stats.descFilled} descriptions written on ${stats.descEvents} events without one ` +
          `(${stats.descCandidates} blocks read, ${stats.descBlank} pages described nothing, ` +
          `${stats.descTrimmed} trimmed of their own date)`,
      );
      // Printed by rule, because "204 refused" and "the extractor is broken" look identical
      // otherwise. `no_model` separate from `model_no`: a missing key is not a judgement.
      const g = stats.gate;
      console.log(
        `blocks: ${g.prose + g.model_yes} accepted (${g.model_yes} of them by the model), ` +
          `refused ${g.field_echo} a field echo, ${g.contact_block} an address block, ` +
          `${g.template_token} template markup, ${g.calendar_furniture} calendar furniture, ` +
          `${g.disclaimer} a disclaimer, ${g.submission_instructions} submission instructions, ` +
          `${g.link_stub} a bare link, ${g.too_short + g.empty} too short, ` +
          `${g.model_no} read and rejected, ${g.no_model} unjudged with no model available`,
      );
      break;
    }

    case "kommone:categories": {
      console.log("reading the komm.ONE category labels as evidence");
      const stats = await applyKommoneCategories(db, {
        force: has("force"),
        dryRun: has("dry-run"),
      });
      console.log(
        `${stats.joined} events joined, ${stats.already_decided} already decided, ` +
          `${stats.no_categories} carry no category at all`,
      );
      console.log(
        `${stats.accepted} accepted, ${stats.refused} refused, ` +
          `${stats.undecided} left undecided because silence is not a statement, ` +
          `${stats.audiences} audience strings written`,
      );
      break;
    }

    case "press:photos": {
      console.log("reading press-image pages that state a grant and a per-image credit");
      const stats = await runPressPhotos(db, { force: has("force") });
      console.log(
        `${stats.sources} pages, ${stats.blocks} blocks, ${stats.paired} paired to a credit, ` +
          `${stats.refused} refused`,
      );
      console.log(
        `stored ${stats.stored} on outings and ${stats.hostStored} on organisers ` +
          `(${stats.alreadyHeld} already held, ${stats.cappedOut} over the per-outing cap, ` +
          `${stats.grantGone} pages no longer state a grant)`,
      );
      break;
    }

    case "events:hosts": {
      const stats = assignEventHosts(db, {
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `${stats.written} of ${stats.seen} events had their host key written, ` +
          `${stats.hosts} distinct hosts, ${stats.unplaced} unplaceable`,
      );
      break;
    }

    case "kommone:detail": {
      console.log("reading the komm.ONE portals behind four town calendars (cached for a day)");
      const stats = await fetchKommoneDetails(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `${stats.portals} portals answered, ${stats.records} records, ` +
          `${stats.joined} joined to our events (${stats.refused_title} refused on a title mismatch)`,
      );
      console.log(
        `filled: ${stats.organizers} organisers, ${stats.urls} links, ` +
          `${stats.images} pictures, ${stats.coords} venue coordinates`,
      );
      const declined = Object.entries(stats.declined).map(([k, v]) => `${v} ${k}`).join(", ");
      console.log(`declined: ${declined || "nothing"}`);
      break;
    }

    case "events:geocode": {
      console.log("geocoding event venue addresses via Nominatim (1 req/s, cached for a year)");
      const stats = await geocodeEventVenues(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.located}/${stats.addressable} venues located ` +
          `(${stats.venues} seen), ${stats.events} events moved, ${stats.rerouted} re-routed`,
      );
      console.log(
        `declined: ${stats.skippedNoAddress} no street address, ${stats.noResult} not found, ` +
          `${stats.rejectedPostcode} wrong postcode, ` +
          `${stats.rejectedNoHouseNumber} no house number, ` +
          `${stats.rejectedDisagreed} results disagreed, ` +
          `${stats.rejectedFarFromTown} too far from town, ${stats.failed} failed`,
      );
      break;
    }

    case "publish": {
      const stats = publishCandidates(db, {
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
        includeLookAtOnly: has("include-look-at-only"),
      });
      console.log(
        `published ${stats.published}, retired ${stats.retired} back to candidate, ` +
          `${stats.heldBack} still candidates
` +
          `  of those, ${stats.heldBackForNoSummary} clear every gate but the summary — ` +
          `they are routed, named and within the hour, and nothing describes them.`,
      );
      break;
    }

    case "summarise": {
      const dry = has("dry-run");
      console.log(
        dry
          ? "DRY RUN — which article each outing would be described by; nothing is written"
          : "summarising from Wikipedia extracts (local compression via Ollama)",
      );
      const stats = await summariseOutings(db, {
        force: has("force"),
        dryRun: dry,
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      console.log(
        `
${stats.fromWikipedia}/${stats.considered} ${dry ? "would be summarised" : "summarised"} ` +
          `from Wikipedia, ${stats.compressedLocally} compressed locally, ` +
          `${stats.noSourceText} left null (no source text), ${stats.failed} failed
` +
          `  chose a lower-ranked article because the name agreed  ${stats.reorderedByName}
` +
          `  refused: every article named somewhere else           ${stats.rejectedName}
` +
          `  refused: the article describes the settlement         ${stats.describesSettlement}`,
      );
      break;
    }

    /**
     * Qualify a name the corpus itself proves ambiguous, e.g. `Grabhügel (Neustetten)`.
     *
     * DRY BY DEFAULT. This rewrites a column the family reads, so seeing the list before
     * writing it is the normal way to run it and `--apply` is the deliberate second step.
     */
    case "names:qualify": {
      const apply = has("apply");
      console.log(apply
        ? "qualifying ambiguous outing names with their municipality"
        : "DRY RUN — showing what would be renamed; pass --apply to write");
      const { stats, renamed } = qualifyOutingNames(db, { apply });
      for (const r of renamed.slice(0, Number(flag("show") ?? 20))) {
        console.log(`  ${r.from}  ->  ${r.to}   [${r.status}, ${r.namesakes} namesakes]`);
      }
      if (renamed.length > Number(flag("show") ?? 20)) {
        console.log(`  ... and ${renamed.length - Number(flag("show") ?? 20)} more`);
      }
      const why = Object.entries(stats.declined)
        .filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ");
      console.log([
        "",
        `${stats.renamed}/${stats.ambiguous} ambiguous renamed `
          + `(${stats.renamedPublished} published) of ${stats.considered} considered`,
        `declined: ${why || "none"}`,
        `still sharing a name after this: ${stats.stillSharingAName} `
          + "(same name AND same municipality — duplicate outings, a clustering defect)",
        ...(apply ? [] : ["", "nothing written. re-run with --apply"]),
      ].join("\n"));
      break;
    }

    case "names:english": {
      const apply = has("apply");
      console.log(apply
        ? "putting the English cards back into German"
        : "DRY RUN \u2014 showing what would change; pass --apply to write");
      const { stats, rows, declined } = repairEnglishNames(db, { apply });
      for (const r of rows) {
        if (r.to !== null) console.log(`  ${r.from}  ->  ${r.to}   [${r.status}]`);
        if (r.summaryDropped !== null) {
          console.log(`      summary cleared: ${r.summaryDropped.slice(0, 90)}`);
        }
        if (r.needsAHumanEye !== null) console.log(`      LOOK AT THIS ONE: ${r.needsAHumanEye}`);
      }
      for (const d of declined) console.log(`  LEFT ALONE  ${d.name} \u2014 ${d.because}`);
      console.log([
        "",
        `${stats.renamed} renamed (${stats.renamedPublished} published), `
          + `${stats.summariesDropped} English summaries cleared, ${stats.declined} declined`,
        "A summary is cleared, never translated: NULL is the correct value (ADR 0002).",
        ...(apply ? [] : ["", "nothing written. re-run with --apply"]),
      ].join("\n"));
      break;
    }

    /**
     * Retire the vanished castles that have nothing at all, and only those.
     *
     * The interesting half of this command is what it KEEPS: 97 published summaries say
     * `abgegangen` and a walk to a hilltop where a castle stood is a real afternoon. See
     * `vanished-repair.ts` for the 42% false-condemn rate that killed the looser rule.
     */
    case "vanished:retire": {
      const apply = has("apply");
      const show = Number(flag("show") ?? 12);
      console.log(apply
        ? "rejecting the vanished cards that have nothing on the ground and nothing nearby"
        : "DRY RUN \u2014 showing what would be rejected; pass --apply to write");
      const { stats, doomed, spared } = retireVanishedEmpty(db, { apply });
      for (const d of doomed) {
        console.log(
          `  ${String(d.outingId).padStart(5)}  ${d.status.padEnd(9)} `
            + `end ${String(d.endorsement).padStart(2)}  `
            + `${String(d.driveMinutes ?? "-").padStart(3)}min  ${d.name}`,
        );
        console.log(`         ${d.summary.slice(0, 110)}`);
      }
      const keptByEvidence = spared.filter((s) => s.because === "names something on the ground");
      for (const s of spared.slice(0, show)) {
        console.log(`  KEPT  ${s.name.slice(0, 40).padEnd(40)} ${s.because} \u2014 ${s.evidence}`);
      }
      if (spared.length > show) {
        console.log(`  ... and ${spared.length - show} more kept`);
      }
      console.log([
        "",
        `${doomed.length} rejected of ${stats.saysGone} whose summary says the thing is gone`,
        `  published or stale  ${stats.publishedRetired}`,
        `  candidates          ${stats.candidatesRetired}`,
        `  left to the family  ${stats.humanProtected}`,
        ...(stats.rejectedWithoutAKey > 0
          ? [`  rejected with NO exclusion key (no anchor POI)  ${stats.rejectedWithoutAKey}`]
          : []),
        `${stats.namesNothing} of ${stats.saysGone} name nothing on the ground; `
          + `${keptByEvidence.length} are kept because they do`,
        "The exclusion is soft: one bench, one photograph or one register record and the row",
        "can be reopened. Nothing is deleted.",
        ...(apply ? [] : ["", "nothing written. re-run with --apply"]),
      ].join("\n"));
      break;
    }

    /**
     * Copy a route relation's stated length onto the outing that IS that route.
     *
     * The distance is asserted by the relation, so it is checked against the route that was
     * actually mapped before it is believed: the members must form one connected, closed
     * piece and trace 0.90-1.15 of the stated figure. See `route-link.ts` for the
     * counter-examples that rule out reading OSM's `roundtrip` tag instead.
     */
    case "route-link": {
      console.log("linking outings to their OSM route relation, checking stated distances against geometry");
      const stats = await linkRouteRelations(db, {
        force: has("force"),
        ...(flag("max-metres") ? { maxMetres: Number(flag("max-metres")) } : {}),
      });
      console.log([
        "",
        `${stats.walkKmWritten} walk_km written, ${stats.linked} relations newly linked`,
        `matched ${stats.nameMatched} outings of ${stats.relations} relations; `
          + `geometry fetched for ${stats.geometryFetched}`,
        `declined: ${stats.noDistance} state no distance, ${stats.notClosed} do not close, `
          + `${stats.lengthDisagrees} disagree with their own tag, ${stats.ambiguous} ambiguous, `
          + `${stats.notOnFoot} not on foot, ${stats.unparseable} unparseable`,
        `held: ${stats.humanHeld} human, ${stats.alreadyAnswered} already answered, `
          + `${stats.geometryUnavailable} geometry unavailable (re-asked next run), `
          + `${stats.retracted} retracted`,
      ].join("\n"));
      break;
    }

    case "denkmal": {
      console.log("asking the Denkmalpflege WMS what stands on each outing's coordinate");
      const stats = await harvestHeritageText(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `
${stats.summaries}/${stats.considered} summaries from the monument register ` +
          `(${stats.compressedLocally} compressed locally)\n` +
          `  no record on the spot    ${stats.noRecord}\n` +
          `  polygon is a district    ${stats.rejectedArea}\n` +
          `  a name or an inventory   ${stats.rejectedLength}\n` +
          `  too long to fit a card   ${stats.tooLongToStore}\n` +
          `  failed                   ${stats.failed}`,
      );
      break;
    }

    case "denkmal:vanished": {
      const apply = has("apply");
      // `--reject <outingId> --why "..."` strikes out one compression the dry run printed.
      //
      // The dry run prints every compression in full so a person can read what would be
      // written, and this is how that review says no. It exists because the grounding rule
      // cannot: that rule catches an invented noun and an invented number, and the fault a
      // reader catches is a compression where every word came from the record and the meaning
      // still moved. The veto is addressed by the outing id the reader has in front of them,
      // so the pass is re-run dry to find that outing's record and hash it.
      const rejectId = flag("reject") === undefined ? null : Number(flag("reject"));
      if (rejectId !== null) {
        const why = flag("why");
        if (!Number.isInteger(rejectId)) {
          console.error(`--reject takes an outing id, not ${JSON.stringify(flag("reject"))}`);
          process.exitCode = 1;
          break;
        }
        if (why === undefined || why.trim() === "") {
          console.error('--reject needs --why "the reason this compression is wrong"');
          process.exitCode = 1;
          break;
        }
        const { replacements } = await replaceVanishedStubs(db);
        const target = replacements.find((r) => r.outingId === rejectId);
        if (target === undefined || target.compressedBy === null) {
          console.error(
            `outing ${rejectId} has no cached compression in this pass - run the dry run ` +
              `first and reject an id it printed as [shortened by ...]`,
          );
          process.exitCode = 1;
          break;
        }
        const struck = rejectCompression(db, target.record, why);
        console.log(
          struck === null
            ? `nothing cached for outing ${rejectId}`
            : `struck out the compression for ${rejectId} ${target.outing}\n` +
              `  was going to write: ${struck.output}\n` +
              `  because: ${why}\n` +
              `The card keeps its Wikipedia stub, and because the rejection is stored rather\n` +
              `than deleted, no later run asks a model about that record again.`,
        );
        break;
      }
      console.log(
        apply
          ? "replacing contentless vanished-castle stubs with the register's own record"
          : "vanished-castle stubs the register can describe better (dry run)",
      );
      const { stats, replacements, kept } = await replaceVanishedStubs(db, {
        apply,
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      for (const r of replacements) {
        const how = r.compressedBy === null ? "" : `  [shortened by ${r.compressedBy}]`;
        console.log(`\n  ${r.outingId}  ${r.outing}  (${r.service}, ${r.areaHa} ha)${how}`);
        console.log(`    was: ${r.before}`);
        console.log(`    now: ${r.after}`);
        // Both halves of a shortening, in full. A compression is the one thing here a model
        // touched, so it is printed beside the register's own words rather than summarised:
        // reading the pair is the only way to see that nothing was invented.
        if (r.compressedBy !== null) console.log(`   from: ${r.record}`);
      }
      // The refusals, not only their totals. This is a curation pass, and the rule most worth
      // being able to check by eye is the one that DECLINES: a stub swapped for a worse stub
      // is the regression this whole command exists to avoid.
      if (kept.length > 0) console.log(`\n  asked and kept anyway:`);
      for (const k of kept) {
        console.log(
          `  ${String(k.outingId).padStart(5)}  ${k.outing.slice(0, 32).padEnd(32)} ` +
            `${k.reason.padEnd(31)} ${(k.record ?? "").replace(/\s+/g, " ").slice(0, 70)}`,
        );
      }
      console.log(
        `\n${stats.replaced} summaries` +
          `${apply ? " replaced" : " (nothing changed - re-run with --apply)"}\n` +
          `  vanished-place stubs seen        ${stats.stubs}\n` +
          `  says something already (kept)    ${stats.substantive}\n` +
          `  contentless (eligible)           ${stats.contentless}\n` +
          `  asked                            ${stats.queried}\n` +
          `  no record on the spot            ${stats.noRecord}\n` +
          `  polygon is a district            ${stats.rejectedArea}\n` +
          `  a name or an inventory           ${stats.rejectedLength}\n` +
          `  record says the remains are gone ${stats.saysRemainsAreGone}\n` +
          `  record describes no remains      ${stats.describesNoRemains}\n` +
          `  too long to fit a card           ${stats.tooLongToStore}\n` +
          `    no cached compression          ${stats.notCached}\n` +
          `    compression added words        ${stats.compressionUngrounded}\n` +
          `    compression dropped the ground ${stats.compressionDroppedRemains}\n` +
          `    rejected by hand               ${stats.compressionRejected}\n` +
          `  shortened to fit                 ${stats.compressed}` +
          ` (${stats.compressionsFromCache} from cache)\n` +
          `  failed                           ${stats.failed}\n` +
          `\nThe replaced Wikipedia sentence is stored verbatim on the new source_ref, so\n` +
          `every swap can be read back and undone from the row itself.\n` +
          `Shortenings are cached by content: --apply writes the text the dry run printed and\n` +
          `never asks a model, so run the dry run first or every over-long record is skipped.`,
      );
      break;
    }

    case "towers": {
      console.log("reading the Albverein's own pages for its lookout towers");
      const stats = await harvestTowerFacts(db, {
        force: has("force"),
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      console.log(
        `
${stats.matched}/${stats.towers} towers matched an outing within the drive limit\n` +
          `  no outing within 300 m   ${stats.noOuting}\n` +
          `  beyond the drive limit   ${stats.beyondDrive}\n` +
          `  no coordinates on page   ${stats.noCoordinates}\n` +
          `  failed                   ${stats.failed}\n` +
          `\n${stats.tagged} feature tags added, ${stats.parkingNotes} parking notes added`,
      );
      break;
    }

    case "index": {
      console.log("embedding outings locally for semantic search");
      const stats = await buildIndex(db, {
        force: has("force"),
        ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      });
      if (stats.considered === 0) {
        console.log("Ollama is not reachable - search will fall back to name matching");
      } else {
        console.log(
          `
${stats.embedded} embedded, ${stats.unchanged} already current, ` +
            `${stats.failed} failed (of ${stats.considered})`,
        );
      }
      break;
    }

    case "coverage": {
      const rows = coverage(db, {
        ...(flag("max-drive") ? { maxDriveMinutes: Number(flag("max-drive")) } : {}),
      });
      const total = rows[0]?.total ?? 0;
      console.log(`coverage across ${total} published outings within an hour
`);
      let surface = "";
      for (const r of rows) {
        if (r.surface !== surface) {
          surface = r.surface;
          console.log(`  ${surface}`);
        }
        const bar = "#".repeat(Math.round(r.pct / 5)).padEnd(20, ".");
        console.log(
          `    ${r.field.padEnd(18)} ${bar} ${String(r.pct).padStart(3)}%  ` +
            `${String(r.have).padStart(4)}/${r.total}` +
            (r.note ? `   ${r.note}` : ""),
        );
      }
      break;
    }

    case "stats": {
      const poi = db
        .prepare(
          `SELECT kind, is_anchor, count(*) n FROM poi
            GROUP BY kind, is_anchor ORDER BY n DESC`,
        )
        .all() as Array<{ kind: string; is_anchor: number; n: number }>;
      const total = poi.reduce((a, r) => a + r.n, 0);
      const anchors = poi.filter((r) => r.is_anchor === 1).reduce((a, r) => a + r.n, 0);

      console.log(`${total} POIs, ${anchors} anchors\n`);
      for (const r of poi) {
        console.log(
          `  ${r.kind.padEnd(16)} ${String(r.n).padStart(6)}  ${r.is_anchor ? "anchor" : ""}`,
        );
      }
      break;
    }

    /**
     * The corpus, into the running deployment.
     *
     * The seed archive can only ever fill an EMPTY volume, because overwriting a used one would
     * destroy the visit history. That made a deployment a one-shot: everything the pipeline
     * found afterwards stayed on this laptop. This is the other channel — content out, nothing
     * in — and `src/sync/tables.ts` is where the line between the two is drawn.
     */
    case "push": {
      const to = flag("to") ?? process.env["WASGEHT_SYNC_URL"];
      const token = flag("token") ?? process.env["WASGEHT_SYNC_TOKEN"];
      if (!to) {
        console.log("push needs --to https://… or WASGEHT_SYNC_URL");
        process.exitCode = 1;
        break;
      }
      if (!token) {
        // Never a default and never a prompt: a token typed at a prompt is a token that ends up
        // in a shell history, and one invented here would be one that works.
        console.log(
          "push needs --token … or WASGEHT_SYNC_TOKEN — the same long random string the "
            + "deployment was started with.",
        );
        process.exitCode = 1;
        break;
      }

      const only = flag("only")?.split(",").filter(Boolean);
      console.log(`pushing the corpus to ${to}\n`);
      try {
        const report = await pushCorpus({
          to,
          token,
          db,
          ...(only ? { only } : {}),
          media: !has("no-media"),
          prune: !has("no-prune"),
          forcePrune: has("force-prune"),
        });
        const sent = report.tables.reduce((a, t) => a + t.sent, 0);
        const removed = report.tables.reduce((a, t) => a + t.removed, 0);
        console.log(
          `\n${sent} rows sent, ${removed} removed or retired; `
            + `${report.media.uploaded} pictures uploaded `
            + `(${(report.media.bytes / 1e6).toFixed(1)} MB), ${report.media.removed} deleted`,
        );
      } catch (err) {
        // The push reports its own failures in sentences aimed at the person at the keyboard —
        // a 404 means the endpoint is off, a 409 means a removal wants confirming. A stack trace
        // on top would bury the one line that says what to do.
        console.log(`\npush failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
      break;
    }

    default:
      console.log(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

await main();
