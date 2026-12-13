-- 0018_weather — one cache table for the Deutscher Wetterdienst readings behind /api/weather.
--
-- The source is Bright Sky (brightsky.dev), a keyless MIT-licensed API over DWD open data.
-- Two calls answer the header: `current_weather` for the observation and `weather` for the
-- hourly rows of the Berlin calendar day.
--
-- WHY NOT `fetch_cache`. That table exists and is the wrong shape for this in three ways, and
-- all three matter here. Its TTL is thirty days, because upstream facts move slowly and a
-- forecast does not. `cachedFetch` retries with an exponential back-off measured in tens of
-- seconds, which is fine for a pipeline stage running for three hours and absurd on the path
-- a phone waits on when the app is opened. And when the upstream is finally unreachable it
-- THROWS, whereas the one behaviour this feature exists to have is to keep rendering the last
-- reading, plainly labelled as old, when the house is offline.
--
-- KEYED BY KIND AND COORDINATE, not by URL. Two rows in steady state — one observation, one
-- forecast, for the household's home coordinate rounded to three decimals (~110 m, far finer
-- than the 5 km to the nearest station). A URL key would make every request for a slightly
-- different day a new row and the table would grow without anyone deciding it should.
--
-- ONLY A PAYLOAD THAT PARSED IS EVER WRITTEN TO `body`. A 500, a timeout or a truncated
-- response records itself in `last_error`/`last_error_at` and leaves `body` alone, because
-- overwriting a good reading with the news that the network is down would destroy the only
-- thing worth keeping. The consequence is deliberate: a failure with no cached row writes no
-- row at all, and the endpoint answers with nulls and a reason rather than a reading. There
-- is no third state in which this app invents weather (ADR 0002).
CREATE TABLE weather_cache (
  -- 'current' (the observation) or 'forecast' (the hourly rows).
  kind          TEXT    NOT NULL,
  -- 'lat,lon' rounded to three decimals, so the key cannot drift with float formatting.
  coord         TEXT    NOT NULL,
  -- When the payload in `body` was retrieved. This is what decides freshness and what the
  -- API reports as `fetched_at`, so a stale reading can be labelled with its real age.
  fetched_at    TEXT    NOT NULL,
  -- The HTTP status that produced `body`. Always 200 today; recorded rather than assumed so
  -- a future partial-content case has somewhere honest to live.
  status        INTEGER NOT NULL,
  -- The upstream JSON, verbatim. Parsed on read rather than on write: keeping the response
  -- exactly as it arrived means a change in how we derive from it costs no re-fetch, and a
  -- surprising card can be explained from the bytes the source actually sent.
  body          TEXT    NOT NULL,
  -- The most recent attempt that did NOT produce a payload, and when. Null once a fetch
  -- succeeds again. This is how "Bright Sky has been unreachable since 09:14" is answerable
  -- without a second table and without touching the good reading.
  last_error    TEXT,
  last_error_at TEXT,
  PRIMARY KEY (kind, coord)
);
