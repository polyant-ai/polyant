-- The throttle counters of the credential routes, shared by every engine
-- process. A new table; the daily housekeeping drops the idle buckets.
CREATE TABLE "throttle_buckets" (
	"key" text PRIMARY KEY NOT NULL,
	"hits" integer NOT NULL,
	"window_ends_at" timestamp with time zone NOT NULL,
	"blocked_until" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "idx_throttle_buckets_window" ON "throttle_buckets" USING btree ("window_ends_at");
