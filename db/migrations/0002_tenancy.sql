-- Organisations, who is in them, and their workspaces.
-- Every table: org_id, row security that is also forced on the owner, and foreign keys that include org_id, because
-- PostgreSQL doesn't apply row security when it checks a foreign key. test/db.test.ts holds new tables to this.
-- user_id gets its foreign key with the accounts (step 5 of docs/RFC-MULTI-TENANCY.md).

CREATE TABLE katodoc.organizations (
  id          uuid PRIMARY KEY,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleting')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE katodoc.memberships (
  org_id      uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  user_id     text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 200),
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX ON katodoc.memberships (user_id);

CREATE TABLE katodoc.workspaces (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- restricted: only the people in workspace_members, and the organisation's owners and admins
  access      text NOT NULL DEFAULT 'organization' CHECK (access IN ('organization', 'restricted')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug),
  UNIQUE (org_id, id)
);

CREATE TABLE katodoc.workspace_members (
  org_id        uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  user_id       text NOT NULL,
  PRIMARY KEY (org_id, workspace_id, user_id),
  FOREIGN KEY (org_id, workspace_id) REFERENCES katodoc.workspaces (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES katodoc.memberships (org_id, user_id) ON DELETE CASCADE
);

CREATE TABLE katodoc.invites (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  email        text NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%' AND length(email) <= 320),
  role         text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  token_hash   bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32), -- never the token
  invited_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX ON katodoc.invites (org_id);

CREATE TABLE katodoc.api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  label         text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  role          text NOT NULL CHECK (role IN ('admin', 'member', 'viewer')), -- a key is never an owner
  key_hash      bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32), -- never the key
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  FOREIGN KEY (org_id, workspace_id) REFERENCES katodoc.workspaces (org_id, id) ON DELETE CASCADE
);
CREATE INDEX ON katodoc.api_keys (org_id, workspace_id);

ALTER TABLE katodoc.organizations     ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.memberships       ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.workspaces        ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.workspace_members ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.invites           ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.api_keys          ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant ON katodoc.organizations     TO katodoc_app, katodoc_purge USING (id = katodoc.current_org())     WITH CHECK (id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.memberships       TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.workspaces        TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.workspace_members TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.invites           TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.api_keys          TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());

GRANT SELECT, INSERT, UPDATE (name, status)                          ON katodoc.organizations     TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (role), DELETE                          ON katodoc.memberships       TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (slug, name, access)                    ON katodoc.workspaces        TO katodoc_app;
GRANT SELECT, INSERT, DELETE                                         ON katodoc.workspace_members TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (accepted_at, revoked_at)               ON katodoc.invites           TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (label, last_used_at, revoked_at)       ON katodoc.api_keys          TO katodoc_app;
-- UPDATE on one column only so that it may lock the row (the last-owner check below).
GRANT SELECT, DELETE, UPDATE (status)                                ON katodoc.organizations     TO katodoc_purge;
GRANT SELECT, DELETE ON katodoc.memberships, katodoc.workspaces, katodoc.workspace_members, katodoc.invites, katodoc.api_keys TO katodoc_purge;

-- An organisation keeps at least one owner. Checked at the end of the transaction, so ownership can be handed over
-- in any order; the lock makes two owners who remove each other at the same moment wait for one another.
CREATE FUNCTION katodoc.keep_an_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM katodoc.organizations WHERE id = OLD.org_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL; -- the organisation itself is being deleted
  END IF;
  IF NOT EXISTS (SELECT FROM katodoc.memberships WHERE org_id = OLD.org_id AND role = 'owner') THEN
    RAISE EXCEPTION 'An organisation needs at least one owner' USING ERRCODE = 'KD001';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER keep_an_owner AFTER UPDATE OR DELETE ON katodoc.memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.role = 'owner') EXECUTE FUNCTION katodoc.keep_an_owner();

