-- The bytes of ctx.artifacts handoffs, kept in the database so every engine
-- process finds them. A new table, keyed by the agent's id and deleted with the
-- agent; expired rows are dropped by every put and by the daily housekeeping.
CREATE TABLE "tool_artifacts" (
	"handle" text PRIMARY KEY NOT NULL,
	"instance_id" uuid NOT NULL,
	"conversation_id" text,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size_bytes" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tool_artifacts_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "tool_artifacts_owner_idx" ON "tool_artifacts" USING btree ("instance_id","conversation_id");
--> statement-breakpoint
CREATE INDEX "tool_artifacts_expires_at_idx" ON "tool_artifacts" USING btree ("expires_at");
