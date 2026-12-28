import { type AppConfig, loadConfig, tenancy } from "../src/config";

/**
 * For a command that works on one organisation's files. With several, DOCS_DIR and INDEX_PATH belong to none of them,
 * and the command would answer from the wrong folder or write to it.
 */
export function singleOnly(env: Record<string, string | undefined> = process.env): void {
  if (tenancy(env) === "single") return;
  console.error("This command is for an installation with one organisation, and .env says TENANCY=multi. With several, use the server.");
  process.exit(1);
}

export function singleConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  singleOnly(env);
  return loadConfig(env);
}
