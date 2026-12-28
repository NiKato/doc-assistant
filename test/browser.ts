/** What a person has in front of a server for several organisations: a browser and an authenticator app. */
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { expect } from "vitest";

export const SITE = "https://katodoc.test";
export const PASSWORD = "correct horse battery";

/** What an authenticator app does with the address in the QR code (RFC 6238). */
export function appCode(uri: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...new URL(uri).searchParams.get("secret")!.replace(/=+$/, "")].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", secret).update(step).digest();
  return String((mac.readUInt32BE(mac.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
export interface Answer {
  status: number;
  /** Parsed if it is JSON, text otherwise. */
  body: any;
  headers: Record<string, string | string[] | undefined>;
  cookies: string[];
}

/** Keeps cookies, sends the page's Origin. Bytes go out as they are, everything else as JSON. */
export class Browser {
  jar = new Map<string, string>();
  constructor(private readonly port: () => number, readonly ip = "198.51.100.7") {}
  send(method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<Answer> {
    const all = {
      "x-forwarded-proto": "https", "x-forwarded-for": this.ip, "user-agent": "test browser",
      ...(method !== "GET" && { origin: SITE }), ...(body !== undefined && !Buffer.isBuffer(body) && { "content-type": "application/json" }),
      ...(this.jar.size && { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") }), ...headers,
    };
    return new Promise((resolve, reject) => {
      const req = httpRequest({ port: this.port(), host: "127.0.0.1", method, path, headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        const cookies = res.headers["set-cookie"] ?? [];
        for (const c of cookies) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(c)!;
          if (/max-age=0/i.test(c)) this.jar.delete(name!);
          else this.jar.set(name!, value!);
        }
        resolve({ status: res.statusCode!, body: /^application\/json/.test(res.headers["content-type"] ?? "") ? JSON.parse(text) : text || undefined, headers: res.headers, cookies });
      });
      req.on("error", reject);
      req.end(body === undefined || typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  }
  get = (path: string) => this.send("GET", path);
  post = (path: string, body: unknown = {}) => this.send("POST", path, body);
  del = (path: string) => this.send("DELETE", path);
  async signIn(email: string, password = PASSWORD) {
    const a = await this.post("/auth/sign-in", { email, password });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    return a;
  }
}
