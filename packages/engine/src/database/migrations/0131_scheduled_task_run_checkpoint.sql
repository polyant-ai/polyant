-- What a run must leave behind to be finalized instead of run again: its
-- deadline fixed at the claim, its destination as the task said at the claim,
-- whether a tool or hook was admitted, and the save of its turn. Plus what
-- became of its message. All nullable or with a constant default: catalog
-- changes, and an insert of the previous release still works.
--
-- Only this table is altered: no statement here locks `scheduled_tasks`, so a
-- concurrent task DELETE (which locks the task, then cascades to its runs) and
-- this migration never wait on each other in a cycle. The foreign key to the
-- task keeps ON DELETE CASCADE, which the previous release relies on.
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
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "outcome_note" text;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "delivery_state" varchar(20);
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "delivery_note" text;
