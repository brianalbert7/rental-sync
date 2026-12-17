// Compares what the built package offers with the copy in api.txt, so that no
// change to the public API goes unnoticed. Run with --write to accept a change.
import { readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const { exports } = JSON.parse(read("package.json"));

/** The top-level statements of a declaration file, without comments. */
function statements(path) {
  return read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\n/gm, "")
    .split(/^(?=\S)(?!})/m)
    .map((text) => text.trim());
}

function declarationOf(name, path) {
  const start = new RegExp(
    `^export (declare )?(abstract )?(class|const|function|interface|type) ${name}\\b`,
  );
  const found = statements(path).filter((text) => start.test(text));
  if (found.length === 0) throw new Error(`${name} is exported, but ${path} does not declare it`);
  return found.join("\n");
}

function publicApi(path) {
  return statements(path).flatMap((text) => {
    const list = /^export (?:type )?\{([\s\S]*?)\} from "(.+)\.js";$/.exec(text);
    if (list) {
      const source = posix.join(posix.dirname(path), `${list[2]}.d.ts`);
      return list[1]
        .split(",")
        .map((name) => name.replace(/^\s*type /, "").trim())
        .filter(Boolean)
        .map((name) => declarationOf(name, source));
    }
    if (/^export \{\};?$/.test(text) || text.startsWith("import ")) return [];
    if (/^export (declare |interface |type )/.test(text)) return [text];
    if (text.startsWith("export")) throw new Error(`Cannot read this export in ${path}: ${text}`);
    return [];
  });
}

const api = Object.entries(exports)
  .filter(([, target]) => target.types)
  .map(([entry, { types }]) => {
    const path = types.slice(2);
    return `# ${posix.join("rental-sync", entry)}\n\n${publicApi(path).sort().join("\n\n")}\n`;
  })
  .join("\n");

if (process.argv.includes("--write")) {
  writeFileSync(new URL("api.txt", root), api);
  console.log("Wrote api.txt.");
} else if (read("api.txt") !== api) {
  console.error(
    "The public API changed. If you meant it, run `npm run api:accept`, read the difference in\n" +
      "api.txt, and add it to CHANGELOG.md. RELEASING.md says which version number it needs.",
  );
  process.exitCode = 1;
} else {
  console.log("The public API matches api.txt.");
}
