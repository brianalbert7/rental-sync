# Showcase demo: design notes

The public demo for the portfolio. The existing `demo/` stays as the full sandbox.

## Who it is for

- **A recruiter, in 10 seconds:** "A rental listed on two booking sites can be sold twice, or lose bookings, when the calendars between them go wrong. This keeps them in step and fails safe."
- **An engineering manager, in 2 minutes:** that it handles messy external systems, not only the happy path.
- **A senior integration engineer, in 10 minutes:** the real inputs and outputs, the failure model, and the decisions behind them.

## What is worth showing (checked against the library)

| Capability | Real library behaviour used |
|---|---|
| New booking blocks nights at once, check-out day stays free | `readFeed` → `planSync` adds a block for June 10 to 13 = 3 nights |
| A site that is down changes nothing | `syncSource` → `unavailable`, `http-status 503`, retryable |
| A sign-in page with "200 OK" changes nothing | `rejected`, `not-a-calendar` |
| A file cut off mid-download changes nothing | `rejected`, `malformed` |
| A valid but empty calendar does not reopen everything | Every block waits for approval, `wholeFeedVanished: true` |
| A cancellation waits for a person | `awaitingApproval` with reason `missing`; `approveReleases([id])` then removes it |
| Two guests on the same night are reported | `reportConflicts` gives the overlap and a sentence |
| Times in UTC land on the right night | `DTSTART:20270611T020000Z` → night of June 10 in New York |
| Our own calendar coming back is not a new booking | `ownCalendarIds` → `own-event-skipped` |
| Each site gets its own outbound calendar, dates only | `outboundRanges` + `writeCalendar` ("Not available", no names) |
| Syncing again changes nothing | Second `syncSource` → `unchanged`, 0 changes |

## Three concepts

### A. "The wires": a living system diagram

Two booking sites and the house as nodes. Calendar files travel along animated wires as packets. The visitor sabotages a wire (cut it, send garbage, cancel a booking) and watches the packet reach Rental Sync, get inspected, and either pass or bounce.

- **Clarity:** medium. Pretty, but a recruiter sees packets, not the consequence (a double booking or a lost guest).
- **Originality:** high.
- **Technical credibility:** high for data flow; weak on *why* it matters.
- **Visual quality:** high on desktop; wires are hard to fit on a phone.
- **Recruiter appeal:** medium. Motion without stakes.

### B. "Same incident, two engines": before and after

Every scene runs twice on the same feeds: once through a typical first attempt (trust whatever came back), once through Rental Sync. Side by side, the naive calendar reopens nights in red; Rental Sync holds them. A running score counts nights put at risk.

- **Clarity:** very high. Contrast explains itself.
- **Originality:** medium. Before/after is familiar.
- **Technical credibility:** high *if* the foil is fair. A straw man would hurt with senior engineers.
- **Visual quality:** medium. Two calendars risk looking like a dashboard.
- **Recruiter appeal:** high. A number that goes up on one side and stays at zero on the other.

### C. "Incident console": a postmortem viewer

An on-call style list of incidents. Each opens a replay: raw `.ics` on the left, library output on the right, with a timeline.

- **Clarity:** low for a recruiter.
- **Originality:** low. It is the generic developer dashboard.
- **Technical credibility:** very high.
- **Visual quality:** medium.
- **Recruiter appeal:** low.

## Choice: B's story, A's motion, C's depth, in that order of prominence

**"Six things that go wrong between booking sites."** A short, chaptered story.

1. **The hero answers the 10-second question** with a small live diagram: two sites, wires, the house. One sentence, one button: "Start".
2. **Each chapter is one real-world situation** with one obvious action ("The guest cancels", "Harbor's server goes down"). Pressing it sends a packet along the wire (A), then shows two outcomes side by side (B): "A typical sync" and "Rental Sync", each a strip of nights with a plain verdict.
3. **"Show the engineering"** opens the real input and output for that step (C): the raw calendar text with the fault highlighted, `readFeed` status and issues, the plan, the outbound calendar, and the design decision behind it, linked to `ARCHITECTURE.md`.
4. **A scoreboard** follows you: nights put at risk by the typical sync vs by Rental Sync. It ends on an honest summary, including what Rental Sync cannot do.

