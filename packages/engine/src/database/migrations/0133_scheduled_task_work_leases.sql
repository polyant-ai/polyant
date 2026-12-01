-- A run's lease lives on its task row again; the scheduler no longer writes or
-- reads `work_leases` rows for runs. Its own migration, so no other lock is held
-- while this waits for a row.
DELETE FROM "work_leases" WHERE "key" LIKE 'scheduled-task:%';
