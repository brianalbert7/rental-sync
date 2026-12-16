# Verification

Run everything with `npm run verify`. Last run 16 December 2026 on macOS with Node 22.14.

| Check | Result |
|---|---|
| Lint and formatting (Biome) | Pass |
| Types (TypeScript 7, strict) | Pass |
| Tests (Vitest) | 124 pass |
| Coverage | 98% statements, 93% branches |
| Packed package installed in an empty project: `import`, `require`, types | Pass |
| Next.js 16.5.2, React 18, TypeScript 5.9: production build that runs a sync (by hand) | Pass |
| `npm audit` | 0 vulnerabilities |
| Tests on Node 24.24 (by hand) | Pass |
| CI on GitHub | **Not run yet** |
| Real calendars | **Not tested yet** |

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
| Failed download changes nothing, link not repeated | `sync.test.ts` |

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

This was a one-time exercise and is not part of `npm run verify`.
