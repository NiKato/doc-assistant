/**
 * Starting the app while it already runs: find the copy that holds the port, and replace it if the person at the
 * terminal says so. Only a process that is certainly this app, started from this folder, is ever offered.
 */
import { execFile } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

export interface RunningCopy {
  pid: number;
  started: string;
}

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(cmd, args, { timeout: 5000 }, (_err, stdout) => resolve(stdout.trim())));

/** The command line and folder of `npm run serve` in this project. */
export function isThisApp(command: string, cwd: string, here = process.cwd()): boolean {
  return /(^|\/)node\s.*\sserver\/main\.ts$/.test(command.trim()) && cwd !== "" && cwd === here;
}

/** Null if the port is held by anything else, or if this system has no `lsof` to ask (Windows). */
export async function findRunningCopy(port: number): Promise<RunningCopy | null> {
  const pids = (await run("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"])).split("\n").filter(Boolean);
  if (pids.length !== 1) return null;
  const pid = pids[0]!;
  const [command, folder, started] = await Promise.all([
    run("ps", ["-o", "command=", "-p", pid]),
    run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]),
    run("ps", ["-o", "lstart=", "-p", pid]),
  ]);
  const cwd = folder.split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? "";
  return isThisApp(command, cwd, realpathSync(process.cwd())) ? { pid: Number(pid), started } : null;
}

/** Enter means yes; anything but yes leaves the running copy alone. */
export const saidYes = (answer: string) => /^\s*(y|yes)?\s*$/i.test(answer);

export async function askToReplace(copy: RunningCopy, port: number): Promise<boolean> {
  const at = new Date(copy.started);
  const since = Number.isNaN(at.getTime()) ? "" : ` since ${at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return saidYes(await rl.question(`\nThe app is already running on port ${port}${since}, in another window.\nStop that one and start this one instead? [Y/n] `));
  } catch {
    return false; // Ctrl+C or Ctrl+D at the question
  } finally {
    rl.close();
  }
}

/** Ask it to finish open requests and stop; it gives up on them after 10 seconds. */
export async function stopCopy(pid: number): Promise<boolean> {
  try {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 200));
      process.kill(pid, 0); // throws once it is gone
    }
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** True once a program file is newer than `since`: this process still runs the code from before. */
export function codeChangedSince(since: number, folders: string[]): boolean {
  return folders.some((dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true }).some((f) => f.isFile() && /\.(ts|js|css|html)$/.test(f.name) && statSync(join(f.parentPath, f.name)).mtimeMs > since),
  );
}
