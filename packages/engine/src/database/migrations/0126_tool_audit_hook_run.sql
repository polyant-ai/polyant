-- The hook run that recorded an audit row, so the panel can show under a hook
-- what that run did. Nullable with no default: a catalog-only change.
ALTER TABLE "tool_audit_logs" ADD COLUMN IF NOT EXISTS "hook_run_id" uuid;
