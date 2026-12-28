/** Every route of the API. A path not in this list doesn't exist. */
import { askRoutes } from "./ask";
import { auditRoutes } from "./audit";
import { documentRoutes } from "./documents";
import { extractRoutes } from "./extract";
import { healthRoutes } from "./health";
import { recordRoutes } from "./records";
import { registerRoutes } from "./register";
import type { Route } from "./route";
import { testRoutes } from "./tests";

export const routes: readonly Route[] = [...healthRoutes, ...askRoutes, ...documentRoutes, ...registerRoutes, ...extractRoutes, ...recordRoutes, ...auditRoutes, ...testRoutes];
