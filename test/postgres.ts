/** A PostgreSQL server of the tests' own: a new folder, no network port, gone afterwards. It never touches another one. */
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";

/** The programs of the newest version found, or those in PG_BIN. */
export function postgresBin(): string | undefined {
  if (process.env["PG_BIN"]) return process.env["PG_BIN"];
  const versions = ["/usr/local/opt", "/opt/homebrew/opt", "/usr/lib/postgresql"].flatMap((root) =>
    existsSync(root) ? readdirSync(root).map((n) => ({ version: Number(/^(?:postgresql@)?(\d+)$/.exec(n)?.[1] ?? 0), bin: join(root, n, "bin") })) : [],
  );
  const found = versions.filter((v) => v.version >= 14 && existsSync(join(v.bin, "initdb"))).sort((a, b) => b.version - a.version)[0]?.bin;
  return found ?? (process.env["PATH"] ?? "").split(":").find((d) => existsSync(join(d, "initdb")) && existsSync(join(d, "postgres")));
}

export interface TestServer {
  url(user: string, database: string): string;
  /** As the administrator, past every rule: only to prepare and to look. */
  admin<R = Record<string, unknown>>(database: string, sql: string, values?: unknown[]): Promise<R[]>;
  stop(): Promise<void>;
}

export async function startPostgres(bin: string): Promise<TestServer> {
  const root = await mkdtemp(join(tmpdir(), "pg-"));
  const [data, socket] = [join(root, "data"), join(root, "s")];
  await mkdir(socket, { mode: 0o700 });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PG"))), LC_ALL: "C" }; // macOS needs a locale set
  await promisify(execFile)(join(bin, "initdb"), ["-D", data, "-U", "root_admin", "--auth=trust", "-E", "UTF8", "--locale=C", "--no-sync"], { env });
  const child = spawn(join(bin, "postgres"), ["-D", data, "-k", socket, "-c", "listen_addresses=", "-c", "fsync=off"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  child.stderr.on("data", (d) => (said = `${said}${d}`.slice(-2000)));
  const ended = new Promise<void>((r) => child.once("exit", () => r()));
  const kill = () => child.kill("SIGINT");
  process.once("exit", kill);

  const url = (user: string, database: string) => `postgresql://${user}@localhost/${database}?host=${encodeURIComponent(socket)}`;
  const server: TestServer = {
    url,
    async admin<R>(database: string, sql: string, values?: unknown[]) {
      const client = new pg.Client({ connectionString: url("root_admin", database) });
      await client.connect();
      try {
        const result = await client.query<R>(values ? { text: sql, values } : sql);
        return result.rows;
      } finally {
        await client.end();
      }
    },
    async stop() {
      process.off("exit", kill);
      kill();
      await ended;
      await rm(root, { recursive: true, force: true });
    },
  };
  for (let tries = 0; ; tries++) {
    try {
      await server.admin("postgres", "SELECT 1");
      return server;
    } catch (err) {
      if (tries >= 100 || child.exitCode !== null) {
        await server.stop();
        throw new Error(`The test server did not start: ${said}`, { cause: err });
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
