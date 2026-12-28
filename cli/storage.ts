import type { AppConfig } from "../src/config";
import { AppError } from "../src/errors";
import { openStorage, type Storage } from "../src/storage/storage";

/** For commands: the stored files, or one line saying why they can't be opened. */
export async function storageOrExit(config: AppConfig): Promise<Storage> {
  try {
    const storage = openStorage(config);
    await storage.ready();
    return storage;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
