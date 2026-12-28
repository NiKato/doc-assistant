import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addressKey, Attempts, LIMITS } from "../server/auth/attempts";
import { tenancy } from "../src/config";
import { accountsConfig, multiConfig } from "../server/auth/config";
import { inviteMail, mailSettings, openMailer, resetMail } from "../server/auth/email";
import { clientIp } from "../server/security";

const good = {
  DATABASE_URL: "postgresql://u:p@localhost/kd", PUBLIC_URL: "https://docs.example.com", AUTH_SECRET: "Zk3v9Qp1Lx7Wm5Rt8Yb2Zk3v9Qp1Lx7Wm5Rt8Yb2", TRUST_PROXY: "true",
  SMTP_URL: "smtps://user:p%40ss@smtp.example.com", MAIL_FROM: "katodoc@example.com",
};
const invite = { email: "nia@example.com", token: "TOKEN", expiresAt: new Date("2027-01-04T10:00:00Z") };

describe("settings for several organisations", () => {
  it("starts the single app unless told otherwise, and stops at a typo", () => {
    expect([tenancy({}), tenancy({ TENANCY: " " }), tenancy({ TENANCY: "single" }), tenancy({ TENANCY: "multi" })]).toEqual(["single", "single", "single", "multi"]);
    expect(() => tenancy({ TENANCY: "mutli" })).toThrow(/"single" or "multi"/);
  });
  it("takes a complete set", () => {
    expect(multiConfig(good)).toEqual({
      databaseUrl: good.DATABASE_URL, publicUrl: "https://docs.example.com", secure: true, secret: good.AUTH_SECRET, host: "127.0.0.1", port: 8080,
      mail: { from: "katodoc@example.com", smtp: { host: "smtp.example.com", port: 465, secure: true, requireTLS: false, auth: { user: "user", pass: "p@ss" } } },
    });
    expect(accountsConfig({ ...good, PUBLIC_URL: "http://localhost:8080/", SMTP_URL: "", MAIL_FOLDER: "mail" })).toMatchObject({ publicUrl: "http://localhost:8080", secure: false, mail: { folder: "mail" } });
  });
  it("refuses what would be unsafe or can't work, and says why without repeating a secret", () => {
    const bad: [Record<string, string | undefined>, RegExp][] = [
      [{ DATABASE_URL: "" }, /DATABASE_URL/],
      [{ PUBLIC_URL: "" }, /PUBLIC_URL/], [{ PUBLIC_URL: "docs.example.com" }, /PUBLIC_URL/], [{ PUBLIC_URL: "https://docs.example.com/app" }, /nothing after/], [{ PUBLIC_URL: "http://docs.example.com" }, /https/],
      [{ PUBLIC_URL: "http://localhost.example.com" }, /https/],
      [{ AUTH_SECRET: undefined }, /AUTH_SECRET/], [{ AUTH_SECRET: "tooshortsecret" }, /openssl/], [{ AUTH_SECRET: "a".repeat(40) }, /random/],
      [{ TRUST_PROXY: undefined }, /proxy/], [{ API_PORT: "http" }, /API_PORT/],
      [{ SMTP_URL: "" }, /SMTP_URL/], [{ SMTP_URL: "", MAIL_FOLDER: "mail" }, /SMTP_URL/], [{ MAIL_FROM: "katodoc" }, /MAIL_FROM/],
      [{ SMTP_URL: "https://user:secretpass@smtp.example.com" }, /must look like/], [{ SMTP_URL: "smtps://user:secretpass@smtp.example.com?tls.rejectUnauthorized=false" }, /must look like/],
      [{ SMTP_URL: "smtps://user:secretpass%@smtp.example.com" }, /special characters/],
    ];
    for (const [change, why] of bad) {
      let message = "accepted";
      try { multiConfig({ ...good, ...change }); } catch (err) { message = (err as Error).message; }
      expect(message, JSON.stringify(change)).toMatch(why);
      expect(message).not.toMatch(/secretpass|tooshortsecret/);
    }
  });
  it("never sends a mail password unencrypted to another computer", () => {
    const smtp = (url: string) => (mailSettings({ SMTP_URL: url, MAIL_FROM: "k@example.com" }, false) as { smtp: { port: number; secure: boolean; requireTLS: boolean } }).smtp;
    expect(smtp("smtp://u:p@smtp.example.com")).toMatchObject({ port: 587, secure: false, requireTLS: true });
    expect(smtp("smtps://u:p@smtp.example.com:2465")).toMatchObject({ port: 2465, secure: true });
    expect(smtp("smtp://127.0.0.1:1025")).toMatchObject({ port: 1025, requireTLS: false });
  });
});

