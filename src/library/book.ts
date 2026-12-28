/**
 * What is known about a workspace's documents besides the files: who may read each one, who uploaded it and when.
 * Only a server for several organisations has one (src/tenancy/documentBook.ts). Without it, everybody reads everything.
 */
import type { AuditContext } from "../observability/audit";
import type { Role } from "../tenancy/permissions";
import type { Actor } from "../tenancy/securityLog";

/** Who is asking. Without a role they are nobody in particular, and see only what is open to all. */
export interface Reader extends AuditContext {
  role?: Role;
  from?: Actor["from"];
}

export type Access = "workspace" | "restricted";

export interface DocumentVersion {
  version: number;
  sha256: string;
  bytes: number;
  uploadedAt: string;
  /** The person's name, or the access key's label. Null: they are no longer known. */
  uploadedBy: string | null;
}

export interface DocumentDetails {
  access: Access;
  status: "indexing" | "ready" | "failed" | "archived";
  /** Newest first. */
  versions: DocumentVersion[];
}

export interface DocumentAccess {
  source: string;
  access: Access;
  readers: { id: string; name: string }[];
}

export interface DocumentBook {
  /** A list of what may be read, not of what may not: a document that isn't in the book is for owners and admins only. */
  readable(who: Reader): Promise<ReadonlySet<string> | "all">;
  /**
   * Before a file is stored, so that a restricted one is never open for a moment, and one that is too much for the
   * organisation's limits is refused. `undo`: it was not stored after all.
   */
  prepare(source: string, restricted: boolean, bytes: number): Promise<{ undo(): Promise<void> }>;
  uploaded(who: Reader, source: string, file: { sha256: string; bytes: number }): Promise<void>;
  /** After each indexing: where every document stands. */
  indexed(now: { ready: string[]; failed: string[]; archived: string[] }): Promise<void>;
  removed(who: Reader, sources: string[]): Promise<void>;
  details(): Promise<Map<string, DocumentDetails>>;
  access(source: string): Promise<DocumentAccess>;
  /** The whole list of readers each time. Owners and admins read everything and needn't be on it. */
  setAccess(who: Reader, source: string, access: Access, readers: string[]): Promise<DocumentAccess>;
  /** Written before the file is sent: no entry, no download. */
  downloaded(who: Reader, source: string): Promise<void>;
  /** Names of people and labels of access keys, by the ids that logs and decisions are kept under. Unknown ones are left out. */
  names(ids: string[]): Promise<Record<string, string>>;
  redactsPersonal(): Promise<boolean>;
  setRedactsPersonal(who: Reader, on: boolean): Promise<void>;
}
