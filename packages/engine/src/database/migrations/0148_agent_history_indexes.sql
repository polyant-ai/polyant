CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_ai_logs_agent_created" ON "ai_logs" (agent_id, created_at);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_ai_logs_agent_outcome" ON "ai_logs" (agent_id, outcome, created_at);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_traces_agent_created" ON "pipeline_traces" (agent_id, created_at);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_tool_audit_agent_created" ON "tool_audit_logs" (agent_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_hook_executions_agent" ON "hook_executions" (agent_id);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_model_exchanges_agent" ON "model_exchanges" (agent_id);
