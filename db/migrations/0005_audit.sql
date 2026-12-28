-- Who did what: the security log. No questions, answers or document text (those are in the workspace's own log).
-- The app can add and read entries, nothing else. Every entry holds the hash of the one before it, so a change made
-- by a database administrator shows, unless they recompute every later entry too. Against that, and against entries
-- cut off at the end, the newest hash has to be kept outside the database (step 8).
CREATE TABLE katodoc.audit_logs (
  -- No cascade: an organisation can't be deleted while its log is there.
  org_id         uuid NOT NULL REFERENCES katodoc.organizations (id),
  seq            bigint NOT NULL,
  at             timestamptz NOT NULL,
  actor_type     text NOT NULL CHECK (actor_type IN ('user', 'api_key', 'operator', 'system')),
  actor_id       text NOT NULL,
  action         text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  resource_type  text,
  resource_id    text,
  outcome        text NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed')),
  ip             inet,
  user_agent     text CHECK (length(user_agent) <= 400),
  request_id     text,
  previous_hash  bytea,
  hash           bytea NOT NULL,
  PRIMARY KEY (org_id, seq)
);
CREATE INDEX ON katodoc.audit_logs (org_id, at);
ALTER TABLE katodoc.audit_logs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON katodoc.audit_logs TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
-- Not granted: number, time and hashes, which the database fills in.
GRANT SELECT, INSERT (org_id, actor_type, actor_id, action, resource_type, resource_id, outcome, ip, user_agent, request_id) ON katodoc.audit_logs TO katodoc_app;
GRANT SELECT, DELETE ON katodoc.audit_logs TO katodoc_purge;

-- jsonb, so that no two different entries give the same text. The time in UTC: otherwise it depends on who asks.
CREATE FUNCTION katodoc.audit_hash(e katodoc.audit_logs) RETURNS bytea LANGUAGE sql STABLE AS $$
  SELECT sha256(convert_to(jsonb_build_array(
    e.org_id, e.seq, to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), e.actor_type, e.actor_id, e.action,
    e.resource_type, e.resource_id, e.outcome, host(e.ip), masklen(e.ip), e.user_agent, e.request_id, encode(e.previous_hash, 'hex'))::text, 'UTF8'))
$$;

CREATE FUNCTION katodoc.audit_chain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('katodoc audit ' || NEW.org_id, 0)); -- one entry after the other
  SELECT a.seq, a.hash INTO NEW.seq, NEW.previous_hash FROM katodoc.audit_logs a WHERE a.org_id = NEW.org_id ORDER BY a.seq DESC LIMIT 1;
  NEW.seq := coalesce(NEW.seq, 0) + 1;
  NEW.at := clock_timestamp();
  NEW.hash := katodoc.audit_hash(NEW);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain BEFORE INSERT ON katodoc.audit_logs FOR EACH ROW EXECUTE FUNCTION katodoc.audit_chain();

CREATE FUNCTION katodoc.audit_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'katodoc_purge' THEN
    RETURN NULL; -- the end of the retention time, or of the organisation
  END IF;
  RAISE EXCEPTION 'Entries in the security log can''t be changed' USING ERRCODE = 'KD002';
END $$;
CREATE TRIGGER audit_keep BEFORE UPDATE OR DELETE OR TRUNCATE ON katodoc.audit_logs FOR EACH STATEMENT EXECUTE FUNCTION katodoc.audit_keep();

-- The first entry that was changed, or that follows a missing one. NULL: none. Old entries removed at the end of
-- their retention time are not an error, so the chain is checked from the oldest one left.
CREATE FUNCTION katodoc.audit_first_error() RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT min(c.seq) FROM (
    SELECT a.seq,
      a.hash IS DISTINCT FROM katodoc.audit_hash(a) AS changed,
      lag(a.seq) OVER w AS before,
      a.previous_hash IS DISTINCT FROM lag(a.hash) OVER w AS unlinked
    FROM katodoc.audit_logs a WHERE a.org_id = katodoc.current_org() WINDOW w AS (ORDER BY a.seq)
  ) c WHERE c.changed OR (c.before IS NOT NULL AND (c.unlinked OR c.seq <> c.before + 1))
$$;
GRANT EXECUTE ON FUNCTION katodoc.audit_hash(katodoc.audit_logs), katodoc.audit_first_error() TO katodoc_app, katodoc_purge;
