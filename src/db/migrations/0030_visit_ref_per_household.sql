-- 0030_visit_ref_per_household — a visit's `client_ref` is unique per household and writer.
--
-- 0023 made it unique per writer, which was the same thing while every account was its own
-- household. Since 0028 a member can leave: a tap replayed afterwards would find the visit left
-- in the OLD household, count as a duplicate, and record nothing in the new one. `addVisit`
-- checks by (household_id, user_id, client_ref) now, and the index says the same.
DROP INDEX visit_client_ref_uq;
CREATE UNIQUE INDEX visit_client_ref_uq ON visit (household_id, user_id, client_ref) WHERE client_ref IS NOT NULL;
