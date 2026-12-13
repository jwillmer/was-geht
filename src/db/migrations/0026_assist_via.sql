-- 0026_assist_via — which writes came from the household's voice assistant.
--
-- `WASGEHT_ASSIST_TOKEN` lets the assistant record a visit, mark a favourite and snooze a place
-- as the household (src/api/assist.ts). Those rows land in the household's own tables, next to
-- what the family tapped on a phone, and a misheard place name has to be findable afterwards.
--
-- A visit needs no column: the assistant's visits carry `client_ref = 'assist:<outing>:<day>'`,
-- which is also what makes "we were at X" said twice one visit rather than two. A favourite
-- (`collection_item`) and a snooze have no such field, so each gains `via`: NULL is the app,
-- 'assist' is the assistant. Additive only; every existing row is the app's and stays NULL.
ALTER TABLE collection_item ADD COLUMN via TEXT;
ALTER TABLE snooze ADD COLUMN via TEXT;