-- What has to be found before the organisation is known. Each function answers one exact question and runs as
-- katodoc_lookup, which may read these six tables and nothing else. The app can call them, not read the tables.
GRANT SELECT ON katodoc.organizations, katodoc.memberships, katodoc.workspaces, katodoc.workspace_members, katodoc.invites, katodoc.api_keys TO katodoc_lookup;
CREATE POLICY lookup ON katodoc.organizations     FOR SELECT TO katodoc_lookup USING (true);
CREATE POLICY lookup ON katodoc.memberships       FOR SELECT TO katodoc_lookup USING (true);
CREATE POLICY lookup ON katodoc.workspaces        FOR SELECT TO katodoc_lookup USING (true);
CREATE POLICY lookup ON katodoc.workspace_members FOR SELECT TO katodoc_lookup USING (true);
CREATE POLICY lookup ON katodoc.invites           FOR SELECT TO katodoc_lookup USING (true);
CREATE POLICY lookup ON katodoc.api_keys          FOR SELECT TO katodoc_lookup USING (true);

-- An address and a person. No row if the organisation, the workspace or the membership doesn't exist: the same answer for all three.
CREATE FUNCTION katodoc.find_workspace(for_user text, org_slug text, workspace_slug text)
  RETURNS TABLE (org_id uuid, workspace_id uuid, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT o.id, w.id, m.role
  FROM katodoc.organizations o
  JOIN katodoc.memberships m ON m.org_id = o.id AND m.user_id = for_user
  JOIN katodoc.workspaces w ON w.org_id = o.id AND w.slug = workspace_slug
  WHERE o.slug = org_slug AND o.status = 'active'
    AND (w.access = 'organization' OR m.role IN ('owner', 'admin')
      OR EXISTS (SELECT FROM katodoc.workspace_members x WHERE x.org_id = o.id AND x.workspace_id = w.id AND x.user_id = for_user))
$$;

CREATE FUNCTION katodoc.find_organizations(for_user text)
  RETURNS TABLE (org_id uuid, slug text, name text, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT o.id, o.slug, o.name, m.role
  FROM katodoc.memberships m JOIN katodoc.organizations o ON o.id = m.org_id
  WHERE m.user_id = for_user AND o.status = 'active'
  ORDER BY o.name, o.id
$$;

CREATE FUNCTION katodoc.find_api_key(hash bytea)
  RETURNS TABLE (key_id uuid, org_id uuid, workspace_id uuid, role text, label text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT k.id, k.org_id, k.workspace_id, k.role, k.label
  FROM katodoc.api_keys k JOIN katodoc.organizations o ON o.id = k.org_id
  WHERE k.key_hash = hash AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND o.status = 'active'
$$;

CREATE FUNCTION katodoc.find_invite(hash bytea)
  RETURNS TABLE (invite_id uuid, org_id uuid, org_name text, email text, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT i.id, i.org_id, o.name, i.email, i.role
  FROM katodoc.invites i JOIN katodoc.organizations o ON o.id = i.org_id
  WHERE i.token_hash = hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND o.status = 'active'
$$;

GRANT EXECUTE ON FUNCTION katodoc.find_workspace(text, text, text), katodoc.find_organizations(text), katodoc.find_api_key(bytea), katodoc.find_invite(bytea) TO katodoc_app;
-- Changing the owner needs CREATE on the schema for the new one, for as long as it takes.
GRANT CREATE ON SCHEMA katodoc TO katodoc_lookup;
ALTER FUNCTION katodoc.find_workspace(text, text, text) OWNER TO katodoc_lookup;
ALTER FUNCTION katodoc.find_organizations(text) OWNER TO katodoc_lookup;
ALTER FUNCTION katodoc.find_api_key(bytea) OWNER TO katodoc_lookup;
ALTER FUNCTION katodoc.find_invite(bytea) OWNER TO katodoc_lookup;
REVOKE CREATE ON SCHEMA katodoc FROM katodoc_lookup;
