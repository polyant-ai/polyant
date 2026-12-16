-- Task history follows a rename without changing the client's context id.
-- The task store caps this table at 500 rows.
ALTER TABLE "a2a_tasks" ADD COLUMN IF NOT EXISTS "conversation_id" text;
--> statement-breakpoint
UPDATE "a2a_tasks" SET "conversation_id" = "slug" || ':agent:a2a:' || "context_id" WHERE "conversation_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "a2a_tasks" ALTER COLUMN "conversation_id" SET NOT NULL;
