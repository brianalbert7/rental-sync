// Looks for things that must never be public: feed links, keys, addresses of
// real people, calendar files and databases. It knows common shapes only, so it
// is a safety net and not a reason to skip reading the diff.
//
// Checks the tracked files. With --history, also every line ever committed,
// because publishing a repository publishes its whole past.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FILES = [
  ["a calendar file outside test/fixtures", /^(?!test\/fixtures\/).*\.ics$/i],
  ["a database", /\.(db|sqlite3?)(-wal|-shm)?$/i],
  ["an environment file", /(^|\/)\.env(\.|$)/],
  ["something from private/", /^private\//],
];

// Reserved for examples (RFC 2606, RFC 6761), so they belong to nobody.
const MADE_UP = /(^|\.)(example|test|invalid|localhost|example\.(com|net|org))$/i;

const TEXT = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an access token", /\b(npm_\w{30,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|AKIA[0-9A-Z]{16})\b/],
  ["a signed token", /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\./],
  ["a home folder", /\/(Users|home)\/(?!runner\b)\w+/],
  ["an email address", /[\w.+-]+@((?:[\w-]+\.)+[a-z]{2,})\b/gi],
  [
    "a calendar link",
    /\b(?:https?|webcal):\/\/(?:[^\s/@]*@)?((?:[\w-]+\.)+[a-z]{2,})[^\s"'`<>)]*\.ics\b/gi,
  ],
];

/** What is wrong with a line. Never quotes it: this output ends up in public logs. */
export function problemsIn(line) {
  return TEXT.filter(([, pattern]) => {
    if (!pattern.global) return pattern.test(line);
    return [...line.matchAll(pattern)].some(([, host]) => !MADE_UP.test(host));
  }).map(([what]) => what);
}

export const problemsWithFile = (path) =>
  FILES.filter(([, pattern]) => pattern.test(path)).map(([what]) => what);

function main() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 30 });
  const found = new Set();

  for (const path of git("ls-files", "-z").split("\0").filter(Boolean)) {
    for (const what of problemsWithFile(path)) found.add(`${path}: ${what}`);
    if (!existsSync(path)) continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const what of problemsIn(line)) found.add(`${path}:${i + 1}: ${what}`);
      });
  }

  if (process.argv.includes("--history")) {
    if (git("rev-parse", "--is-shallow-repository").trim() === "true") {
      throw new Error("This clone does not have the whole history.");
    }
    let [commit, path] = ["", ""];
    for (const line of git("log", "--all", "-p", "-m", "--no-color", "--format=commit %h").split(
      "\n",
    )) {
      if (line.startsWith("commit ")) commit = line.slice("commit ".length);
      else if (line.startsWith("+++ ")) {
        path = line.slice("+++ b/".length);
        for (const what of problemsWithFile(path)) found.add(`${commit} ${path}: ${what}`);
      } else if (line.startsWith("+")) {
        for (const what of problemsIn(line)) found.add(`${commit} ${path}: ${what}`);
      }
    }
    const people = new Set(git("log", "--all", "--format=%ae%n%ce").split("\n").filter(Boolean));
    const real = [...people].filter(
      (email) => !/@users\.noreply\.github\.com$|^noreply@/.test(email),
    );
    if (real.length > 0) {
      console.warn(`Note: commits show ${real.length} real email address(es) as author.`);
    }
  }

  for (const problem of found) console.error(problem);
  if (found.size > 0) process.exitCode = 1;
  else console.log("Nothing private found.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
