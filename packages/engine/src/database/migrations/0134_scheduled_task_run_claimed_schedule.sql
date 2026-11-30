-- The task's schedule when a run was claimed: a one-shot rescheduled during its
-- run is not deleted when the run ends. Nullable, no default: a catalog change.
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "claimed_schedule" jsonb;
