/**
 * `npm run setup`: make this folder ready for `npm run serve` on your own computer.
 * Creates .env from .env.example if there is none, and an admin key if none is set. Changes nothing else.
 * The key is never printed: terminal output gets copied into chats and tickets.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { withAdminKey } from "../server/adminKey";

const fresh = !existsSync(".env");
const { text, key, created } = withAdminKey(await readFile(fresh ? ".env.example" : ".env", "utf8"));
if (fresh || created) await writeFile(".env", text, { mode: 0o600 });
await chmod(".env", 0o600); // the file holds a key: only you can read it

console.log(fresh ? "Created .env from .env.example. Check the model settings in it." : "Found your .env.");
console.log(created ? "Created an admin key and saved it in .env (ADMIN_API_KEYS, after \"admin:\")." : "An admin key is already set in .env (ADMIN_API_KEYS).");
const copied = process.platform === "darwin" && spawnSync("pbcopy", { input: key }).status === 0;
if (copied) console.log("The key is on your clipboard: paste it on the sign-in page.");

const index = /^INDEX_PATH=(.+)$/m.exec(text)?.[1]?.trim() ?? "data/index/index.json";
console.log(`\nNext:\n${existsSync(index) ? "" : "  npm run sync     read the documents folder\n"}  npm run serve    start the app, then open http://127.0.0.1:${/^API_PORT=(\d+)/m.exec(text)?.[1] ?? 8080}`);
