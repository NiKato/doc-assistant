/**
 * Make this folder ready for `npm run serve` on your own computer.
 *   npm run setup           # .env if there is none, local models if they are installed, an admin key, the index
 *   npm run setup:own       # the same, and switch to a folder for your own documents (data/own/docs, ignored by git)
 *   npm run setup:samples   # switch back to the fictional sample documents
 * Settings you made are kept. The key is never printed: terminal output gets copied into chats and tickets.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { withAdminKey } from "../server/adminKey";
import { loadConfig } from "../src/config";
import { createService } from "../src/service";
import { singleOnly } from "./single";
import { storageOrExit } from "./storage";
import { localModels, needsModels, OWN, SAMPLES, setEnv } from "./envFile";
import { printIndexingResult } from "./printIndexing";

const fresh = !existsSync(".env");
const before = await readFile(fresh ? ".env.example" : ".env", "utf8");
let text = before;
singleOnly(parseEnv(text));
console.log(fresh ? "Created .env from .env.example." : "Found your .env.");

let missing: string[] = [];
if (needsModels(text)) {
  const host = (parseEnv(text).OLLAMA_HOST || "http://localhost:11434").replace(/\/+$/, "");
  const installed = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) })
    .then(async (r) => ((await r.json()) as { models: { name: string }[] }).models.map((m) => m.name))
    .catch(() => null);
  const local = localModels(text, installed);
  if ("settings" in local) {
    text = setEnv(text, local.settings);
    console.log(`Using the local models ${local.settings.OLLAMA_MODEL} and ${local.settings.OLLAMA_EMBED_MODEL}: nothing leaves this computer.`);
  } else {
    missing = local.missing;
    if (!installed) console.log(`Ollama doesn't answer at ${host}.`);
  }
}

const choice = process.argv.includes("--own") ? OWN : process.argv.includes("--samples") ? SAMPLES : undefined;
// An empty REGISTER_PATH means "beside the index", so each set of documents keeps its own register.
if (choice) text = setEnv(text, { ...choice, REGISTER_PATH: "" });

const withKey = withAdminKey(text);
text = withKey.text;
if (fresh || text !== before) await writeFile(".env", text, { mode: 0o600 });
await chmod(".env", 0o600); // the file holds a key: only you can read it
console.log(withKey.created ? 'Created an admin key and saved it in .env (ADMIN_API_KEYS, after "admin:").' : "An admin key is already set in .env (ADMIN_API_KEYS).");

if (missing.length) {
  console.log(
    "\nThe app needs a model before it can start. Either:\n" +
      `  local, free:   install and start Ollama (https://ollama.com), then${missing.map((m) => `\n                 ollama pull ${m}`).join("")}\n                 and run this setup again\n` +
      "  cloud, paid:   set ANTHROPIC_API_KEY and VOYAGE_API_KEY in .env; questions and passages are sent to them",
  );
  process.exit(1);
}

const config = loadConfig(parseEnv(text));
await mkdir(config.docsDir, { recursive: true });
// The app's own folder for your documents: closed to other accounts on this computer. A folder you chose is left as it is.
if (resolve(config.docsDir) === resolve(OWN.DOCS_DIR)) await chmod(dirname(OWN.DOCS_DIR), 0o700);
const samples = resolve(config.docsDir) === resolve(SAMPLES.DOCS_DIR);
console.log(`Documents: ${config.docsDir}${samples ? " (fictional samples; for your own: npm run setup:own)" : ""}`);
// An empty folder has nothing to index: the page says how to add the first document.
const storage = await storageOrExit(config);
const empty = !(await storage.folder("documents").list({ deep: true })).some((f) => !f.startsWith("."));
if (!(await storage.index.folder.has(storage.index.name)) && !empty) {
  console.log("Reading them for the first time…\n");
  const service = createService(config);
  const result = await service.sync();
  printIndexingResult(result, service.embedder.id);
  if (result.failures.length) process.exitCode = 1;
}

const copied = process.platform === "darwin" && spawnSync("pbcopy", { input: withKey.key }).status === 0;
if (copied) console.log("\nThe key is on your clipboard: paste it on the sign-in page.");
console.log(
  `\nNext:\n  npm run serve    start the app (restart it if it is running), then open http://127.0.0.1:${parseEnv(text).API_PORT || 8080}` +
    (samples ? "" : `\n                   and add documents in the Documents tab, or put files in ${config.docsDir} and run npm run sync`),
);
