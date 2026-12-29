-- Nothing ever read a Room's `eval_interval_minutes`, and the schema has not named
-- it since 1.3.6, so no engine from 1.3.6 on selects or writes it.
ALTER TABLE "instance_room" DROP COLUMN IF EXISTS "eval_interval_minutes";
