/**
 * `npm run build:site`: bundle the case study's scroll scene (three.js, only the parts used) into
 * site/js/scene.js and the pattern behind it into site/js/seal.js and the rolling ball into site/js/route.js, write the saved answers and obligations into the page, make the recorded demo (site/demo/), then refresh the client/ copy of the page, its fonts and its script.
 */
import { cp, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { insertAsk, renderAsk } from "./site/ask";
import { buildDemo } from "./site/demo-page";
import { insertDuties, renderDuties } from "./site/duties";

await build({
  entryPoints: ["scripts/site/scene.js", "scripts/site/seal.js", "scripts/site/route.js"],
  outdir: "site/js",
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  legalComments: "eof",
  logLevel: "info",
});
await writeFile("site/index.html", insertDuties(insertAsk(await readFile("site/index.html", "utf8"), await renderAsk()), await renderDuties()));
await buildDemo();
await cp("site/fonts", "client/fonts", { recursive: true });
await cp("site/js", "client/js", { recursive: true });
await cp("site/index.html", "client/katocode-case-study.html");
