-- The bytes of ctx.artifacts handoffs, when ARTIFACT_STORE=postgres keeps them
-- in the database so every engine process finds them. A new table, keyed by
-- the agent's id and deleted with the agent. The DROP only clears a
-- development database that ran an earlier draft of this migration.
DROP TABLE IF EXISTS "tool_artifacts";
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
CREATE INDEX "tool_artifacts_owner_idx" ON "tool_artifacts" USING btree ("instance_id","conversation_id");
CREATE INDEX "tool_artifacts_expires_at_idx" ON "tool_artifacts" USING btree ("expires_at");
