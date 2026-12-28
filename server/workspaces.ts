/** The workspaces of a server for several organisations: settings, and opening one with its own files, keys and index. */
import { resolve } from "node:path";
import { z } from "zod";
import { type AppConfig, loadConfig } from "../src/config";
import type { KeyProvider } from "../src/crypto/keyProvider";
import type { Database } from "../src/db/database";
import type { Embedder } from "../src/embeddings/embedder";
import { AppError, toAppError } from "../src/errors";
import { createScanner, type FileScanner } from "../src/ingest/scan";
import type { DocumentBook } from "../src/library/book";
import type { StructuredLlm } from "../src/llm/structuredLlm";
import type { QaResult } from "../src/qa/schema";
import { createService } from "../src/service";
import { assertKeyIsOutside } from "../src/storage/storage";
import { documentBook } from "../src/tenancy/documentBook";
import { orgDir, workspaceConfig } from "../src/tenancy/layout";
import { countSpending, type Defaults, limitDefaults, orgQuota, type Quota } from "../src/tenancy/limits";
import { orgDataKeys } from "../src/tenancy/orgKeys";
import { WorkspaceRegistry } from "../src/tenancy/registry";
import { type ServerLimits, serverLimits } from "./config";
import type { Limiter } from "./limiter";
import { ModelQueue } from "./modelQueue";
import { openWorkspace, type Workspace } from "./workspace";

type Log = (line: Record<string, unknown>) => void;

export interface WorkspacesConfig {
  /** Models, limits and retention, the same for everybody. Its paths are not used: each workspace gets its own. */
  app: AppConfig;
  limits: ServerLimits;
  masterKeyFile: string;
  /** One folder per organisation in it, one per workspace in those. */
  root: string;
  /** How many are kept in memory at once. */
  open: number;
  /** What each organisation may use, unless the operator set something else for it. */
  orgLimits: Defaults;
}

export function workspacesConfig(env: NodeJS.ProcessEnv = process.env): WorkspacesConfig {
  const app = loadConfig(env);
  const { masterKeyFile } = app.encryption;
  if (!masterKeyFile) throw new AppError("CONFIG", "With several organisations everything stored is encrypted: set MASTER_KEY_FILE. To make a key: npm run encryption -- new-key");
  const root = resolve(env["WORKSPACES_DIR"]?.trim() || "data/workspaces");
  assertKeyIsOutside([root], masterKeyFile);
  const open = z.coerce.number().int().positive().safeParse(env["WORKSPACES_OPEN"]?.trim() || 50);
  if (!open.success) throw new AppError("CONFIG", "WORKSPACES_OPEN must be a number above 0.");
  const orgLimits = limitDefaults(env);
  if (orgLimits.spend_micro_usd !== undefined && !app.pricing) throw new AppError("CONFIG", "ORG_MAX_SPEND_USD_PER_MONTH needs the model's prices: set PRICE_INPUT_PER_MTOK and PRICE_OUTPUT_PER_MTOK. With a local model there is nothing to count.");
  return { app, limits: serverLimits(app, env), masterKeyFile, root, open: open.data, orgLimits };
}

/** Codes whose message is about the server: its settings, folders and accounts. For the log, not for a client. */
const OURS = new Set(["CONFIG", "INDEX_MISSING", "INDEX_INCOMPATIBLE", "LLM_AUTH", "LLM_BAD_REQUEST", "LLM_BUDGET", "LLM_UNAVAILABLE", "LLM_API", "EMBEDDING_API", "SCAN_UNAVAILABLE"]);
export function forClient({ code, message }: { code: string; message: string }): string {
  if (!OURS.has(code)) return message;
  if (code.startsWith("INDEX_")) return "The documents of this workspace have to be read again. An admin can start that.";
  // LLM_API is also what an error nobody expected is called (toAppError), a full disk for example.
  if (code === "SCAN_UNAVAILABLE") return "Files can't be checked for malware right now, so none are accepted. Try again later.";
  if (code !== "LLM_API" && code !== "CONFIG") return "The model can't be used right now. If this goes on, tell whoever runs KatoDoc.";
  return "Something is wrong on the server. Tell whoever runs KatoDoc.";
}

