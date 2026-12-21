-- Fail immediately if any table is busy. The runner retries the whole transaction on 55P03.
LOCK TABLE ai_logs, pipeline_traces, tool_audit_logs, hook_executions, model_exchanges IN ACCESS EXCLUSIVE MODE NOWAIT;
--> statement-breakpoint
ALTER TABLE ai_logs
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT ai_logs_agent_id_agent_identities_id_fk
    FOREIGN KEY (agent_id) REFERENCES agent_identities(id) NOT VALID;
--> statement-breakpoint
ALTER TABLE pipeline_traces
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT pipeline_traces_agent_id_agent_identities_id_fk
    FOREIGN KEY (agent_id) REFERENCES agent_identities(id) NOT VALID,
  ADD CONSTRAINT pipeline_traces_agent_required CHECK (agent_id IS NOT NULL) NOT VALID;
--> statement-breakpoint
ALTER TABLE tool_audit_logs
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT tool_audit_logs_agent_id_agent_identities_id_fk
    FOREIGN KEY (agent_id) REFERENCES agent_identities(id) NOT VALID,
  ADD CONSTRAINT tool_audit_logs_agent_required CHECK (agent_id IS NOT NULL) NOT VALID;
--> statement-breakpoint
ALTER TABLE hook_executions
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT hook_executions_agent_id_agent_identities_id_fk
    FOREIGN KEY (agent_id) REFERENCES agent_identities(id) NOT VALID,
  ADD CONSTRAINT hook_executions_agent_required CHECK (agent_id IS NOT NULL) NOT VALID;
--> statement-breakpoint
ALTER TABLE model_exchanges
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT model_exchanges_agent_id_agent_identities_id_fk
    FOREIGN KEY (agent_id) REFERENCES agent_identities(id) NOT VALID;
