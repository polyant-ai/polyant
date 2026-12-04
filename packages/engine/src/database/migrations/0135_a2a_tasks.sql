-- The A2A tasks move from each process's memory to this table, so every engine
-- process answers tasks/get, tasks/list and tasks/cancel for a task another one
-- runs. A new table; rows expire ten minutes after their last write.
CREATE TABLE "a2a_tasks" (
	"slug" text NOT NULL,
	"tenant" text NOT NULL,
	"owner" text NOT NULL,
	"task_id" text NOT NULL,
	"context_id" text NOT NULL,
	"state" integer NOT NULL,
	"task" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "a2a_tasks_slug_tenant_owner_task_id_pk" PRIMARY KEY("slug","tenant","owner","task_id")
);
--> statement-breakpoint
CREATE INDEX "idx_a2a_tasks_expires" ON "a2a_tasks" USING btree ("expires_at");
