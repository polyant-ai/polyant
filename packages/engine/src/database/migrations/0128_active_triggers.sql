-- Where a contact's reply to a webhook trigger goes, shared by every engine
-- process and kept across restarts. A new table; expired rows are dropped by
-- the daily housekeeping.
CREATE TABLE "active_triggers" (
	"contact_key" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_active_triggers_expires" ON "active_triggers" USING btree ("expires_at");
