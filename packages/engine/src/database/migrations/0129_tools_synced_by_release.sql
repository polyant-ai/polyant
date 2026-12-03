-- The release whose boot last wrote each catalog row: a process of an older
-- release that starts during or after a rolling deploy leaves the rows a newer
-- one wrote alone. Nullable, no default: a catalog-only change. Null is a row
-- written before this column existed, which any release may rewrite.
ALTER TABLE "tools" ADD COLUMN IF NOT EXISTS "synced_by_release" varchar(64);
