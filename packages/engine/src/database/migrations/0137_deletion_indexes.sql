CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_traces_parent_conversation" ON "pipeline_traces" ("parent_conversation_id");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_model_exchanges_instance" ON "model_exchanges" ("instance_id");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_active_triggers_conversation" ON "active_triggers" ("conversation_id");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_oauth_states_conversation" ON "oauth_states" ("conversation_id");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_oauth_states_instance" ON "oauth_states" ("instance_id");
