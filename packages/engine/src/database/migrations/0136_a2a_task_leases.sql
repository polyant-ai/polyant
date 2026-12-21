-- Existing running rows have no live lease and close on their next read.
ALTER TABLE "a2a_tasks"
  ADD COLUMN IF NOT EXISTS "runner_id" uuid,
  ADD COLUMN IF NOT EXISTS "lease_expires_at" timestamp with time zone;
