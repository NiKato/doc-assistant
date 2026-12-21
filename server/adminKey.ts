/** An admin key in the text of a .env file: the one that is there, or a new random one. */
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import { parseKeys } from "./config";

export function withAdminKey(env: string): { text: string; key: string; created: boolean } {
  const existing = parseKeys(parseEnv(env)["ADMIN_API_KEYS"], "ADMIN_API_KEYS")[0];
  if (existing) return { text: env, key: existing.key, created: false };
  const key = randomBytes(20).toString("hex");
  const line = `ADMIN_API_KEYS=admin:${key}`;
  // Fill in the empty setting where there is one, so the file keeps its order and comments.
  const text = /^ADMIN_API_KEYS=.*$/m.test(env) ? env.replace(/^ADMIN_API_KEYS=.*$/m, line) : `${env}${env === "" || env.endsWith("\n") ? "" : "\n"}${line}\n`;
  return { text, key, created: true };
}
