/**
 * What a server for several organisations does by itself, whether anybody uses it or not: deletes what is past its
 * time, ends exports after a day and organisations after seven, and writes down the newest hash of each security log.
 * A problem with one organisation is reported and doesn't stop the others.
 */
import { existsSync } from "node:fs";
import type { AppConfig } from "../src/config";
import type { Database, EveryOrganization } from "../src/db/database";
import { pruneAuditLogs } from "../src/observability/audit";
import { workspaceDir } from "../src/tenancy/layout";
import type { Exports } from "../src/tenancy/exports";
import { daysKept, finishDeletion, purgeLog, retentionOf } from "../src/tenancy/lifecycle";
import { noteNewestHash } from "../src/tenancy/logReview";
import type { WorkspaceRegistry } from "../src/tenancy/registry";
import { deletedMail, type Mailer } from "./auth/email";
import type { Workspace } from "./workspace";

export interface HousekeepingDeps {
  db: Database;
  root: string;
  app: Pick<AppConfig, "audit" | "records">;
  workspaces: WorkspaceRegistry<Workspace>;
  exports: Exports;
  mailer: Mailer;
  /** Expired sessions and links. */
  removeExpired: () => Promise<void>;
  log: (line: Record<string, unknown>) => void;
}

const DAY = 86_400_000;
export const EVERY_MS = 3_600_000;

export function openHousekeeping({ db, root, app, workspaces, exports, mailer, removeExpired, log }: HousekeepingDeps) {
  /** When each organisation, and the accounts (""), had their turn of the daily part. After a restart it is done again, which changes nothing. */
  const last = new Map<string, number>();
  let running: Promise<void> | undefined;

  const daily = async (who: string, work: () => Promise<void>) => {
    if (Date.now() - (last.get(who) ?? 0) < DAY - EVERY_MS / 2) return;
    await work();
    last.set(who, Date.now()); // not if it failed: then it is tried again in an hour
  };
  const attempt = async (what: string, organization: string | undefined, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (err) {
      log({ level: "error", msg: `${what} failed`, ...(organization && { organization }), error: String(err) });
    }
  };

  /** Also in workspaces that nobody uses. One that was never opened has no folder, and nothing to delete. */
  async function retention({ orgId, workspaceIds }: EveryOrganization): Promise<void> {
    const own = await db.withTenant({ orgId }, (tx) => retentionOf(tx, orgId));
    const [questions, records] = [daysKept(own.questions, app.audit.retentionDays), daysKept(own.records, app.records.retentionDays)];
    if (questions > 0 || records > 0) {
      for (const workspaceId of workspaceIds) {
        if (!existsSync(workspaceDir(root, { orgId, workspaceId }))) continue;
        const [files, count] = await workspaces.use({ orgId, workspaceId }, (w) => Promise.all([pruneAuditLogs(w.service.storage.folder("audit"), questions), w.service.pruneRecords(records)]));
        if (files.length || count) log({ level: "info", msg: "past retention, deleted", workspace: workspaceId, auditFiles: files.length, records: count });
      }
    }
    const entries = await purgeLog(db, orgId);
    if (entries) log({ level: "info", msg: "past retention, deleted", organization: orgId, securityLogEntries: entries });
  }

  async function finish({ orgId }: EveryOrganization): Promise<void> {
    if (!workspaces.close(orgId) || exports.underWay(orgId)) return; // something of it is still running: next time
    const done = await finishDeletion(db, root, orgId);
    if (!done) return;
    const { receipt, owners } = done;
    last.delete(orgId);
    log({ level: "info", msg: "organization deleted", ...receipt });
    for (const o of owners) await attempt("email", undefined, () => mailer.send(deletedMail(o.email, receipt)));
  }

  async function round(): Promise<void> {
    await attempt("removing expired sessions", undefined, () => daily("", removeExpired));
    for (const org of await db.find.everyOrganization()) {
      const { orgId } = org;
      if (org.status === "deleting") {
        await attempt("deletion", orgId, () => finish(org));
        continue;
      }
      await attempt("removing expired exports", orgId, () => exports.removeExpired(orgId));
      await attempt("daily work", orgId, () => daily(orgId, async () => {
        await retention(org);
        // Last, so that it knows which entries are gone because their time was over.
        const note = await noteNewestHash(db, root, orgId);
        if (note) log({ level: "info", msg: "security log", organization: orgId, entry: note.newest, hash: note.hash });
      }));
    }
  }

  return {
    /** One round. A second call while one is running waits for that one. */
    run: (): Promise<void> => (running ??= attempt("housekeeping", undefined, round).finally(() => (running = undefined))),
  };
}
