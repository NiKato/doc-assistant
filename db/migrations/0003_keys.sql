-- Each organisation's data keys, wrapped by the master key (src/crypto/dataKeys.ts). Useless without it.
CREATE TABLE katodoc.org_keys (
  org_id           uuid NOT NULL REFERENCES katodoc.organizations (id) ON DELETE CASCADE,
  version          integer NOT NULL CHECK (version > 0),
  provider         text NOT NULL,
  provider_key_id  text NOT NULL,
  wrapped          text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, version)
);
ALTER TABLE katodoc.org_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON katodoc.org_keys TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
-- A new master key wraps the same data keys again. Only katodoc_purge can destroy one: that destroys the documents.
GRANT SELECT, INSERT, UPDATE (provider, provider_key_id, wrapped) ON katodoc.org_keys TO katodoc_app;
GRANT SELECT, DELETE ON katodoc.org_keys TO katodoc_purge;
