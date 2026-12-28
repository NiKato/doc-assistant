/**
 * Files the app writes hold document text or say what is in the documents, so only the account that runs the app
 * may read them. Whole files are replaced in one step: a reader sees the old or the new one, never half of one.
 */
import { appendFile, chmod, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const OWNER_ONLY = 0o600;

/** `mode` is for a file that already had other permissions somebody chose. */
export async function writePrivate(path: string, content: string | Buffer, mode = OWNER_ONLY): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.tmp`);
  await writeFile(tmp, content, { mode: OWNER_ONLY });
  // Also covers a temporary file left behind by a crash. Some network folders have no permissions to set.
  await chmod(tmp, mode).catch(() => undefined);
  await rename(tmp, path);
}

export async function appendPrivate(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, content, { mode: OWNER_ONLY });
}

/** Files written by earlier versions could be read by every account on the computer. Missing files are skipped. */
export async function makePrivate(paths: string[]): Promise<string[]> {
  const changed: string[] = [];
  for (const path of paths) {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || (info.mode & 0o077) === 0) continue;
    await chmod(path, OWNER_ONLY);
    changed.push(path);
  }
  return changed;
}
