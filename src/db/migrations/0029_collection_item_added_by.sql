-- 0029_collection_item_added_by — which member put a place on a list.
--
-- A list is the household's (0028), and every other shared row names its writer in `user_id`,
-- shown to the other members as "von Anna". `collection_item` is scoped through its list and
-- never had a user column, so a list entry could only say how it came (`via`, 0026), not who.
-- `added_by` closes that gap. NULL is "not known": every existing entry stays NULL rather than
-- being guessed from the list's creator. An account that is deleted leaves its entries behind,
-- unattributed, as `interaction.device_id` does for a removed device. Additive only.
ALTER TABLE collection_item ADD COLUMN added_by INTEGER REFERENCES app_user(id) ON DELETE SET NULL;
