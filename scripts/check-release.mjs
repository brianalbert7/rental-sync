// Says everything that stands in the way of releasing the version in package.json.
// `node scripts/check-release.mjs v1.2.3` also checks the tag.
// `--notes` prints that version's part of the changelog instead.
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json"));
const { version } = manifest;

const section = read("CHANGELOG.md")
  .split(/^(?=## )/m)
  .find((part) => part.startsWith(`## ${version} `));
const [heading = "", ...lines] = section?.split("\n") ?? [];

if (process.argv.includes("--notes")) {
  console.log(lines.join("\n").trim());
} else {
  const tag = process.argv[2];
  const problems = [
    tag !== undefined && tag !== `v${version}` && `the tag is ${tag}, the version is ${version}`,
    manifest.private && 'package.json still says "private": true',
    // npm refuses to link a package to its source without it.
    !manifest.repository?.url && "package.json has no repository",
    !/^## \S+ \(\d{4}-\d{2}-\d{2}\)$/.test(heading) &&
      `CHANGELOG.md has no heading "## ${version} (date)"`,
  ].filter(Boolean);
  for (const problem of problems) console.error(`Not ready: ${problem}.`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log(`Version ${version} is ready to release.`);
}
