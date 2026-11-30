-- A message from a Room's contact is queued once per run that hands it over:
-- the key names the inbound deliveries the run answers, so a run replayed after
-- a crash finds its message already queued instead of queuing it again. Null for
-- every other event, and for a message whose ingress keeps no delivery ids.
-- A nullable column without a default is a catalog change: no rewrite.
ALTER TABLE "event_backlog" ADD COLUMN IF NOT EXISTS "dedupe_key" text;
