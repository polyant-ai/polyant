-- A2A tasks in the database instead of each engine process's memory, so any
-- process answers tasks/get, a follow-up or tasks/cancel. A new table.
CREATE TABLE IF NOT EXISTS "a2a_tasks" (
	"agent_slug" text NOT NULL,
	"tenant" text NOT NULL,
	"owner" text NOT NULL,
	"task_id" text NOT NULL,
	"context_id" text NOT NULL,
	"state" integer NOT NULL,
	"task" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "a2a_tasks_agent_slug_tenant_owner_task_id_pk" PRIMARY KEY("agent_slug","tenant","owner","task_id")
);
CREATE INDEX IF NOT EXISTS "a2a_tasks_expires_at_idx" ON "a2a_tasks" USING btree ("expires_at");
