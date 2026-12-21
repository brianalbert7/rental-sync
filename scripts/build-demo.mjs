// Builds a demo into one file that needs no server or network: <folder>/dist/index.html.
// The folder is demo (the sandbox) or, with --showcase, showcase (the guided story).
// With --serve, also shows it at http://localhost:4173.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const folder = process.argv.includes("--showcase") ? "showcase" : "demo";
const path = (name) => fileURLToPath(new URL(`../${folder}/${name}`, import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path("main.ts")],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  // ical.js is under MPL-2.0: its notice stays in the file.
  legalComments: "inline",
  write: false,
});
// "</script" inside the code would end the script element early.
const script = outputFiles[0].text.replaceAll("</script", "<\\/script");
const html = readFileSync(path("index.html"), "utf8").replace("/*BUNDLE*/", () => script);
mkdirSync(path("dist"), { recursive: true });
writeFileSync(path("dist/index.html"), html);
console.log(`Built ${folder}/dist/index.html (${Math.round(html.length / 1024)} KB)`);

if (process.argv.includes("--serve")) {
  createServer((_request, response) =>
    response.setHeader("Content-Type", "text/html; charset=utf-8").end(html),
  ).listen(4173, "127.0.0.1", () => console.log("http://localhost:4173"));
}
