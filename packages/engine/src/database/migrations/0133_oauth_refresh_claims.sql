-- Who is renewing an OAuth account's token, across engine processes: one row
-- per account while a refresh waits on the provider. A new table; the daily
-- housekeeping drops the claims past their expiry.
CREATE TABLE "oauth_refresh_claims" (
	"key" text PRIMARY KEY NOT NULL,
	"holder" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_oauth_refresh_claims_expires" ON "oauth_refresh_claims" USING btree ("expires_at");
