/** The malware scan, against a stand-in that speaks clamd's protocol. Not tried with a real ClamAV. */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { ClamAvScanner, createScanner } from "../src/ingest/scan";
import { createService } from "../src/service";
import { FakeLlm } from "./helpers";

const EVIL = "EVIL-TEST-FILE";
let dir: string;
let server: Server;
let address: string;
/** What clamd says instead of a result. */
let says: ((received: number) => string | null) | undefined;
let scans: number;

/** Reads the parts as clamd does: a length, then that many bytes, until a length of 0. */
function clamd(): Server {
  return createServer((socket) => {
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (d: Buffer) => {
      buffer = Buffer.concat([buffer, d]);
      if (buffer.toString("latin1").startsWith("zPING\0")) return void socket.end("PONG\0");
      const command = "zINSTREAM\0";
      if (buffer.length < command.length || !buffer.toString("latin1").startsWith(command)) return;
      const parts: Buffer[] = [];
      for (let at = command.length; at + 4 <= buffer.length; ) {
        const size = buffer.readUInt32BE(at);
        if (size === 0) {
          const file = Buffer.concat(parts);
          scans += 1;
          const answer = says ? says(file.length) : file.includes(EVIL) ? "stream: Test.Evil FOUND" : "stream: OK";
          if (answer !== null) socket.end(`${answer}\0`);
          return;
        }
        if (at + 4 + size > buffer.length) return;
        parts.push(buffer.subarray(at + 4, at + 4 + size));
        at += 4 + size;
      }
    });
  });
}

beforeEach(async () => {
  [says, scans] = [undefined, 0];
  dir = await mkdtemp(join(tmpdir(), "scan-"));
  await mkdir(join(dir, "docs"));
  server = clamd();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  address = `127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

describe("asking clamd", () => {
  it("passes a clean file of any size, and refuses one with malware by its name", async () => {
    const s = new ClamAvScanner(address);
    await s.check();
    for (const size of [0, 1, 65_536, 65_537, 3_000_000]) expect((await s.scan(Buffer.alloc(size, "a"), "a.txt")).by).toBe("clamav");
    await expect(s.scan(Buffer.concat([Buffer.alloc(100_000, "a"), Buffer.from(EVIL)]), "cv.pdf")).rejects.toMatchObject({ code: "MALWARE", message: "cv.pdf was refused: the malware scan found Test.Evil." });
  });

  it("works over a socket file", async () => {
    const local = clamd();
    const path = join(dir, "clamd.sock");
    await new Promise<void>((r) => local.listen(path, r));
    try {
      expect((await new ClamAvScanner(path).scan(Buffer.from("x"), "a.txt")).by).toBe("clamav");
    } finally {
      await new Promise((r) => local.close(r));
    }
  });

  it("takes nothing but a clear OK as a pass", async () => {
    const s = new ClamAvScanner(address, 300);
    for (const answer of ["INSTREAM size limit exceeded. ERROR", "", "OK", "stream: OK FOUND?", "stream: OK\nstream: X FOUND", null]) {
      says = () => answer;
      await expect(s.scan(Buffer.from("x"), "a.txt"), String(answer)).rejects.toMatchObject({ code: "SCAN_UNAVAILABLE" });
    }
    await expect(new ClamAvScanner("127.0.0.1:1", 300).check()).rejects.toMatchObject({ code: "SCAN_UNAVAILABLE" });
  });

  it("is off unless it is set up, and says when its address is missing", () => {
    expect(createScanner(loadConfig({ EMBEDDING_PROVIDER: "local" }).scan).name).toBe("none");
    expect(() => loadConfig({ EMBEDDING_PROVIDER: "local", FILE_SCANNER: "clamav" })).toThrow(/CLAMAV_ADDRESS/);
  });
});

describe("in the app", () => {
  const service = (env: Record<string, string> = { FILE_SCANNER: "clamav", CLAMAV_ADDRESS: address }) =>
    createService(
      loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", DOCS_DIR: join(dir, "docs"), INDEX_PATH: join(dir, "index", "index.json"), TRACE_LOG_PATH: join(dir, "logs", "t.jsonl"), INGEST_REPORT_DIR: join(dir, "logs", "i"), AUDIT_LOG_DIR: join(dir, "logs", "a"), ...env }),
      { llm: new FakeLlm([]) },
    );
  const off = {};
  const put = (name: string, text: string) => writeFile(join(dir, "docs", name), `# ${name}\n\n${text}`);
  const names = async (s: ReturnType<typeof service>) => (await s.documents()).files!.map((f) => [f.source, f.scan?.by ?? null]);

  it("never stores an uploaded file with malware, and never indexes one put in the folder", async () => {
    await put("good.md", "Doors are locked.");
    await put("bad.md", EVIL);
    const svc = service();
    expect((await svc.sync()).failures).toMatchObject([{ source: "bad.md", error: expect.stringContaining("Test.Evil") }]);
    expect(await names(svc)).toEqual([["good.md", "clamav"]]);
    await expect(svc.uploadDocument("worse.md", Buffer.from(EVIL))).rejects.toMatchObject({ code: "MALWARE" });
    expect((await readdir(join(dir, "docs"))).sort()).toEqual(["bad.md", "good.md"]);
    expect(await svc.extractBytes("policy", Buffer.from(EVIL), "x.txt")).toMatchObject({ status: "error", code: "MALWARE" });
    await expect(svc.downloadable("bad.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("scans what was indexed before there was a scanner, once, and drops what it finds", async () => {
    await put("good.md", "Doors are locked.");
    await put("bad.md", EVIL);
    const before = service(off);
    await before.sync();
    expect(await names(before)).toEqual([["bad.md", null], ["good.md", null]]);
    const svc = service();
    expect(await svc.sync()).toMatchObject({ unchanged: 1, failures: [{ source: "bad.md", wasIndexed: true }] });
    expect(await names(svc)).toEqual([["good.md", "clamav"]]);
    const so = scans;
    await svc.sync();
    expect(scans).toBe(so + 1); // only the bad one again
  });

  it("goes on without the scanner for what is there, but takes nothing new and doesn't rebuild", async () => {
    await put("old.md", "Doors are locked.");
    await put("gone.md", "Lamps are off.");
    await service(off).sync();
    const svc = service({ FILE_SCANNER: "clamav", CLAMAV_ADDRESS: "127.0.0.1:1" });
    await put("new.md", "Windows are shut.");
    expect((await svc.sync()).failures).toMatchObject([{ source: "new.md" }]);
    await svc.deleteDocument("gone.md"); // a deletion has to work at any time
    expect(await names(svc)).toEqual([["old.md", null]]);
    await expect(svc.uploadDocument("more.md", Buffer.from("x"))).rejects.toMatchObject({ code: "SCAN_UNAVAILABLE" });
    await expect(svc.ingest()).rejects.toMatchObject({ code: "SCAN_UNAVAILABLE" });
    expect(await names(svc)).toEqual([["old.md", null]]);
  });
});
