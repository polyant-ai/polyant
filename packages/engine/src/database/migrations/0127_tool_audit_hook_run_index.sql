-- A hook row reads the audit rows of its run. Built concurrently, outside a
-- transaction: the table takes writes on every tool call. Partial, since tool
-- calls leave the column null.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_tool_audit_hook_run" ON "tool_audit_logs" ("hook_run_id") WHERE "tool_audit_logs"."hook_run_id" IS NOT NULL;
