# Verification

Run everything with `npm run verify`. Last run 17 December 2026 on macOS with Node 22.14.

| Check | Result |
|---|---|
| Lint and formatting (Biome) | Pass |
| Types (TypeScript 7, strict) | Pass |
| Tests (Vitest) | 332 pass |
| Coverage | 98% statements, 94% branches |
| Packed package installed in an empty project: `import`, `require`, types | Pass |
| Examples in the README compile against the installed package | Pass |
| Main README example, run from an unrelated project on a public Google calendar (by hand) | Pass |
| Every file version and commit message on `main` searched for secrets, personal data and calendar links, and compared with the author's private application (by hand) | Nothing found |
| Next.js 16.5.2, React 18, TypeScript 5.9: production build that runs a sync with the SQLite store (by hand) | Pass |
| Partial feeds: over a million random reads compared with storing every event (by hand) | Blocked nights: no difference. Published nights: late by up to the grace period in about 1% of histories made to provoke it, see decision 18 |
| `npm audit` | 0 vulnerabilities |
| Tests on Node 24.24 (by hand) | Pass |
| Release rehearsed in a separate clone, staged to a made-up npm server on this machine (by hand) | Pass |
| CI on GitHub, Linux with Node 22 and 24 | Pass, for each push to `main` |
| Release workflow on GitHub | **Not run yet** |
| Public Google holiday calendar, downloaded twice (by hand) | Pass: 317 events, same IDs both times |
| Real Airbnb and Vrbo calendars, read by hand with `inspect-feed` (owner's permission, nothing saved in this repository) | Read completely, no problems reported. Daily reads continue |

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
| Outbound calendars: exact text, dates only, read back correctly | `outbound.test.ts` |
| Never send a site its own blocks; our own events returning | `outbound.test.ts` |
| Cancelled stays do not live on between sites | `loops.test.ts` |
| Conflict reports | `conflicts.test.ts`: "reportConflicts" |
| Stores: atomic saves, revisions, restart | `stores.test.ts`, the same cases for each store |

The download tests use a real HTTPS server on this machine, with a certificate made for each run. They need `openssl`. Only the name lookup, the port and the trusted certificate are replaced.

## Rules checked on generated input

`plan.test.ts` makes 1,000 random sequences of good, damaged and partly readable feeds, with days passing and releases approved at random. After every step:

1. Every night the feed claims is blocked.
2. Only approved nights were opened, none of them in the past, and only after a complete read.
3. Planning the same feed again changes nothing.

`loops.test.ts` simulates two or three sites that import our calendar and leave it out of their own, keep our IDs, use their own ID, or invent a new one each time. In 1,000 random histories of bookings and cancellations, with every release approved:

1. Every real booking is blocked here from the first read.
2. Once things settle, exactly the real bookings are blocked.
3. Each site has been told about every booking it does not know itself.

The same file shows that a cancelled stay does live on when the protection is off, so the test is able to fail.

Range arithmetic and conflict detection are also compared with slow, obvious versions that list every night.

## Do the tests notice mistakes?

Coverage shows which lines ran, not whether a test would fail if they were wrong. So, as a one-time exercise outside `npm run verify`, 26 deliberate bugs were put into a copy of the code, one at a time, in the lines that matter most.

- First run: 22 were caught. Three of the others showed real gaps: approvals when only the nights changed, times just after a clock change, and a pattern that became extremely slow on hostile files. Tests were added.
- Now: 25 are caught. The last removes a check for unclosed sections that ical.js also makes, so behaviour does not change.

Phase 2 repeated this with 25 bugs in the download, storage and retry code. 24 were caught at first; a test was added for the last. The download tests also found a real bug while being written: a timeout in the middle of a file was reported as a file cut short.

Phase 3 repeated it with 22 bugs in the new code. Three survived, and looking at them revealed a real fault: a copy that got a new ID at every read was never treated as real, however long it stayed. The code was corrected, tests were added, and all 22 are now caught.

## The release rehearsal

In a throwaway clone, with the three blockers removed, the workflow's commands were run one by one: the tag check, all checks, packing, and `npm stage publish` with npm 12.2.3 and Node 24 to a small server on this machine that accepts anything. A wrong tag and an unexpected API change were both refused.

The first try showed that packing without building first made a package with no code in it, and nothing complained. Packing now always builds, and the package check fails if an entry point is missing.

Not covered: GitHub running the workflow, npm accepting it, and everything in RELEASING.md under "Setting up, once".

## The demo in a browser

All four stories, approving releases, a feed that is down for 12 hours, booking and clearing were run through the page's own buttons in a Chromium browser. The layout was checked on desktop and phone widths, in dark and light. No console errors. It was not tried in Safari or Firefox, or with a screen reader. This was done by hand.

