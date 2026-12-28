/**
 * `npm run build`: compile the server and command-line tools to plain JavaScript in dist/, for the
 * container image. Dependencies stay in node_modules (not bundled); the web page is copied as is.
 */
import { cp, rm } from "node:fs/promises";
import { build } from "esbuild";

const entries = {
  serve: "server/main.ts",
  sync: "cli/sync.ts",
  ingest: "cli/ingest.ts",
  ask: "cli/ask.ts",
  extract: "cli/extract.ts",
  audit: "cli/audit.ts",
  models: "cli/models.ts",
  report: "cli/report.ts",
  encryption: "cli/encryption.ts",
  migrate: "cli/migrate.ts",
  organization: "cli/organization.ts",
  eval: "evals/run.ts",
  // Started by the server itself (src/ingest/isolated.ts), not from the command line.
  "parse-worker": "src/ingest/parseWorker.ts",
};

await rm("dist", { recursive: true, force: true });
await build({
  entryPoints: entries,
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  // What only one of the two ways to start needs (server/main.ts) goes into files of its own.
  splitting: true,
  chunkNames: "chunk-[hash]",
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  logLevel: "info",
});
// server/app.ts serves the page from join(import.meta.dirname, "ui"), which is dist/ once bundled.
await cp("server/ui", "dist/ui", { recursive: true });
