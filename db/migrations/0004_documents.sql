-- Which documents a workspace has, their versions, and who may read a restricted one. The files, and all text from
-- them, stay in encrypted storage; what is here in readable form is the file name, the size and the dates.
CREATE TABLE katodoc.documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  source        text NOT NULL CHECK (length(source) BETWEEN 1 AND 1000), -- path inside the workspace
  access        text NOT NULL DEFAULT 'workspace' CHECK (access IN ('workspace', 'restricted')),
  status        text NOT NULL CHECK (status IN ('scanning', 'indexing', 'ready', 'failed', 'archived')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, source),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, workspace_id) REFERENCES katodoc.workspaces (org_id, id) ON DELETE CASCADE
);
CREATE INDEX ON katodoc.documents (org_id, workspace_id);

CREATE TABLE katodoc.document_versions (
  org_id       uuid NOT NULL,
  document_id  uuid NOT NULL,
  version      integer NOT NULL CHECK (version > 0),
  sha256       bytea NOT NULL CHECK (octet_length(sha256) = 32),
  bytes        bigint NOT NULL CHECK (bytes >= 0),
  uploaded_by  text NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, version),
  FOREIGN KEY (org_id, document_id) REFERENCES katodoc.documents (org_id, id) ON DELETE CASCADE
);

CREATE TABLE katodoc.document_grants (
  org_id       uuid NOT NULL,
  document_id  uuid NOT NULL,
  user_id      text NOT NULL,
  PRIMARY KEY (org_id, document_id, user_id),
  FOREIGN KEY (org_id, document_id) REFERENCES katodoc.documents (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES katodoc.memberships (org_id, user_id) ON DELETE CASCADE
);

ALTER TABLE katodoc.documents         ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.document_versions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE katodoc.document_grants   ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON katodoc.documents         TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.document_versions TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
CREATE POLICY tenant ON katodoc.document_grants   TO katodoc_app, katodoc_purge USING (org_id = katodoc.current_org()) WITH CHECK (org_id = katodoc.current_org());
GRANT SELECT, INSERT, UPDATE (access, status), DELETE ON katodoc.documents         TO katodoc_app;
GRANT SELECT, INSERT                                  ON katodoc.document_versions TO katodoc_app;
GRANT SELECT, INSERT, DELETE                          ON katodoc.document_grants   TO katodoc_app;
GRANT SELECT, DELETE ON katodoc.documents, katodoc.document_versions, katodoc.document_grants TO katodoc_purge;
