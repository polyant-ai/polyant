-- Slugs freed by a deleted agent, held back for 24 hours before another agent
-- may take them. A new table; nothing is backfilled.
CREATE TABLE "freed_agent_slugs" (
	"slug" varchar(100) PRIMARY KEY NOT NULL,
	"freed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"previous_agent_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_freed_agent_slugs_freed_at" ON "freed_agent_slugs" USING btree ("freed_at");
