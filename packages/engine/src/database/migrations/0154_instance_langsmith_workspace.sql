-- The LangSmith workspace an agent's traces go to. NULL keeps today's behaviour:
-- LangSmith uses the workspace the key is tied to.
ALTER TABLE "instances" ADD COLUMN "langsmith_workspace_id" uuid;
