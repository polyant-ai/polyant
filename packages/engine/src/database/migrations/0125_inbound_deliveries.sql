CREATE TABLE "inbound_deliveries" (
	"key_digest" varchar(64) PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_inbound_deliveries_received" ON "inbound_deliveries" USING btree ("received_at");