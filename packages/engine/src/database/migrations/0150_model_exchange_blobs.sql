CREATE TABLE "model_exchange_blobs" (
	"agent_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_exchange_blobs_agent_id_hash_pk" PRIMARY KEY("agent_id","hash")
);
--> statement-breakpoint
ALTER TABLE "model_exchanges" ADD COLUMN "request_blobs" jsonb;--> statement-breakpoint
ALTER TABLE "model_exchange_blobs" ADD CONSTRAINT "model_exchange_blobs_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE cascade ON UPDATE no action;