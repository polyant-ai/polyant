-- Hourly analytics rollups and the narrow tool-call table. Written by hand:
-- Drizzle cannot declare PARTITION BY RANGE. Every table but
-- analytics_backfill_progress is partitioned by calendar month (UTC), children
-- named <table>_pYYYYMM, no default partition. Partitions for the current month
-- through +3 months are created below; the cleanup job keeps them ahead later.
-- The primary key of a partitioned table includes the partition column.

CREATE TABLE "analytics_hourly_turns" (
	"agent_id" uuid NOT NULL,
	"hour_start" timestamp with time zone NOT NULL,
	"turns" integer DEFAULT 0 NOT NULL,
	"lat_count" integer DEFAULT 0 NOT NULL,
	"lat_sum_ms" bigint DEFAULT 0 NOT NULL,
	"lat_max_ms" integer DEFAULT 0 NOT NULL,
	"lat_buckets" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"ttfb_count" integer DEFAULT 0 NOT NULL,
	"ttfb_sum_ms" bigint DEFAULT 0 NOT NULL,
	"context_prep_sum_ms" bigint DEFAULT 0 NOT NULL,
	"context_prep_n" integer DEFAULT 0 NOT NULL,
	"tool_building_sum_ms" bigint DEFAULT 0 NOT NULL,
	"tool_building_n" integer DEFAULT 0 NOT NULL,
	"llm_call_sum_ms" bigint DEFAULT 0 NOT NULL,
	"llm_call_n" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_hourly_turns_pk" PRIMARY KEY("agent_id","hour_start"),
	CONSTRAINT "analytics_hourly_turns_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("hour_start");
--> statement-breakpoint
CREATE TABLE "analytics_hourly_calls" (
	"agent_id" uuid,
	"hour_start" timestamp with time zone NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"call_type" text NOT NULL,
	"tier" text NOT NULL,
	"rows" integer DEFAULT 0 NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"answered_dur_sum_ms" bigint DEFAULT 0 NOT NULL,
	"cost" double precision DEFAULT 0 NOT NULL,
	"total_tokens" bigint DEFAULT 0 NOT NULL,
	"prompt_tokens" bigint DEFAULT 0 NOT NULL,
	"completion_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_creation_input_tokens" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_hourly_calls_uq" UNIQUE NULLS NOT DISTINCT("agent_id","hour_start","provider","model","call_type","tier"),
	CONSTRAINT "analytics_hourly_calls_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("hour_start");
--> statement-breakpoint
CREATE TABLE "analytics_hourly_channels" (
	"agent_id" uuid NOT NULL,
	"hour_start" timestamp with time zone NOT NULL,
	"channel" text NOT NULL,
	"conversations_started" integer DEFAULT 0 NOT NULL,
	"messages" integer DEFAULT 0 NOT NULL,
	"user_messages" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_hourly_channels_pk" PRIMARY KEY("agent_id","hour_start","channel"),
	CONSTRAINT "analytics_hourly_channels_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("hour_start");
--> statement-breakpoint
CREATE TABLE "analytics_hourly_tools" (
	"agent_id" uuid NOT NULL,
	"hour_start" timestamp with time zone NOT NULL,
	"tool" text NOT NULL,
	"outcome" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"timed_calls" integer DEFAULT 0 NOT NULL,
	"dur_sum_ms" bigint DEFAULT 0 NOT NULL,
	"dur_buckets" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_hourly_tools_pk" PRIMARY KEY("agent_id","hour_start","tool","outcome"),
	CONSTRAINT "analytics_hourly_tools_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("hour_start");
--> statement-breakpoint
CREATE TABLE "tool_call_events" (
	"agent_id" uuid NOT NULL,
	"conversation_id" text NOT NULL,
	"message_id" uuid NOT NULL,
	"call_index" smallint NOT NULL,
	"tool" text NOT NULL,
	"outcome" text NOT NULL,
	"duration_ms" integer,
	"called_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tool_call_events_pk" PRIMARY KEY("message_id","call_index","called_at"),
	CONSTRAINT "tool_call_events_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("called_at");
--> statement-breakpoint
CREATE INDEX "idx_tool_call_events_agent_called" ON "tool_call_events" USING btree ("agent_id","called_at");--> statement-breakpoint
CREATE INDEX "idx_tool_call_events_conversation" ON "tool_call_events" USING btree ("conversation_id");--> statement-breakpoint
CREATE TABLE "analytics_backfill_progress" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"floor" timestamp with time zone,
	"done_before" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"live_before" timestamp with time zone,
	CONSTRAINT "analytics_backfill_progress_single_row" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "analytics_late_hours" (
	"agent_id" uuid NOT NULL,
	"hour_start" timestamp with time zone NOT NULL,
	"marked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "analytics_late_hours_pk" PRIMARY KEY("agent_id","hour_start"),
	CONSTRAINT "analytics_late_hours_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
DO $$
DECLARE
	t text;
	m date;
BEGIN
	FOREACH t IN ARRAY ARRAY['analytics_hourly_turns', 'analytics_hourly_calls', 'analytics_hourly_channels', 'analytics_hourly_tools', 'tool_call_events']
	LOOP
		FOR i IN 0..3 LOOP
			m := (date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => i))::date;
			EXECUTE format(
				'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
				t || '_p' || to_char(m, 'YYYYMM'), t,
				(m::timestamp AT TIME ZONE 'UTC'),
				((m + interval '1 month')::timestamp AT TIME ZONE 'UTC')
			);
		END LOOP;
	END LOOP;
END $$;
