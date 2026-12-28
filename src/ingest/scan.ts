/**
 * Malware scan: before a file is opened, stored or indexed. "none" says so everywhere ("not scanned"); "clamav" asks a
 * clamd that runs beside the app. If the scanner can't be reached, a new file is refused, not let through.
 */
import { connect } from "node:net";
import type { AppConfig } from "../config";
import { AppError } from "../errors";

/** Kept with an indexed file. A file without one was not scanned. */
export interface ScanMark {
  by: string;
  at: string;
}

export interface FileScanner {
  readonly name: "none" | "clamav";
  /** Null: not scanned, because there is no scanner. Fails with MALWARE, or SCAN_UNAVAILABLE if there is no answer. */
  scan(bytes: Buffer, source: string): Promise<ScanMark | null>;
  /** Fails with SCAN_UNAVAILABLE if files can't be scanned right now. */
  check(): Promise<void>;
}

export const noScanner: FileScanner = { name: "none", scan: async () => null, check: async () => {} };

export const createScanner = (cfg: AppConfig["scan"]): FileScanner => (cfg.scanner === "clamav" ? new ClamAvScanner(cfg.address, cfg.timeoutMs) : noScanner);

/** `address`: "host:port", or the path of a socket. */
export class ClamAvScanner implements FileScanner {
  readonly name = "clamav";
  constructor(
    private readonly address: string,
    private readonly timeoutMs = 60_000,
  ) {}

  async scan(bytes: Buffer, source: string): Promise<ScanMark> {
    const parts: Buffer[] = [Buffer.from("zINSTREAM\0")];
    for (let at = 0; at < bytes.length; at += 65_536) {
      const part = bytes.subarray(at, at + 65_536);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(part.length);
      parts.push(size, part);
    }
    parts.push(Buffer.alloc(4)); // a part of length 0: the end
    const reply = await this.ask(Buffer.concat(parts));
    if (reply === "stream: OK") return { by: this.name, at: new Date().toISOString() };
    const found = /^stream: (.+) FOUND$/.exec(reply)?.[1];
    if (found) throw new AppError("MALWARE", `${source} was refused: the malware scan found ${found}.`);
    // Too large for clamd (StreamMaxLength), or anything else it says: not a pass.
    throw unavailable(`clamd answered "${reply.slice(0, 200)}"`);
  }

  async check(): Promise<void> {
    const reply = await this.ask(Buffer.from("zPING\0"));
    if (reply !== "PONG") throw unavailable(`clamd answered "${reply.slice(0, 200)}"`);
  }

  private ask(message: Buffer): Promise<string> {
    const at = /^(?:\[([^\]]+)\]|([^/:]+)):(\d+)$/.exec(this.address);
    return new Promise((resolve, reject) => {
      const socket = at ? connect({ host: (at[1] ?? at[2])!, port: Number(at[3]) }) : connect({ path: this.address });
      const timer = setTimeout(() => socket.destroy(new Error(`no answer after ${this.timeoutMs} ms`)), this.timeoutMs);
      let reply = "";
      let failed: Error | undefined;
      socket.on("data", (d) => {
        reply += d.toString("utf8");
        if (reply.includes("\0") || reply.length > 4096) socket.destroy();
      });
      // clamd closes the connection halfway through a file that is too large for it; its answer says why.
      socket.on("error", (err) => (failed = err));
      socket.on("close", () => {
        clearTimeout(timer);
        const answer = reply.split("\0")[0]!.trim();
        if (answer) resolve(answer);
        else reject(unavailable(failed?.message ?? "clamd closed the connection without an answer"));
      });
      socket.write(message);
    });
  }
}

const unavailable = (why: string) => new AppError("SCAN_UNAVAILABLE", `The malware scan isn't working, so the file was not accepted (CLAMAV_ADDRESS: ${why}).`);
