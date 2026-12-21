-- Fail immediately if any table is busy. The runner retries the whole transaction on 55P03.
LOCK TABLE ai_logs, pipeline_traces, tool_audit_logs, hook_executions, model_exchanges IN ACCESS EXCLUSIVE MODE NOWAIT;
--> statement-breakpoint
ALTER TABLE ai_logs DROP COLUMN instance_id;
--> statement-breakpoint
ALTER TABLE pipeline_traces ALTER COLUMN agent_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE pipeline_traces DROP CONSTRAINT pipeline_traces_agent_required, DROP COLUMN instance_id;
--> statement-breakpoint
ALTER TABLE tool_audit_logs ALTER COLUMN agent_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE tool_audit_logs DROP CONSTRAINT tool_audit_logs_agent_required, DROP COLUMN instance_id;
--> statement-breakpoint
ALTER TABLE hook_executions ALTER COLUMN agent_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE hook_executions DROP CONSTRAINT hook_executions_agent_required, DROP COLUMN instance_id;
--> statement-breakpoint
ALTER TABLE model_exchanges DROP COLUMN instance_id;