/** Errors of a model, the scanner or the database go to the log as they are, and on to the client's answers and logs without what is ours. */
function guarded<A extends unknown[], R>(call: (...args: A) => Promise<R>, log: Log, what = "model"): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await call(...args);
    } catch (err) {
      const e = what === "model" || err instanceof AppError ? toAppError(err) : new AppError("CONFIG", String(err), { cause: err });
      if (!OURS.has(e.code)) throw e;
      log({ level: "error", msg: what, code: e.code, error: e.message });
      throw new AppError(e.code, forClient(e));
    }
  };
}

function guardedBook(book: DocumentBook, log: Log): DocumentBook {
  const g = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => guarded(call, log, "documents in the database");
  return {
    readable: g(book.readable), prepare: g(book.prepare), uploaded: g(book.uploaded), indexed: g(book.indexed), removed: g(book.removed), details: g(book.details),
    names: g(book.names), access: g(book.access), setAccess: g(book.setAccess), downloaded: g(book.downloaded), redactsPersonal: g(book.redactsPersonal), setRedactsPersonal: g(book.setRedactsPersonal),
  };
}

/** What isn't given back or added is only a number that is a little too high or low: no reason to lose an answer. */
function guardedQuota(quota: Quota, log: Log): Quota {
  const minor = (err: unknown) => log({ level: "error", msg: "usage not counted", error: String(err) });
  return {
    reserve: guarded(async (what, amount) => {
      const held = await quota.reserve(what, amount);
      return { giveBack: (n) => held.giveBack(n).catch(minor) };
    }, log, "limits in the database"),
    add: (what, amount) => quota.add(what, amount).catch(minor),
  };
}

export interface WorkspacesDeps {
  config: Pick<WorkspacesConfig, "app" | "root" | "open"> & { orgLimits?: Defaults };
  db: Database;
  master: KeyProvider;
  /** One of each for all workspaces, so that a spending limit stays one limit. They keep nothing of what they are sent. */
  embedder: Embedder;
  llm: StructuredLlm;
  /** Default: as in the settings. */
  scanner?: FileScanner;
  limiter: Limiter;
  log: Log;
}

export function openWorkspaces({ config, db, master, embedder, llm, scanner = createScanner(config.app.scan), limiter, log }: WorkspacesDeps): WorkspaceRegistry<Workspace> {
  const shared = {
    embedder: { id: embedder.id, defaultMinScore: embedder.defaultMinScore, embed: guarded(embedder.embed.bind(embedder), log) } satisfies Embedder,
    llm: {
      model: llm.model,
      generate: guarded(llm.generate.bind(llm), log) as StructuredLlm["generate"],
      ...(llm.prepare && { prepare: guarded(llm.prepare.bind(llm), log) }),
    } satisfies StructuredLlm,
    scanner: { name: scanner.name, scan: guarded(scanner.scan.bind(scanner), log, "malware scan"), check: guarded(scanner.check.bind(scanner), log, "malware scan") } satisfies FileScanner,
  };

  return new WorkspaceRegistry<Workspace>(
    async (ref) => {
      const app = workspaceConfig(config.app, config.root, ref);
      const quota = guardedQuota(orgQuota(db, ref.orgId, config.orgLimits ?? {}), log);
      const models = countSpending(shared, quota, app.pricing, app.llm.maxTokens);
      const service = createService(app, { ...models, scanner: shared.scanner, dataKeys: () => orgDataKeys(db, ref.orgId, orgDir(config.root, ref.orgId), master), book: guardedBook(documentBook(db, ref, config.orgLimits), log) });
      await service.storage.ready();
      await service.startEmpty();
      const ask: typeof service.ask = async (...args) => {
        const result: QaResult = await service.ask(...args);
        if (result.status !== "error" || !OURS.has(result.code)) return result;
        log({ level: "error", msg: "question", code: result.code, traceId: result.traceId, error: result.message });
        return { ...result, message: forClient(result) };
      };
      return openWorkspace(app, { ...service, ask }, new ModelQueue(limiter, { id: ref.orgId, quota }));
    },
    { max: config.open, busy: (w) => w.registerRun.active, stop: (w) => void w.registerRun.stop() },
  );
}