### Why this one

- B is the only concept that passes the 10-second test, because it shows a *consequence*.
- A alone is decoration, but as the transition between action and outcome it makes the data flow visible and the action satisfying.
- C alone loses recruiters, but behind a disclosure it is what convinces an engineer it is real.

### Keeping the foil fair

The typical sync is written out in the page, in full (about ten lines), so it can be judged. It is not a straw man:

- It **does** skip a failed download (HTTP error). In the outage chapter both engines are safe, and the page says so. The point lands on the cases that look like success: a sign-in page, a cut file, a valid empty calendar.
- In the cancellation chapter the typical sync gets the right answer, fast, and the page says so. Then it shows why that speed is the same behaviour that reopened nights in the broken-feed chapter: from the feed alone, a cancellation and a glitch look the same.
- Only the Rental Sync side uses library logic. The foil is labelled as a foil.

## Risks I am designing against

- **Too much text.** Each chapter: a headline under 10 words, one sentence, one button. Everything else is behind "Show the engineering".
- **Calendar as dashboard.** Nights are drawn as a single strip of 14 pills, not a month grid. Colour is reserved for meaning: blue booked, amber waiting for you, red at risk.
- **Phone.** The diagram turns vertical, the two outcomes stack, and pills shrink to fit 14 across 340 px.
- **Motion.** Packets are short (under 1 s) and respect `prefers-reduced-motion`.
- **Fiction.** Sites are "Harbor Stays" and "Dune & Door", guests are not named, links are `.example`. Nothing is fetched over the network.

## What testing changed

- **The house moved to Italy.** A UTC time like `22:00Z` only lands on the wrong date east of UTC, so a US house could not show the time-zone bug honestly. In Rome (UTC+2 in summer), local midnight is 22:00 the day before in UTC, which is how some calendars really send it.
- **Before the first sync, nothing is judged.** Booked nights that have not been synced yet were showing as red "at risk", which read as an error before the visitor had done anything. They now show as "booked on a site, not synced yet".
- **Buttons stay disabled for the whole run.** Scene 2 redraws itself mid-run, and its buttons came back clickable while a sync was still going, so a click was lost.
- **Claims were checked against the code.** The 503 verdict no longer promises a scheduled retry (this page calls `syncSource`, not `syncDue`), and the foil is no longer said to "parse dates exactly", since scene 5 shows it doesn't.
- **Phone:** the hero card lost the default `<figure>` margins that squeezed its night strips, and the diagram's text was enlarged.

## Verified outcomes (real library, in the page)

| Scene | Typical sync | Rental Sync |
|---|---|---|
| 1 New booking | June 10–12 blocked | June 10–12 blocked; second run `unchanged`, 0 changes |
| 2 Server error | skipped, safe | `unavailable`, HTTP 503 |
| 2 Sign-in page | 6 booked nights reopened | `rejected`, `not-a-calendar` |
| 2 Cut off | 3 booked nights reopened | `rejected`, `malformed` |
| 2 Empty calendar | 6 booked nights reopened | 2 releases awaiting approval, 6 nights held |
| 3 Cancellation | reopened at once (correct) | held; after approval, released |
| 4 Double booking | blocked, silent | blocked; conflict on June 12 reported |
| 5 UTC times | June 16–18 (one night at risk, one blocked for nobody) | June 17–19 |
| 6 Copying sites | June 10–12 blocked for good | own events skipped; released after approval |

## Running it

`npm run showcase` builds `showcase/dist/index.html` and serves it at http://localhost:4173. For the portfolio, that one file is `projects/rental-sync/demo/index.html`, next to `licenses.txt`. The free-play sandbox (`demo/`, `npm run demo`) is no longer published there: visitors found it confusing, so it stays in the repository for engineers. The old `advanced.html` address forwards to the guided demo.
