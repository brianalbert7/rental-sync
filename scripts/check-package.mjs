// Installs the packed package into an empty project and uses it the way a host
// would. Catches what unit tests cannot: missing files, wrong exports, broken types.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "rental-sync-"));
const run = (command, args, cwd = dir) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

try {
  const [packed] = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], root),
  );
  const unexpected = packed.files
    .map((file) => file.path)
    .filter((path) => !/^(dist\/.+\.(js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(path));
  for (const { types, default: code } of Object.values(
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports,
  )) {
    for (const path of [types, code].filter(Boolean)) {
      if (!packed.files.some((file) => `./${file.path}` === path))
        throw new Error(`Missing ${path}`);
    }
  }
  if (unexpected.length > 0) throw new Error(`Unexpected files in the package: ${unexpected}`);

  writeFileSync(join(dir, "package.json"), '{"name":"consumer","private":true,"type":"module"}');
  run("npm", ["install", "--no-audit", "--no-fund", join(dir, packed.filename)]);

  writeFileSync(
    join(dir, "use.ts"),
    `import { CalendarUnavailable, findConflicts, readFeed, type FeedReading } from "rental-sync";
import { remoteCalendar } from "rental-sync/fetch";
import { SqliteStore } from "rental-sync/sqlite";
const reading: FeedReading = readFeed("", { propertyTimeZone: "UTC" });
if (reading.status !== "rejected") throw new Error("an empty feed must be rejected");
if (findConflicts([]).length !== 0) throw new Error("no conflicts expected");
const error = await remoteCalendar("http://insecure.example").read().catch((e: unknown) => e);
if (!(error instanceof CalendarUnavailable)) throw new Error("entry points must share one error class");
if ((await new SqliteStore(":memory:").load("a")).blocks.length !== 0) throw new Error("not empty");
`,
  );
  // The examples in the README must compile. These are what the reader supplies.
  const examples = [...readFileSync(join(root, "README.md"), "utf8").matchAll(/```ts\n(.*?)```/gs)];
  if (examples.length === 0) throw new Error("No examples found in the README");
  writeFileSync(
    join(dir, "readme.ts"),
    `import type { DateRange } from "rental-sync";
declare const feedLink: string;
declare const approvedIds: string[];
declare const yourStays: { id: string; nights: DateRange }[];
declare function nightsWeSendTo(sourceId: string): DateRange[];
${examples.map(([, code]) => code).join("\n")}`,
  );
  // No skipLibCheck: the published types must stand on their own.
  for (const [module, resolution] of [
    ["nodenext", "nodenext"],
    ["esnext", "bundler"],
  ]) {
    run(process.execPath, [
      join(root, "node_modules/typescript/bin/tsc"),
      ...["--strict", "--target", "es2022", "--types", "", "--outDir", `out-${resolution}`],
      ...["--module", module, "--moduleResolution", resolution, "use.ts", "readme.ts"],
    ]);
    run(process.execPath, [`out-${resolution}/use.js`]);
  }
  writeFileSync(
    join(dir, "use.cjs"),
    'if (typeof require("rental-sync").planSync !== "function") throw new Error("require failed");',
  );
  run(process.execPath, ["use.cjs"]);
  console.log(`Package works when installed: ${packed.files.length} files, ${packed.size} bytes.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
