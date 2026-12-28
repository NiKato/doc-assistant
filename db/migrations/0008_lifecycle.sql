-- Limits, retention, exports, and the end of an organisation.
-- The server's login still can't delete a log entry, a key or an organisation. It can only call the two purge functions
-- below, which run as katodoc_purge, take no arguments, and check for themselves whether the time has come.

-- What an organisation may use. No row: the server's setting (ORG_MAX_... in .env).
CREATE TABLE katodoc.org_limits (
  org_id  uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  what    text NOT NULL CHECK (what IN ('documents', 'stored_bytes', 'questions', 'extractions', 'spend_micro_usd')),
  most    bigint NOT NULL CHECK (most >= 0),
  PRIMARY KEY (org_id, what)
);

-- What it has used, by calendar month (UTC). Documents and bytes are counted from the documents themselves.
CREATE TABLE katodoc.usage_counters (
  org_id  uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  what    text NOT NULL CHECK (what IN ('questions', 'extractions', 'spend_micro_usd')),
  month   date NOT NULL CHECK (extract(day FROM month) = 1),
  used    bigint NOT NULL CHECK (used >= 0),
  PRIMARY KEY (org_id, what, month)
);

-- The size of a file on its way in, so that uploads at the same moment count each other.
ALTER TABLE katodoc.documents ADD COLUMN incoming_bytes bigint CHECK (incoming_bytes >= 0);
GRANT UPDATE (incoming_bytes) ON katodoc.documents TO katodoc_app;

-- Everything of an organisation in one encrypted file, for a day. The file itself is in the organisation's folder.
CREATE TABLE katodoc.exports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running', 'ready', 'failed', 'expired')),
  asked_by     text NOT NULL,
  asked_at     timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  expires_at   timestamptz,
  bytes        bigint CHECK (bytes >= 0),
  parts        integer CHECK (parts >= 0),
  UNIQUE (org_id, id)
);
-- One at a time for each organisation.
CREATE UNIQUE INDEX exports_one_open ON katodoc.exports (org_id) WHERE status IN ('waiting', 'running');

-- What stays of a deleted organisation: that it was here, when, and how much there was. No name, no content.
CREATE TABLE katodoc.deletion_receipts (
  org_id        uuid PRIMARY KEY, -- no foreign key: the organisation is gone
  requested_at  timestamptz NOT NULL,
  deleted_at    timestamptz NOT NULL,
  workspaces    bigint NOT NULL,
  documents     bigint NOT NULL,
  bytes         bigint NOT NULL,
  members       bigint NOT NULL,
  accounts      bigint NOT NULL,
  log_entries   bigint NOT NULL
);

ALTER TABLE katodoc.org_limits        ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.usage_counters    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.exports           ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.deletion_receipts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON katodoc.org_limits        TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.usage_counters    TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.exports           TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.deletion_receipts TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
GRANT SELECT, INSERT, UPDATE (most), DELETE                                ON katodoc.org_limits        TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (used)                                        ON katodoc.usage_counters    TO katodoc_app;
GRANT SELECT, INSERT, UPDATE (status, finished_at, expires_at, bytes, parts) ON katodoc.exports         TO katodoc_app;
GRANT SELECT                                                               ON katodoc.deletion_receipts TO katodoc_app;
GRANT SELECT, DELETE ON katodoc.org_limits, katodoc.usage_counters, katodoc.exports TO katodoc_purge;
GRANT SELECT, INSERT ON katodoc.deletion_receipts TO katodoc_purge;

-- How long things are kept, in days, as the owner chose. NULL: as the server is set; for the security log, always.
ALTER TABLE katodoc.organizations
  ADD COLUMN keep_questions_days integer CHECK (keep_questions_days BETWEEN 1 AND 3650),
  ADD COLUMN keep_records_days   integer CHECK (keep_records_days BETWEEN 1 AND 3650),
  -- Not shorter: whoever takes over an owner's account must not be able to wipe their traces.
  ADD COLUMN keep_security_days  integer CHECK (keep_security_days BETWEEN 90 AND 3650),
  ADD COLUMN deleting_since      timestamptz;
GRANT UPDATE (keep_questions_days, keep_records_days, keep_security_days) ON katodoc.organizations TO katodoc_app;

-- The seven days start when the status changes, by the database's clock. The app may change the status, not the date.
CREATE FUNCTION katodoc.deletion_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'deleting' THEN
    NEW.deleting_since := clock_timestamp();
  ELSIF OLD.deleting_since <= clock_timestamp() - interval '7 days' THEN
    RAISE EXCEPTION 'The seven days are over' USING ERRCODE = 'KD003'; -- its files may be gone already
  ELSE
    NEW.deleting_since := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deletion_clock BEFORE UPDATE OF status ON katodoc.organizations
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION katodoc.deletion_clock();

-- Entries of the security log past the time the organisation chose. The newest one always stays, so that the numbers go on.
CREATE FUNCTION katodoc.purge_log() RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
DECLARE
  org   uuid := katodoc.current_org();
  days  integer;
  gone  bigint;
