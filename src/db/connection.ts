import { isAbsolute } from "node:path";
import pg, { type Client } from "pg";
import { AppError } from "../errors";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];

/**
 * The address as `pg` understands it, or an error that says what is wrong without repeating it: it holds a password.
 * Left-out parts are refused, because `pg` would fill them from PGHOST and the like, and reach some other database.
 */
export function checkedUrl(url: string, setting: string): string {
  let parsed: URL;
  let client: Client;
  try {
    parsed = new URL(url);
    if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new Error("not a postgres address");
    client = new pg.Client({ connectionString: url });
  } catch {
    throw new AppError("CONFIG", `${setting} must look like postgresql://user:password@host:5432/database?sslmode=verify-full`);
  }
  if (!parsed.username || !parsed.hostname || parsed.pathname.length < 2) throw new AppError("CONFIG", `${setting} must name the user, the host and the database.`);
  const host = client.host.replace(/^\[|\]$/g, "");
  if (LOCAL_HOSTS.includes(host) || isAbsolute(host)) return url;
  if (!client.ssl || (typeof client.ssl === "object" && client.ssl.rejectUnauthorized === false)) {
    throw new AppError("CONFIG", `${setting} is on another computer (${host}), so the connection must be encrypted and the server's certificate checked: add ?sslmode=verify-full`);
  }
  return url;
}
