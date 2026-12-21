CREATE TABLE agent_identities (
  id uuid PRIMARY KEY,
  slug text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
--> statement-breakpoint
-- Cover seeds, imports and direct inserts atomically, including a cascading delete.
CREATE FUNCTION track_agent_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO agent_identities (id, slug, created_at)
    VALUES (NEW.id, NEW.slug, coalesce(NEW.created_at, now()));
  ELSE
    UPDATE agent_identities SET deleted_at = now() WHERE id = OLD.id;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER instances_identity AFTER INSERT OR DELETE ON instances
FOR EACH ROW EXECUTE FUNCTION track_agent_identity();
--> statement-breakpoint
INSERT INTO agent_identities (id, slug, created_at)
SELECT id, slug, coalesce(created_at, now()) FROM instances;
