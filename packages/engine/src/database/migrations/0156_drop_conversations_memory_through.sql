-- Nothing ever wrote `memory_through`: memory extraction keeps its place in
-- `memory_through_seq`. Engines before 1.4.0 still name the column when they read
-- a conversation, so none of them may run once this is applied.
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "memory_through";
