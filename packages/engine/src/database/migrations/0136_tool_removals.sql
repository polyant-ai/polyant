-- The tools a release removed from the catalog, with that release: an older
-- release that still has one of them does not put it back. A new table.
CREATE TABLE IF NOT EXISTS "tool_removals" (
	"name" varchar(100) PRIMARY KEY NOT NULL,
	"removed_by_release" varchar(64) NOT NULL,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL
);
