-- Validates the constraint 0131 added NOT VALID. Validation takes a lock that
-- lets reads and writes go on.
ALTER TABLE "scheduled_task_runs" VALIDATE CONSTRAINT "scheduled_task_runs_task_id_fkey";
