/** Where a workspace keeps its files: a folder of its own under `root`, with nothing in it from another one. */
import { createHmac } from "node:crypto";
import { join } from "node:path";
import type { AppConfig } from "../config";
import { AppError } from "../errors";
import type { WorkspaceRef } from "./context";

/** Ids are made by the app. This is the last check before one becomes part of a path. */
function safeId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new AppError("INPUT", "Not a workspace id.");
  return id;
}

/** Everything of one organisation, and nothing else. */
export const orgDir = (root: string, orgId: string) => join(root, safeId(orgId));

/** For exports of the whole organisation. Workspace ids are UUIDs, so this is none of them. */
export const orgExportsDir = (root: string, orgId: string) => join(orgDir(root, orgId), "exports");

export const workspaceDir = (root: string, ref: WorkspaceRef) => join(orgDir(root, ref.orgId), safeId(ref.workspaceId));

/** `base` with every path and secret that belongs to one workspace replaced; models and limits stay shared. */
export function workspaceConfig(base: AppConfig, root: string, ref: WorkspaceRef): AppConfig {
  const dir = workspaceDir(root, ref);
  const { hashSecret } = base.audit;
  return {
    ...base,
    docsDir: join(dir, "docs"),
    indexPath: join(dir, "index.json"),
    registerPath: join(dir, "obligations.json"),
    records: { ...base.records, dir: join(dir, "records") },
    // One set of data keys per organisation; the workspace is sealed into each file.
    encryption: { ...base.encryption, keysPath: join(orgDir(root, ref.orgId), "data-keys.json"), orgId: ref.orgId, workspaceId: ref.workspaceId },
    traceLogPath: join(dir, "logs", "traces.jsonl"),
    ingestReportDir: join(dir, "logs", "ingest"),
    // The same question must not give the same hash for two organisations.
    audit: { ...base.audit, dir: join(dir, "logs", "audit"), hashSecret: hashSecret && createHmac("sha256", hashSecret).update(`audit:${ref.orgId}`).digest("hex") },
    report: { ...base.report, dir: join(dir, "logs", "reports") },
    preparedAnswersPath: undefined,
  };
}
