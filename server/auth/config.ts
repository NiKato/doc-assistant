/** Settings for several organisations in one install (TENANCY=multi). A single install needs none of them. */
import { z } from "zod";
import { databaseUrls } from "../../src/config";
import { AppError } from "../../src/errors";
import { type MailSettings, mailSettings } from "./email";

type Env = Record<string, string | undefined>;

export interface AccountsConfig {
  databaseUrl: string;
  /** Where people reach the app: scheme, host and port, nothing after. */
  publicUrl: string;
  secure: boolean;
  /** Signs session cookies and encrypts second factors. Changing it signs everybody out and ends their second factors. */
  secret: string;
  mail: MailSettings;
}

export interface MultiConfig extends AccountsConfig {
  host: string;
  port: number;
}

export const isLocalHost = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

function publicUrl(value: string | undefined): URL {
  const url = URL.parse(value?.trim() ?? "");
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username) {
    throw new AppError("CONFIG", "PUBLIC_URL must be the address people open, like https://docs.example.com, with nothing after it.");
  }
  if (url.protocol === "http:" && !isLocalHost(url.hostname)) throw new AppError("CONFIG", "PUBLIC_URL must start with https://. Plain http is only for trying it on this computer (http://localhost:8080).");
  return url;
}

/** What the server and the operator's command both need. */
export function accountsConfig(env: Env = process.env): AccountsConfig {
  const { url: databaseUrl } = databaseUrls(env);
  if (!databaseUrl) throw new AppError("CONFIG", 'Several organisations need a database: set DATABASE_URL (docs/DEPLOYMENT.md, "Database").');
  const url = publicUrl(env["PUBLIC_URL"]);
  const secret = env["AUTH_SECRET"]?.trim() ?? "";
  if (secret.length < 32 || new Set(secret).size < 10) throw new AppError("CONFIG", "AUTH_SECRET must be at least 32 random characters. To make one: openssl rand -base64 32");
  return { databaseUrl, publicUrl: url.origin, secure: url.protocol === "https:", secret, mail: mailSettings(env, isLocalHost(url.hostname)) };
}

export function multiConfig(env: Env = process.env): MultiConfig {
  const accounts = accountsConfig(env);
  // Without this, everybody would share the proxy's address, and one person's wrong passwords would lock out all.
  if (accounts.secure && env["TRUST_PROXY"]?.trim() !== "true") {
    throw new AppError("CONFIG", "KatoDoc doesn't speak https itself, so for an https address a proxy stands in front. Set TRUST_PROXY=true once that proxy is the only way in and sets X-Forwarded-For and X-Forwarded-Proto itself.");
  }
  const port = z.coerce.number().int().min(0).max(65535).safeParse(env["API_PORT"]?.trim() || 8080);
  if (!port.success) throw new AppError("CONFIG", "API_PORT must be a port number.");
  return { ...accounts, host: env["API_HOST"]?.trim() || "127.0.0.1", port: port.data };
}
