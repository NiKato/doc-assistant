/**
 * `npm run build:site`: bundle the case study's scroll scene (three.js, only the parts used) into
 * site/js/scene.js, then refresh the client/ copy of the page, its fonts and its script.
 */
import { cp } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["scripts/site/scene.js"],
  outfile: "site/js/scene.js",
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  legalComments: "eof",
  logLevel: "info",
});
await cp("site/fonts", "client/fonts", { recursive: true });
await cp("site/js", "client/js", { recursive: true });
await cp("site/index.html", "client/katocode-case-study.html");
