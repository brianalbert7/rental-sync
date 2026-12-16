# Verification

Run everything with `npm run verify`. Last run 16 December 2026 on macOS with Node 22.14.

| Check | Result |
|---|---|
| Lint and formatting (Biome) | Pass |
| Types (TypeScript 7, strict) | Pass |
| Tests (Vitest) | 244 pass |
| Coverage | 98% statements, 93% branches |
| Packed package installed in an empty project: `import`, `require`, types | Pass |
| Next.js 16.5.2, React 18, TypeScript 5.9: production build that runs a sync with the SQLite store (by hand) | Pass |
| `npm audit` | 0 vulnerabilities |
| Tests on Node 24.24 (by hand) | Pass |
| CI on GitHub | **Not run yet** |
| Public Google holiday calendar, downloaded twice (by hand) | Pass: 317 events, same IDs both times |
| Real Airbnb and Vrbo calendars | **Not tested yet** |

## Required cases

| Requirement | Where |
|---|---|
| Valid and invalid files | `read.test.ts`: "a valid all-day feed", "files that cannot be trusted" |
| All-day events | `read.test.ts`: same nights in any time zone |
| Check-in and check-out | `dates.test.ts`, `read.test.ts`, `conflicts.test.ts` |
| Duplicate event IDs | `read.test.ts`: "identity" |
| Repeated sync | `plan.test.ts`, `sync.test.ts` |
| Modified and removed events | `plan.test.ts`: "changed dates", "removed events" |
| Overlapping blocks | `conflicts.test.ts` |
| Independent sources | `plan.test.ts`, `sync.test.ts` |
| Malformed and incomplete feeds | `read.test.ts`, `plan.test.ts` |
| Time zones and clock changes | `dates.test.ts`, `read.test.ts` |
| Failed download changes nothing, link not repeated | `sync.test.ts`, `download.test.ts` |
| Private addresses, DNS rebinding, redirects | `download.test.ts`: "addresses", "redirects" |
| Size, time, cut-short bodies, certificates | `download.test.ts`: "responses", "time and trust" |
| Retries, recovery, stale feeds, scheduling | `schedule.test.ts` |
| Stores: atomic saves, revisions, restart | `stores.test.ts`, the same cases for each store |

The download tests use a real HTTPS server on this machine, with a certificate made for each run. They need `openssl`. Only the name lookup, the port and the trusted certificate are replaced.

## Rules checked on generated input

`plan.test.ts` makes 1,000 random sequences of good, damaged and partly readable feeds, with days passing and releases approved at random. After every step:

1. Every night the feed claims is blocked.
2. Only approved nights were opened, none of them in the past, and only after a complete read.
3. Planning the same feed again changes nothing.

Range arithmetic and conflict detection are also compared with slow, obvious versions that list every night.

## Do the tests notice mistakes?

Coverage shows which lines ran, not whether a test would fail if they were wrong. So 26 deliberate bugs were put into a copy of the code, one at a time, in the lines that matter most.

- First run: 22 were caught. Three of the others showed real gaps: approvals when only the nights changed, times just after a clock change, and a pattern that became extremely slow on hostile files. Tests were added.
- Now: 25 are caught. The last removes a check for unclosed sections that ical.js also makes, so behaviour does not change.

Phase 2 repeated this with 25 bugs in the download, storage and retry code. 24 were caught at first; a test was added for the last. The download tests also found a real bug while being written: a timeout in the middle of a file was reported as a file cut short.

This was a one-time exercise and is not part of `npm run verify`.
