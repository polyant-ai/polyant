-- What a run must leave behind to be finalized instead of run again: its
-- deadline fixed at the claim, its destination as the task said at the claim,
-- whether a tool or hook was admitted, and the save of its turn. Plus what
-- became of its message. All nullable or with a constant default: catalog
-- changes, and an insert of the previous release still works.
--
-- A run row outlives its task (ON DELETE SET NULL), so the outcome of a
-- one-shot deleted after its run stays in the log. The constraint is added
-- NOT VALID (no scan under lock) and validated by the next migration.
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "deadline_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "outbound_channel" varchar(50);
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "outbound_target" text;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "point_of_no_return" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "saved_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "saved_reply" text;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "delivery_state" varchar(20);
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "delivery_note" text;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ALTER COLUMN "task_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" DROP CONSTRAINT IF EXISTS "scheduled_task_runs_task_id_fkey";
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD CONSTRAINT "scheduled_task_runs_task_id_fkey"
  FOREIGN KEY ("task_id") REFERENCES "scheduled_tasks"("id") ON DELETE SET NULL NOT VALID;
