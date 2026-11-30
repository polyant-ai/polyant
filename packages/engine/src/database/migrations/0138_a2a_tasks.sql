-- A2A tasks in the database instead of each engine process's memory, so any
-- process answers tasks/get, a follow-up or tasks/cancel. A new table, keyed
-- by the agent's id and deleted with the agent. The DROP only clears a
-- development database that ran an earlier draft of this migration.
DROP TABLE IF EXISTS "a2a_tasks";
CREATE TABLE "a2a_tasks" (
	"instance_id" uuid NOT NULL,
	"owner" text NOT NULL,
	"task_id" text NOT NULL,
	"context_id" text NOT NULL,
	"state" integer NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"task" jsonb NOT NULL,
	"holder" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "a2a_tasks_instance_id_owner_task_id_pk" PRIMARY KEY("instance_id","owner","task_id"),
	CONSTRAINT "a2a_tasks_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX "a2a_tasks_expires_at_idx" ON "a2a_tasks" USING btree ("expires_at");
