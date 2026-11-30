-- One row per key and Room. Built concurrently, outside a transaction: the table
-- takes writes on every Room event. Partial, since most events carry no key.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "uq_event_backlog_dedupe_key" ON "event_backlog" ("instance_id","dedupe_key") WHERE "event_backlog"."dedupe_key" IS NOT NULL;
