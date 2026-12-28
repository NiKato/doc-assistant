/** One client's workspace while it is open: its settings, its service (index, files, answer memory) and its running jobs. */
import type { AppConfig } from "../src/config";
import type { KnowledgeService } from "../src/service";
import type { Limiter } from "./limiter";
import { RegisterRun } from "./registerRun";

export interface Workspace {
  app: AppConfig;
  service: KnowledgeService;
  registerRun: RegisterRun;
}

export const openWorkspace = (app: AppConfig, service: KnowledgeService, limiter: Limiter): Workspace => ({
  app,
  service,
  registerRun: new RegisterRun(service, (fn) => limiter.run(fn)),
});
