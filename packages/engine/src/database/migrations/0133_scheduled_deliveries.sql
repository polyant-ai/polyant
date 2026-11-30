-- The message a successful scheduled run owes its outbound target: one per run,
-- created in the run's completion, deleted with its task.
CREATE TABLE IF NOT EXISTS "scheduled_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "task_id" uuid NOT NULL REFERENCES "scheduled_tasks"("id") ON DELETE CASCADE,
  "run_id" uuid NOT NULL,
  "instance_id" text NOT NULL,
  "channel" varchar(50) NOT NULL,
  "target" text NOT NULL,
  "text" text NOT NULL,
  "state" varchar(20) DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "chunks_attempted" integer DEFAULT 0 NOT NULL,
  "run_after" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_token" uuid,
  "lease_expires_at" timestamp with time zone,
  "delete_task_after" boolean DEFAULT false NOT NULL,
  "adapter_channel_id" text,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  CONSTRAINT "scheduled_deliveries_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_scheduled_deliveries_due" ON "scheduled_deliveries" ("run_after")
  WHERE "state" IN ('pending', 'sent', 'attempting');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_scheduled_deliveries_task" ON "scheduled_deliveries" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_scheduled_deliveries_finished" ON "scheduled_deliveries" ("finished_at");
--> statement-breakpoint
-- A run's lease lives on its task row again; the work leases of the runs are no
-- longer written or read.
DELETE FROM "work_leases" WHERE "key" LIKE 'scheduled-task:%';
