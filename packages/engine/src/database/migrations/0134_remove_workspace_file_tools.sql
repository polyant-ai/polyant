-- The readFile, writeFile and listDirectory tools are removed. The boot sync
-- keeps a catalog row an agent still enables or a skill still links, so without
-- this migration those rows would stay forever: a name in the Tools tab and in
-- the agents' enabled lists that no registry offers. Deleting the rows drops
-- the enablements and skill links with them (`instance_tools` and `skill_tools`
-- cascade). A skill version also names its tools in metadata.requiredTools,
-- which the prompt compares with the enabled tools: the three names leave that
-- list too, keeping the order of the others.
DELETE FROM "tools" WHERE "name" IN ('readFile', 'writeFile', 'listDirectory');
--> statement-breakpoint
UPDATE "skill_versions" sv
SET "metadata" = jsonb_set(sv."metadata", '{requiredTools}', COALESCE((
  SELECT jsonb_agg(to_jsonb(e.value) ORDER BY e.pos)
  FROM jsonb_array_elements_text(sv."metadata"->'requiredTools') WITH ORDINALITY AS e(value, pos)
  WHERE e.value NOT IN ('readFile', 'writeFile', 'listDirectory')
), '[]'::jsonb))
WHERE jsonb_typeof(sv."metadata"->'requiredTools') = 'array'
  AND sv."metadata"->'requiredTools' ?| ARRAY['readFile', 'writeFile', 'listDirectory'];
