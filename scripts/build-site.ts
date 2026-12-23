/**
 * `npm run build:site`: bundle the case study's scroll scene (three.js, only the parts used) into
 * site/js/scene.js, write the saved answers into the page, make the recorded demo (site/demo/), then refresh the client/ copy of the page, its fonts and its script.
 */
import { cp, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { insertAsk, renderAsk } from "./site/ask";
import { buildDemo } from "./site/demo-page";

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
await writeFile("site/index.html", insertAsk(await readFile("site/index.html", "utf8"), await renderAsk()));
await buildDemo();
await cp("site/fonts", "client/fonts", { recursive: true });
await cp("site/js", "client/js", { recursive: true });
await cp("site/index.html", "client/katocode-case-study.html");
