-- 0034_poi_last_seen — `/api/meta` states how old the places are, which is `MAX(poi.last_seen_at)`.
-- Every app start asks it, and without this it reads the whole of `poi`, tags and all.

CREATE INDEX poi_last_seen ON poi (last_seen_at);
