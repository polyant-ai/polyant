-- Indexes no query needs, each of them written on every insert:
--   idx_traces_parent_conversation: idx_pipeline_traces_parent_conv covers the same
--     column for the only rows ever looked up, the ones that have a parent;
--   idx_conversations_updated_at: the lists read one agent at a time, through
--     idx_conversations_instance_updated_id;
--   idx_memories_category, idx_memories_created_at: memories are always read
--     within one agent.
--
-- Dropped concurrently, outside a transaction, so the tables keep taking writes.
DROP INDEX CONCURRENTLY IF EXISTS "idx_traces_parent_conversation";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_conversations_updated_at";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_memories_category";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_memories_created_at";
