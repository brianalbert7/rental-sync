import { describe, expect, it } from "vitest";
// @ts-expect-error A script, so it has no types.
import { problemsIn, problemsWithFile } from "../scripts/check-private.mjs";

// Put together here, so that this file does not trip the check itself.
const at = "@";
const real = `calendars.real-site${"."}com`;

describe("the check for private things", () => {
  it.each([
    ["an email address", `by someone${at}real-site.com`],
    ["an email address", `fine${at}a.example but someone${at}real-site.com`],
    ["a calendar link", `https:${"//"}${real}/ical/123.ics?s=secret`],
    ["a calendar link", `https:${"//"}me:pw${at}${real}/123.ics`],
    ["a calendar link", `webcal:${"//"}${real}/123.ics`],
    ["a private key", `-----BEGIN RSA ${"PRIVATE"} KEY-----`],
    ["an access token", `npm_${"a1".repeat(18)}`],
    ["a signed token", `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.sig`],
    ["a home folder", `/${"Users"}/someone/file`],
  ])("finds %s", (what, line) => {
    expect(problemsIn(line)).toContain(what);
  });

  it.each([
    `UID:one${at}site.example`,
    "https://calendar.example/feed.ics",
    "https://a.test/x.ics",
    "https://127.0.0.1/a.ics",
    "https://www.airbnb.com/help/article/99",
    "uses: actions/checkout@3d3c42e5",
  ])("allows %s", (line) => {
    expect(problemsIn(line)).toEqual([]);
  });

  it("looks at file names", () => {
    expect(problemsWithFile("test/fixtures/a.ics")).toEqual([]);
    expect(problemsWithFile("src/index.ts")).toEqual([]);
    for (const path of ["a.ics", "x/b.ICS", "calendars.db", "a.sqlite-wal", ".env", "private/x"]) {
      expect(problemsWithFile(path)).toHaveLength(1);
    }
  });
});
