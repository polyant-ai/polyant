-- Where an agent's LangSmith traces go. Every agent sent them to the US region
-- until now, so the default keeps existing agents as they are.
ALTER TABLE "instances" ADD COLUMN "langsmith_region" varchar(20) DEFAULT 'us' NOT NULL;
