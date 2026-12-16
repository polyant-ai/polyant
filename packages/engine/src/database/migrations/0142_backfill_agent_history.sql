-- Legacy debug calls can have only a conversation key. Recover their owner
-- so deleting the conversation still erases its private exchanges.
UPDATE ai_logs h SET agent_id = i.id
FROM conversations c JOIN instances i ON i.slug = c.instance_id
WHERE h.instance_id IS NULL AND h.conversation_id = c.conversation_id;
--> statement-breakpoint
UPDATE model_exchanges h SET agent_id = i.id
FROM conversations c JOIN instances i ON i.slug = c.instance_id
WHERE h.instance_id IS NULL AND h.conversation_id = c.conversation_id;
--> statement-breakpoint
-- Share one deleted identity per orphan slug. Standalone calls have no owner.
INSERT INTO agent_identities (id, slug, deleted_at)
SELECT gen_random_uuid(), legacy.slug, now()
FROM (
  SELECT instance_id AS slug FROM ai_logs
  UNION
  SELECT instance_id FROM pipeline_traces
  UNION
  SELECT instance_id FROM tool_audit_logs
  UNION
  SELECT instance_id FROM hook_executions
  UNION
  SELECT instance_id FROM model_exchanges
) legacy
WHERE legacy.slug <> ''
  AND NOT EXISTS (SELECT FROM agent_identities a WHERE a.slug = legacy.slug);
--> statement-breakpoint
UPDATE ai_logs h SET agent_id = a.id
FROM agent_identities a WHERE a.slug = h.instance_id;
--> statement-breakpoint
UPDATE pipeline_traces h SET agent_id = a.id
FROM agent_identities a WHERE a.slug = h.instance_id;
--> statement-breakpoint
UPDATE tool_audit_logs h SET agent_id = a.id
FROM agent_identities a WHERE a.slug = h.instance_id;
--> statement-breakpoint
UPDATE hook_executions h SET agent_id = a.id
FROM agent_identities a WHERE a.slug = h.instance_id;
--> statement-breakpoint
UPDATE model_exchanges h SET agent_id = a.id
FROM agent_identities a WHERE a.slug = h.instance_id;
