/** One client's workspace while it is open: its settings, its service (index, files, answer memory) and its running jobs. */
import type { AppConfig } from "../src/config";
import type { KnowledgeService } from "../src/service";
import type { ModelQueue } from "./modelQueue";
import { RegisterRun } from "./registerRun";

export interface Workspace {
  app: AppConfig;
  service: KnowledgeService;
  registerRun: RegisterRun;
  queue: ModelQueue;
}

export const openWorkspace = (app: AppConfig, service: KnowledgeService, queue: ModelQueue): Workspace => ({
  app,
  service,
  registerRun: new RegisterRun(service, (fn) => queue.run("extractions", fn)),
  queue,
});