describe("emails", () => {
  it("say what they are for, with the token where no server sees it", () => {
    const mail = inviteMail("https://docs.example.com", invite, "Acme d.o.o.");
    expect(mail.subject).toBe("Your invite to Acme d.o.o. on KatoDoc");
    expect(mail.text).toContain("https://docs.example.com/invite#TOKEN");
    expect(mail.text).toContain("until 2027-01-04");
    expect(resetMail("https://docs.example.com", "a@example.com", "T").text).toContain("https://docs.example.com/reset#T");
  });
  it("don't let an organisation's name add lines or links", () => {
    const { subject, text } = inviteMail("https://docs.example.com", invite, "Win\r\nBcc: x@evil.example\n\nhttps://evil.example/now evil.com");
    expect(subject).not.toMatch(/[\r\n]/);
    expect(`${subject}${text}`.match(/https?:\/\/\S+/g)).toEqual(["https://docs.example.com/invite#TOKEN"]);
    expect(`${subject}${text}`).not.toMatch(/evil\.|@/);
  });

  it("are written to a folder that only this account can read, when trying it out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mail-"));
    try {
      await openMailer({ folder: join(dir, "out") }).send({ to: "a@example.com", subject: "S", text: "T" });
      const [file] = await readdir(join(dir, "out"));
      expect(await readFile(join(dir, "out", file!), "utf8")).toBe("To: a@example.com\nSubject: S\n\nT");
      expect((await stat(join(dir, "out", file!))).mode & 0o077).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /** Just enough of a mail server to be sent to. */
  async function mailServer(): Promise<{ port: number; said: string[]; server: Server }> {
    const said: string[] = [];
    const server = createServer((socket) => {
      let data = false;
      socket.write("220 test\r\n");
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").filter((l, i, all) => l || i < all.length - 1)) {
          said.push(line);
          if (data) { if (line === ".") { data = false; socket.write("250 ok\r\n"); } continue; }
          if (/^DATA/i.test(line)) { data = true; socket.write("354 go\r\n"); }
          else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as { port: number }).port, said, server };
  }
  it("arrive at a mail server, and aren't sent if it can't encrypt but should", async () => {
    const { port, said, server } = await mailServer();
    try {
      await openMailer(mailSettings({ SMTP_URL: `smtp://127.0.0.1:${port}`, MAIL_FROM: "katodoc@example.com" }, true)).send(inviteMail("https://docs.example.com", invite, "Acme"));
      expect(said).toEqual(expect.arrayContaining(["MAIL FROM:<katodoc@example.com>", "RCPT TO:<nia@example.com>", "Subject: Your invite to Acme on KatoDoc", "https://docs.example.com/invite#TOKEN"]));
      said.length = 0;
      const strict = { from: "k@example.com", smtp: { host: "127.0.0.1", port, secure: false, requireTLS: true, auth: { user: "u", pass: "secretpass" } } };
      await expect(openMailer(strict).send({ to: "a@example.com", subject: "S", text: "T" })).rejects.toThrow();
      expect(said.join("\n")).not.toMatch(/AUTH|MAIL FROM|secretpass/);
    } finally {
      server.close();
    }
  });
});

describe("limits on attempts", () => {
  it("start again after their time, forget what was forgiven, and don't grow without end", () => {
    let now = 0;
    const a = new Attempts(() => now, 3);
    const { max, ms } = LIMITS.person;
    for (let i = 0; i < max; i++) a.take("person", "x");
    expect(() => a.take("person", "x")).toThrow(/15 min/);
    a.take("person", "y").forgive();
    now = ms;
    for (let i = 0; i < max; i++) a.take("person", "x").forgive();
    for (let i = 0; i < 100; i++) a.take("person", `z${i}`);
    expect((a as unknown as { counts: Map<string, unknown> }).counts.size).toBeLessThanOrEqual(3);
  });
  it("count a whole IPv6 network as one address", () => {
    const same = ["2001:db8:1:2::1", "2001:0db8:0001:0002:ffff::9", "2001:DB8:1:2:3:4:5:6"].map(addressKey);
    expect(new Set(same)).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(addressKey("2001:db8:1:3::1")).not.toBe(same[0]);
    expect([addressKey("::1"), addressKey("2001:db8::1"), addressKey("198.51.100.7")]).toEqual(["0:0:0:0::/64", "2001:db8:0:0::/64", "198.51.100.7"]);
  });
  it("take the address the proxy saw, not the one the caller claims", () => {
    const req = (remoteAddress: string, forwarded?: string) => ({ socket: { remoteAddress }, headers: { "x-forwarded-for": forwarded } }) as unknown as IncomingMessage;
    const [behind, alone] = [{ publicUrl: "", secure: true }, { publicUrl: "", secure: false }];
    expect(clientIp(req("10.0.0.1", "1.1.1.1, 198.51.100.7"), behind)).toBe("198.51.100.7");
    expect(clientIp(req("::ffff:10.0.0.1"), behind)).toBe("10.0.0.1");
    expect(clientIp(req("127.0.0.1", "1.1.1.1"), alone)).toBe("127.0.0.1");
    expect(clientIp(req("10.0.0.1", "<script>"), behind)).toBe("0.0.0.0");
  });
});
