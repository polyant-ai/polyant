-- The bytes of ctx.artifacts handoffs, when ARTIFACT_STORE=postgres keeps them
-- in the database so every engine process finds them. A new table.
CREATE TABLE IF NOT EXISTS "tool_artifacts" (
	"handle" text PRIMARY KEY NOT NULL,
	"binding" text NOT NULL,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size_bytes" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
CREATE INDEX IF NOT EXISTS "tool_artifacts_binding_idx" ON "tool_artifacts" USING btree ("binding");
CREATE INDEX IF NOT EXISTS "tool_artifacts_expires_at_idx" ON "tool_artifacts" USING btree ("expires_at");
