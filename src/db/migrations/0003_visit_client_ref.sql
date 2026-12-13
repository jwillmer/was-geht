-- Idempotency for visit logging.
--
-- The family logs a visit from a phone, standing in a wood, on whatever signal is left.
-- A request that times out after the insert but before the response looks identical to one
-- that never arrived, and the natural reaction is to tap again. Without a client-supplied
-- reference that second tap becomes a second visit, which quietly corrupts the one table in
-- the system that cannot be re-harvested.
--
-- NULL is allowed and is not deduplicated: a caller that supplies no reference (the MCP
-- server, a script) is stating it does not need the guarantee, and two genuine visits on the
-- same day are a real thing.
ALTER TABLE visit ADD COLUMN client_ref TEXT;

CREATE UNIQUE INDEX visit_client_ref_uq ON visit (client_ref) WHERE client_ref IS NOT NULL;
