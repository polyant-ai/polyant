-- Set when a scheduled run's saved turn is a refusal, not an answer: its
-- recovery ends the run as an error and sends nothing. Nullable, no default: a
-- catalog change.
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "saved_refusal" text;
