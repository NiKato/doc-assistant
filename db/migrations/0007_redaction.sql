-- Whether personal data is taken out of this workspace's documents before they are indexed (src/ingest/redact.ts).
ALTER TABLE katodoc.workspaces ADD COLUMN redact_personal boolean NOT NULL DEFAULT false;
GRANT UPDATE (redact_personal) ON katodoc.workspaces TO katodoc_app;