BEGIN
  SELECT o.keep_security_days INTO days FROM katodoc.organizations o WHERE o.id = org;
  IF days IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM katodoc.audit_logs a WHERE a.org_id = org AND a.seq < least(
    (SELECT min(n.seq) FROM katodoc.audit_logs n WHERE n.org_id = org AND n.at >= now() - make_interval(days => days)),
    (SELECT max(n.seq) FROM katodoc.audit_logs n WHERE n.org_id = org));
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END $$;

-- The organisation, its log and its keys, at least seven days after an owner asked for it. Also the accounts of its
-- members who are in no other organisation: without one, an account can do nothing.
CREATE FUNCTION katodoc.purge_organization() RETURNS katodoc.deletion_receipts
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
DECLARE
  org      uuid := katodoc.current_org();
  o        katodoc.organizations;
  r        katodoc.deletion_receipts;
  people   text[];
  person   text;
BEGIN
  SELECT * INTO o FROM katodoc.organizations WHERE id = org FOR UPDATE;
  IF o.id IS NULL OR o.status <> 'deleting' OR o.deleting_since > clock_timestamp() - interval '7 days' THEN
    RAISE EXCEPTION 'This organisation is not due for deletion' USING ERRCODE = 'KD004';
  END IF;
  SELECT coalesce(array_agg(m.user_id), '{}') INTO people FROM katodoc.memberships m WHERE m.org_id = org;
  r.org_id := org;
  r.requested_at := o.deleting_since;
  r.deleted_at := clock_timestamp();
  r.members := cardinality(people);
  r.accounts := 0;
  SELECT count(*) INTO r.workspaces FROM katodoc.workspaces w WHERE w.org_id = org;
  SELECT count(*) INTO r.documents FROM katodoc.documents d WHERE d.org_id = org;
  SELECT coalesce(sum(v.bytes), 0) INTO r.bytes FROM katodoc.document_versions v WHERE v.org_id = org;
  SELECT count(*) INTO r.log_entries FROM katodoc.audit_logs a WHERE a.org_id = org;

  DELETE FROM katodoc.audit_logs a WHERE a.org_id = org;
  DELETE FROM katodoc.organizations WHERE id = org;
  FOREACH person IN ARRAY people LOOP
    BEGIN
      DELETE FROM katodoc_auth."user" WHERE "id" = person;
      r.accounts := r.accounts + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL; -- a member of another organisation too
    END;
  END LOOP;
  INSERT INTO katodoc.deletion_receipts VALUES (r.*);
  RETURN r;
END $$;

-- Every organisation and workspace, for the server's daily work and the operator's commands. Ids, address and status only.
CREATE FUNCTION katodoc.find_every_workspace()
  RETURNS TABLE (org_id uuid, slug text, status text, workspace_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT o.id, o.slug, o.status, w.id FROM katodoc.organizations o LEFT JOIN katodoc.workspaces w ON w.org_id = o.id ORDER BY o.id, w.id
$$;

-- Organisations about to be deleted, for their owners only: everybody else sees no trace of them any more.
CREATE FUNCTION katodoc.find_leaving(for_user text)
  RETURNS TABLE (org_id uuid, slug text, name text, deletes_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT o.id, o.slug, o.name, o.deleting_since + interval '7 days'
  FROM katodoc.memberships m JOIN katodoc.organizations o ON o.id = m.org_id
  WHERE m.user_id = for_user AND m.role = 'owner' AND o.status = 'deleting'
  ORDER BY o.name, o.id
$$;

GRANT EXECUTE ON FUNCTION katodoc.purge_log(), katodoc.purge_organization(), katodoc.find_every_workspace(), katodoc.find_leaving(text) TO katodoc_app;

-- Handing the functions over needs membership in the new owner's role and CREATE for it, both for this moment only.
GRANT USAGE ON SCHEMA katodoc_auth TO katodoc_purge;
GRANT SELECT ("id"), DELETE ON katodoc_auth."user" TO katodoc_purge;
GRANT CREATE ON SCHEMA katodoc TO katodoc_lookup, katodoc_purge;
SET LOCAL ROLE NONE;
GRANT katodoc_purge TO katodoc_owner;
SET LOCAL ROLE katodoc_owner;
ALTER FUNCTION katodoc.find_every_workspace() OWNER TO katodoc_lookup;
ALTER FUNCTION katodoc.find_leaving(text) OWNER TO katodoc_lookup;
ALTER FUNCTION katodoc.purge_log() OWNER TO katodoc_purge;
ALTER FUNCTION katodoc.purge_organization() OWNER TO katodoc_purge;
SET LOCAL ROLE NONE;
REVOKE katodoc_purge FROM katodoc_owner;
SET LOCAL ROLE katodoc_owner;
REVOKE CREATE ON SCHEMA katodoc FROM katodoc_lookup, katodoc_purge;
