-- The run that holds a scheduled task while it is `running`, and the run that
-- ended last. Every admission, save and outcome of a run checks the pointer on
-- the task row (store.taskFence). Nullable columns without a default: catalog
-- changes, no rewrite. A replica of the previous release ignores them.
ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "current_run_id" uuid;
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "last_run_id" uuid;
