-- Runs as the administrator given in DATABASE_ADMIN_URL; every later file runs as katodoc_owner.
-- None of these roles can log in. The people who install KatoDoc make the login for the server and put it in katodoc_app.
DO $$
DECLARE
  wanted text;
BEGIN
  FOREACH wanted IN ARRAY ARRAY['katodoc_owner', 'katodoc_app', 'katodoc_purge', 'katodoc_lookup'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = wanted) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', wanted);
    ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname = wanted AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
      RAISE EXCEPTION 'The role % exists already with rights it must not have', wanted;
    END IF;
  END LOOP;
END $$;

GRANT katodoc_owner TO CURRENT_USER;
-- Only to hand the lookup functions over to it (0002).
GRANT katodoc_lookup TO katodoc_owner;

CREATE SCHEMA katodoc AUTHORIZATION katodoc_owner;
SET LOCAL ROLE katodoc_owner;

GRANT USAGE ON SCHEMA katodoc TO katodoc_app, katodoc_purge, katodoc_lookup;
-- PostgreSQL lets everybody call a new function. Here each one is granted by name.
ALTER DEFAULT PRIVILEGES FOR ROLE katodoc_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE katodoc.migrations (
  name        text PRIMARY KEY,
  sha256      text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- The organisation this transaction works for. Not set: NULL, which no row matches.
CREATE FUNCTION katodoc.current_org() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;
GRANT EXECUTE ON FUNCTION katodoc.current_org() TO katodoc_app, katodoc_purge;
