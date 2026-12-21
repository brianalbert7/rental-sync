/**
 * The guided showcase. Two made-up booking sites feed one house in Italy.
 * Every scene runs twice on the same feeds: through the real Rental Sync
 * library, and through a short "typical first attempt" that is printed in
 * full on the page, so the comparison can be judged.
 */

import {
  addDays,
  approveReleases,
  type CalendarDate,
  CalendarUnavailable,
  type DateRange,
  dateRange,
  type ExternalBlock,
  type FeedReading,
  MemoryBlockStore,
  mergeRanges,
  nightsOf,
  type Occupancy,
  occupancyOf,
  outboundRanges,
  type ReleaseProposal,
  reportConflicts,
  type SyncOutcome,
  syncSource,
  toCalendarDate,
  writeCalendar,
} from "../src/index.js";

// ---- The world -----------------------------------------------------------------

const ZONE = "Europe/Rome";
const HOUSE = "casa-lumen";
const FIRST = toCalendarDate("2027-06-08");
const NIGHTS = 14;
const HOUR = 3_600_000;
const START = Date.parse("2027-06-07T08:00:00Z");
const REPO = "https://github.com/brianalbert7/rental-sync/blob/main/ARCHITECTURE.md";

type SiteId = "harbor" | "dune";
type Engine = "rs" | "typical";
type Mode = "ok" | "down" | "page" | "cut" | "empty";

interface Booking {
  readonly id: string;
  readonly nights: DateRange;
  /** Sent as UTC times at local midnight instead of plain dates. */
  readonly utc?: boolean;
}

interface Site {
  readonly id: SiteId;
  readonly name: string;
  bookings: Booking[];
  mode: Mode;
  /** Puts every calendar it imports into its own feed, as some sites do. */
  republishes: boolean;
  /** The calendar each engine last sent this site. */
  received: Record<Engine, string>;
}

interface Call {
  readonly call: string;
  readonly result: string;
  readonly ms: number;
}

interface Trace {
  readonly site: SiteId;
  readonly feed: string | null;
  readonly outcome: SyncOutcome;
  readonly typical: string;
}

interface World {
  readonly sites: Record<SiteId, Site>;
  readonly store: MemoryBlockStore;
  blocks: Record<SiteId, readonly ExternalBlock[]>;
  waiting: Record<SiteId, readonly ReleaseProposal[]>;
  typical: Record<SiteId, readonly DateRange[]>;
  clock: number;
  calls: Call[];
  traces: Trace[];
}

const SITE_NAMES: Record<SiteId, string> = { harbor: "Harbor Stays", dune: "Dune & Door" };
const SITE_IDS: readonly SiteId[] = ["harbor", "dune"];
const OUR_IDS = SITE_IDS.map((id) => `casa-lumen-${id}`);

function newWorld(): World {
  const site = (id: SiteId): Site => ({
    id,
    name: SITE_NAMES[id],
    bookings: [],
    mode: "ok",
    republishes: false,
    received: { rs: "", typical: "" },
  });
  return {
    sites: { harbor: site("harbor"), dune: site("dune") },
    store: new MemoryBlockStore(),
    blocks: { harbor: [], dune: [] },
    waiting: { harbor: [], dune: [] },
    typical: { harbor: [], dune: [] },
    clock: START,
    calls: [],
    traces: [],
  };
}

const june = (from: number, to: number) => dateRange(`2027-06-${pad(from)}`, `2027-06-${pad(to)}`);
const pad = (n: number) => String(n).padStart(2, "0");
const compact = (day: string) => day.replaceAll("-", "");
const now = (w: World) => new Date(w.clock);
const todayOf = (w: World) => toCalendarDate(new Date(w.clock).toISOString().slice(0, 10));

// ---- What the made-up sites publish -------------------------------------------

/** Local midnight in Rome, in June (summer time, UTC+2), written in UTC. */
function utcMidnight(day: CalendarDate): string {
  return `${compact(addDays(day, -1))}T220000Z`;
}

function vevents(text: string): string[] {
  return [...text.matchAll(/BEGIN:VEVENT\r?\n[\s\S]*?END:VEVENT/g)].map((m) => m[0]);
}

function siteCalendar(site: Site, engine: Engine): string {
  const events = site.bookings.flatMap((booking) => {
    const { start, end } = booking.nights;
    const dates = booking.utc
      ? [`DTSTART:${utcMidnight(start)}`, `DTEND:${utcMidnight(end)}`]
      : [`DTSTART;VALUE=DATE:${compact(start)}`, `DTEND;VALUE=DATE:${compact(end)}`];
    return [
      "BEGIN:VEVENT",
      `UID:${booking.id}@${site.id}.example`,
      ...dates,
      "SUMMARY:Reserved",
      "END:VEVENT",
    ];
  });
  const copies = site.republishes ? vevents(site.received[engine]) : [];
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:-//${site.name}//Calendar//EN`,
    ...events,
    ...copies,
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** What a download of the site's feed gives back, given how the site is behaving. */
function download(site: Site, engine: Engine): string {
  const text = siteCalendar(site, engine);
  switch (site.mode) {
    case "down":
      throw new CalendarUnavailable({ code: "http-status", retryable: true, httpStatus: 503 });
    case "page":
      return SIGN_IN_PAGE;
    case "cut":
      return text.slice(0, Math.floor(text.length * 0.62));
    case "empty":
      return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//${site.name}//Calendar//EN\r\nEND:VCALENDAR\r\n`;
    default:
      return text;
  }
}

const SIGN_IN_PAGE = `<!doctype html>
<html><head><title>Sign in · Harbor Stays</title></head>
<body><form action="/login">Your session has expired. Please sign in.</form></body></html>
`;

// ---- The typical first attempt -------------------------------------------------

/** Printed on the page as it is, so it can be judged. Keep the two in step. */
const TYPICAL_CODE = `async function typicalSync(site) {
  const response = await fetch(site.feedUrl);
  if (!response.ok) return;              // skip a failed download

  const text = await response.text();
  const events = text.match(/BEGIN:VEVENT[\\s\\S]*?END:VEVENT/g) ?? [];
  blocked[site.id] = events.map((event) => ({
    start: event.match(/DTSTART[^:]*:(\\d{8})/)[1],
    end:   event.match(/DTEND[^:]*:(\\d{8})/)[1],
  }));                                   // the feed is the truth
}`;

function typicalSync(w: World, site: Site): string {
  let text: string;
  try {
    text = download(site, "typical");
  } catch {
    return "download failed (HTTP 503): skipped, nothing changed";
  }
  const ranges = (text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) ?? []).flatMap((event) => {
    const start = /DTSTART[^:]*:(\d{8})/.exec(event)?.[1];
    const end = /DTEND[^:]*:(\d{8})/.exec(event)?.[1];
    if (!start || !end) return [];
    const day = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return [dateRange(day(start), day(end))];
  });
  w.typical[site.id] = ranges;
  return `read ${ranges.length} event${ranges.length === 1 ? "" : "s"}: the feed is the truth`;
}

// ---- Rental Sync ---------------------------------------------------------------

function occupancies(w: World): Occupancy[] {
  return SITE_IDS.flatMap((id) => w.blocks[id].map((block) => occupancyOf(block, HOUSE)));
}

async function rsSync(w: World, site: Site, approved: readonly string[] = []): Promise<Trace> {
  let feed: string | null = null;
  const started = performance.now();
  const outcome = await syncSource({
    sourceId: site.id,
    propertyTimeZone: ZONE,
    input: {
      read: async () => {
        feed = download(site, "rs");
        return feed;
      },
    },
    store: w.store,
    now: () => now(w),
    approveRelease: approveReleases(approved),
    ownCalendarIds: OUR_IDS,
  });
  const ms = performance.now() - started;
  if ("plan" in outcome) {
    w.waiting[site.id] = outcome.plan.awaitingApproval;
    w.blocks[site.id] = (await w.store.load(site.id)).blocks;
  }
  w.calls.push({ call: `syncSource({ sourceId: "${site.id}" })`, result: brief(outcome), ms });
  return { site: site.id, feed, outcome, typical: "" };
}

function brief(outcome: SyncOutcome): string {
  switch (outcome.status) {
    case "unavailable":
      return `unavailable · ${outcome.failure.code} ${outcome.failure.httpStatus ?? ""}`.trim();
    case "rejected":
      return `rejected · ${outcome.issues.map((issue) => issue.code).join(", ")}`;
    case "superseded":
      return "superseded";
    default: {
      const { changes, awaitingApproval } = outcome.plan;
      return `${outcome.status} · ${changes.length} change${changes.length === 1 ? "" : "s"} · ${awaitingApproval.length} awaiting approval`;
    }
  }
}

/** The calendar each engine sends a site: everything except that site's own nights. */
function sendCalendars(w: World): void {
  const all = occupancies(w);
  for (const id of SITE_IDS) {
    const site = w.sites[id];
    const started = performance.now();
    const ranges = outboundRanges(all, { propertyId: HOUSE, destination: id, today: todayOf(w) });
    site.received.rs = writeCalendar(ranges, { calendarId: `casa-lumen-${id}`, now: now(w) });
    w.calls.push({
      call: `outboundRanges(…, { destination: "${id}" }) → writeCalendar`,
      result: `${ranges.length} range${ranges.length === 1 ? "" : "s"}`,
      ms: performance.now() - started,
    });
    const others = mergeRanges(SITE_IDS.filter((x) => x !== id).flatMap((x) => w.typical[x]));
    site.received.typical = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      ...others.flatMap((r) => [
        "BEGIN:VEVENT",
        `UID:typical-${compact(r.start)}-${compact(r.end)}@sync.example`,
        `DTSTART;VALUE=DATE:${compact(r.start)}`,
        `DTEND;VALUE=DATE:${compact(r.end)}`,
        "SUMMARY:Blocked",
        "END:VEVENT",
      ]),
      "END:VCALENDAR",
      "",
    ].join("\r\n");
  }
}

/** One hourly sync: every site, both engines, then new calendars go out. */
async function round(w: World, approved: readonly string[] = []): Promise<void> {
  w.clock += HOUR;
  for (const id of SITE_IDS) {
    const site = w.sites[id];
    const trace = await rsSync(w, site, approved);
    w.traces.push({ ...trace, typical: typicalSync(w, site) });
  }
  sendCalendars(w);
}

// ---- Reading the result --------------------------------------------------------

type Held = "open" | "waiting" | SiteId | "both" | "typical";

interface Night {
  readonly day: CalendarDate;
  readonly held: Held;
  readonly booked: boolean;
  readonly risk: boolean;
  readonly stuck: boolean;
  readonly clash: boolean;
}

const WINDOW = Array.from({ length: NIGHTS }, (_, i) => addDays(FIRST, i));
const inRange = (day: CalendarDate, { start, end }: DateRange) => start <= day && day < end;

function truth(w: World): Set<CalendarDate> {
  return new Set(
    SITE_IDS.flatMap((id) => w.sites[id].bookings.flatMap((booking) => nightsOf(booking.nights))),
  );
}

function rsNights(w: World): Night[] {
  const booked = truth(w);
  const clashes = reportConflicts(occupancies(w), { today: todayOf(w), nameOf: siteName })
    .filter((conflict) => !conflict.likelyCopy)
    .flatMap((conflict) => conflict.nights);
  return WINDOW.map((day) => {
    const holding = SITE_IDS.filter((id) =>
      w.blocks[id].some(
        (block) =>
          block.ranges.some((r) => inRange(day, r)) &&
          !block.pendingRelease?.ranges.some((r) => inRange(day, r)),
      ),
    );
    const waiting = SITE_IDS.some((id) =>
      w.blocks[id].some((block) => block.pendingRelease?.ranges.some((r) => inRange(day, r))),
    );
    const held: Held =
      holding.length === 2
        ? "both"
        : holding.length === 1
          ? (holding[0] as SiteId)
          : waiting
            ? "waiting"
            : "open";
    const isBooked = booked.has(day);
    return {
      day,
      held,
      booked: isBooked,
      risk: isBooked && held === "open",
      stuck: !isBooked && held !== "open" && held !== "waiting",
      clash: clashes.some((r) => inRange(day, r)),
    };
  });
}

function typicalNights(w: World): Night[] {
  const booked = truth(w);
  const all = SITE_IDS.flatMap((id) => w.typical[id]);
  return WINDOW.map((day) => {
    const blocked = all.some((r) => inRange(day, r));
    const isBooked = booked.has(day);
    return {
      day,
      held: blocked ? "typical" : "open",
      booked: isBooked,
      risk: isBooked && !blocked,
      stuck: !isBooked && blocked,
      clash: false,
    };
  });
}

const siteName = (id: string | null) => (id ? (SITE_NAMES[id as SiteId] ?? id) : "Your own stay");

interface Tally {
  readonly risk: number;
  readonly stuck: number;
  readonly waiting: number;
}

function tally(nights: readonly Night[]): Tally {
  return {
    risk: nights.filter((n) => n.risk).length,
    stuck: nights.filter((n) => n.stuck).length,
    waiting: nights.filter((n) => n.held === "waiting").length,
  };
}

// ---- Words ---------------------------------------------------------------------

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const WEEKDAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "narrow" });
const pretty = (day: CalendarDate) => DAY.format(new Date(day));
/** "June 10–12" for the nights of a range: the check-out day is not a night. */
function nightsText(range: DateRange): string {
  const last = addDays(range.end, -1);
  const a = new Date(range.start);
  const b = new Date(last);
  if (range.start === last) return `June ${a.getUTCDate()}`;
  return `June ${a.getUTCDate()}–${b.getUTCDate()}`;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---- Scenes --------------------------------------------------------------------

interface Option {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
}

interface Verdict {
  readonly typical: string;
  readonly rs: string;
  readonly lesson?: string;
}

interface Scene {
  readonly id: string;
  readonly short: string;
  readonly kicker: string;
  readonly title: string;
  readonly lead: string;
  /** The site whose feed the scene is about, for the diagram. */
  readonly focus: SiteId;
  readonly setup: (w: World) => Promise<void>;
  readonly options?: readonly Option[];
  readonly action: {
    readonly label: string;
    readonly run: (w: World, option: string) => Promise<void>;
  };
  /** A second step, offered after the first: an approval, or a repeat. */
  readonly follow?: {
    readonly label: string;
    readonly kind: "warn" | "ghost";
    readonly run: (w: World) => Promise<void>;
    readonly when?: (w: World) => boolean;
  };
  readonly verdict: (w: World, option: string, followed: boolean) => Verdict;
  readonly why: {
    readonly title: string;
    readonly text: readonly string[];
    readonly anchor: string;
    readonly decision: string;
  };
}

const book = (site: Site, id: string, nights: DateRange, utc = false) => {
  site.bookings.push(utc ? { id, nights, utc } : { id, nights });
};

const approveAll = async (w: World) => {
  const ids = SITE_IDS.flatMap((id) => w.waiting[id].map((proposal) => proposal.id));
  w.clock += 5 * 60_000;
  for (const id of SITE_IDS) {
    if (w.waiting[id].length === 0) continue;
    const trace = await rsSync(w, w.sites[id], ids);
    w.traces.push({ ...trace, typical: "(no approval step)" });
  }
  sendCalendars(w);
};

const SCENES: readonly Scene[] = [
  {
    id: "booking",
    short: "A new booking",
    kicker: "Scene 1 · A normal day",
    title: "A guest books three nights on Harbor Stays",
    lead: "They arrive June 10 and leave June 13. Dune & Door doesn’t know yet, so for now those nights are still for sale there.",
    focus: "harbor",
    setup: async (w) => {
      book(w.sites.harbor, "h-1042", june(10, 13));
    },
    action: { label: "Run the hourly sync", run: (w) => round(w) },
    follow: { label: "Run it again", kind: "ghost", run: (w) => round(w) },
    verdict: (w, _o, followed) => {
      const second = w.traces.at(-2)?.outcome;
      return {
        typical: "Blocked June 10–12 and passed them on to Dune & Door.",
        rs: followed
          ? `Second run: “${second?.status}”, ${plural(changesOf(second), "change")}. Nothing doubled.`
          : "Blocked June 10–12, and sent Dune & Door a calendar saying so. June 13 stays open.",
        lesson: followed
          ? "<strong>Syncing again changes nothing.</strong> Each event is known by its site and its ID, so a retry, a duplicate run or a crash halfway can never add a stay twice."
          : "<strong>Both get the easy day right.</strong> Note June 13: a stay of June 10 to 13 is three nights, because check-out day is free for the next guest. Off by one here and you lose a night or sell it twice.",
      };
    },
    why: {
      title: "Dates are plain calendar days, and the check-out day is not a night",
      text: [
        "A stay is stored as a range of calendar days with an exclusive end, in the property’s own time zone. Never as JavaScript Date objects, which carry a time and a zone and shift by a day in the wrong place.",
        "Each event is identified by its source and its UID, so a repeated sync is idempotent. Saving also needs the revision that was loaded, so two syncs at once cannot overwrite each other.",
      ],
      anchor: "#5-dates-are-text-not-date-objects",
      decision: "Decisions 4, 5 and 8",
    },
  },
  {
    id: "bad-data",
    short: "A bad feed",
    kicker: "Scene 2 · Bad data",
    title: "Harbor Stays has a bad day",
    lead: "Two guests are booked through Harbor: June 10–12 and June 16–18. On the next sync, Harbor’s feed misbehaves. Choose how.",
    focus: "harbor",
    setup: async (w) => {
      book(w.sites.harbor, "h-1042", june(10, 13));
      book(w.sites.harbor, "h-1077", june(16, 19));
      await round(w);
    },
    options: [
      { id: "down", label: "Server error", hint: "HTTP 503, no calendar" },
      { id: "page", label: "A sign-in page", hint: "“200 OK”, but HTML" },
      { id: "cut", label: "Cut off midway", hint: "The download stops early" },
      { id: "empty", label: "An empty calendar", hint: "Valid file, no events" },
    ],
    action: {
      label: "Run the sync",
      run: async (w, option) => {
        w.sites.harbor.mode = option as Mode;
        await round(w);
      },
    },
    verdict: (w, option) => {
      const t = tally(typicalNights(w));
      const reopened = `Reopened ${plural(t.risk, "booked night")}: they are back on sale on Dune & Door.`;
      switch (option) {
        case "down":
          return {
            typical: "The download failed, so it skipped this round. Safe.",
            rs: "Unavailable: HTTP 503, marked as worth retrying. Nothing changed.",
            lesson:
              "<strong>Every sync gets this one right.</strong> A download that fails is easy to spot. Try the other three: they all arrive as a successful download.",
          };
        case "page":
          return {
            typical: `Got “200 OK” with no events in it. ${reopened}`,
            rs: "Rejected: “The file is not an iCalendar file.” Nothing changed.",
            lesson:
              "<strong>The dangerous failures look like success.</strong> An expired session, a captive portal or a maintenance page all come back as “200 OK”.",
          };
        case "cut":
          return {
            typical: `Read the events that arrived and treated the rest as gone. ${reopened}`,
            rs: "Rejected: “The file is cut short or its sections do not match up.” Nothing changed.",
            lesson:
              "<strong>Half a file is not a smaller calendar.</strong> Rental Sync checks that the file is whole before it believes any of it.",
          };
        default:
          return {
            typical: `A valid calendar with nothing in it. ${reopened}`,
            rs: "Read it, and found every stay gone at once. Nothing reopened: each one waits for you, flagged “whole feed vanished”.",
            lesson:
              "<strong>Even a perfectly valid file can be wrong.</strong> Rental Sync reads it, because it might be true, but a missing stay is never proof of a cancellation. See the next scene.",
          };
      }
    },
    why: {
      title:
        "A feed is complete, incomplete or rejected, and only a complete one can propose a release",
      text: [
        "Errors are outcomes, not exceptions: unavailable, rejected, or read with issues. A rejected or unavailable feed changes nothing at all.",
        "A feed that is valid but partly understood still blocks what it understood, and reports the rest, but it can never release a night.",
      ],
      anchor: "#2-a-feed-is-complete-incomplete-or-rejected",
      decision: "Decisions 1 and 2",
    },
  },
  {
    id: "cancel",
    short: "A cancellation",
    kicker: "Scene 3 · A cancellation",
    title: "The June 10 guest cancels",
    lead: "Their stay simply disappears from Harbor’s feed. Feeds don’t say “cancelled”: the event is just gone.",
    focus: "harbor",
    setup: async (w) => {
      book(w.sites.harbor, "h-1042", june(10, 13));
      book(w.sites.harbor, "h-1077", june(16, 19));
      await round(w);
      w.sites.harbor.bookings = w.sites.harbor.bookings.filter((b) => b.id !== "h-1042");
    },
    action: { label: "Run the sync", run: (w) => round(w) },
    follow: {
      label: "Approve: reopen June 10–12",
      kind: "warn",
      run: approveAll,
      when: (w) => SITE_IDS.some((id) => w.waiting[id].length > 0),
    },
    verdict: (_w, _o, followed) => ({
      typical: "Reopened June 10–12 at once. Correct, and fast.",
      rs: followed
        ? "You approved those exact nights. The release was checked against a fresh read, and June 10–12 reopened."
        : "Kept June 10–12 blocked, and asks you first.",
      lesson: followed
        ? "<strong>An approval is for exact nights.</strong> If the feed had changed since you looked, the approval would no longer match, and nothing would open."
        : "<strong>Here the typical sync was right.</strong> But look at scene 2’s empty calendar: the feed looked exactly like this. From the feed alone, a cancellation and a glitch are the same thing. Rental Sync can’t tell them apart, so it asks.",
    }),
    why: {
      title: "Only an approved release reopens a night",
      text: [
        "When an event leaves a feed, its nights stay blocked and become a release proposal with a reason and a time. The host application shows it to a person.",
        "Approval is checked again on the next read: a proposal that no longer matches what was approved is not applied. Blocking is automatic; releasing never is.",
      ],
      anchor: "#1-only-an-approved-release-reopens-a-night",
      decision: "Decisions 1, 3 and 20",
    },
  },
  {
    id: "double",
    short: "A double booking",
    kicker: "Scene 4 · A double booking",
    title: "Two guests, the same night",
    lead: "Harbor sold June 10–12. Before Dune & Door imported that, it sold June 12–14 to someone else.",
    focus: "dune",
    setup: async (w) => {
      book(w.sites.harbor, "h-1042", june(10, 13));
      await round(w);
      book(w.sites.dune, "d-310", june(12, 15));
    },
    action: { label: "Run the sync", run: (w) => round(w) },
    verdict: (w) => {
      const text =
        reportConflicts(occupancies(w), { today: todayOf(w), nameOf: siteName })[0]?.text ?? "";
      return {
        typical: "Blocked everything. Said nothing.",
        rs: `Blocked everything, and raised a conflict: “${text}”`,
        lesson:
          "<strong>No calendar sync can prevent this.</strong> Sites refresh imported calendars on their own schedule, often hours apart, and two guests can book in between. What it can do is tell you at the next sync, while there is still time to call a guest.",
      };
    },
    why: {
      title: "Conflicts are reported, never resolved by guessing",
      text: [
        "findConflicts compares every source and your own stays, night by night. It also says when two events look like copies of each other, so a person can tell a real clash from an echo.",
        "The library never cancels or moves anything to resolve a clash. That is a decision for a person.",
      ],
      anchor: "#18-copies-under-new-ids-are-marked-not-ignored",
      decision: "Decision 18",
    },
  },
  {
    id: "time-zone",
    short: "Time zones",
    kicker: "Scene 5 · Time zones",
    title: "Dune & Door sends times in UTC",
    lead: "The house is in Italy. Dune sends a June 17–19 stay as times, not dates: 22:00 UTC, which is midnight in Rome in summer.",
    focus: "dune",
    setup: async () => {},
    action: {
      label: "Run the sync",
      run: async (w) => {
        book(w.sites.dune, "d-355", june(17, 20), true);
        await round(w);
      },
    },
    verdict: () => ({
      typical:
        "Took the date before the “T”: June 16–18. June 19 is open while a guest is in the house, and June 16 is blocked for nobody.",
      rs: "Converted each time to Rome’s own calendar, summer time included: June 17–19.",
      lesson:
        "<strong>22:00 on the 16th in UTC is already the 17th in Rome.</strong> Every time is turned into a day in the property’s time zone, including daylight saving changes, before anything is compared.",
    }),
    why: {
      title: "Nights are counted in the property’s time zone",
      text: [
        "A timed event is converted into the property’s zone first; then the nights it covers are counted. Events with an unknown zone are reported, and stop releases, instead of being guessed.",
        "Calendar days are kept as text like “2027-06-17”, so they cannot drift when the code runs on a server in another zone.",
      ],
      anchor: "#6-nights-when-the-calendar-is-unclear",
      decision: "Decisions 5 and 6",
    },
  },
  {
    id: "loop",
    short: "A ghost booking",
    kicker: "Scene 6 · Feedback loops",
    title: "Two sites that copy each other",
    lead: "Some sites put every calendar they import into their own feed. Both of these do. The June 10 guest on Harbor has just cancelled.",
    focus: "dune",
    setup: async (w) => {
      book(w.sites.harbor, "h-1042", june(10, 13));
      w.sites.harbor.republishes = true;
      w.sites.dune.republishes = true;
      for (let i = 0; i < 3; i++) await round(w);
      w.sites.harbor.bookings = [];
    },
    action: {
      label: "Run 3 hours of syncs",
      run: async (w) => {
        for (let i = 0; i < 3; i++) await round(w);
      },
    },
    follow: {
      label: "Approve: reopen June 10–12",
      kind: "warn",
      run: async (w) => {
        await approveAll(w);
        for (let i = 0; i < 2; i++) await round(w);
      },
      when: (w) => SITE_IDS.some((id) => w.waiting[id].length > 0),
    },
    verdict: (_w, _o, followed) => ({
      typical:
        "The copies keep each other alive. Harbor shows Dune’s copy, Dune shows Harbor’s, and June 10–12 stays blocked for good: three nights of lost income.",
      rs: followed
        ? "Approved, and June 10–12 reopened everywhere. No ghost came back."
        : "Recognised its own calendar coming back from Dune & Door and ignored it. The real cancellation waits for you.",
      lesson:
        "<strong>Every calendar Rental Sync sends carries IDs it can recognise.</strong> When a site sends them back, they are skipped. Each site also gets its own calendar, without that site’s own nights, so nothing is echoed back to where it came from.",
    }),
    why: {
      title: "Our own events are recognised; each site gets its own calendar",
      text: [
        "Outbound events have IDs made from the dates and a calendar ID, and are skipped when they come back. outboundRanges never sends a site its own nights.",
        "Sites that rename what they import are harder: those copies are marked as probable echoes, still block, and are not passed on. That is a guess, and the trade-off is written down.",
      ],
      anchor: "#17-our-own-events-are-recognised-by-id-and-dates",
      decision: "Decisions 15 to 18",
    },
  },
];

function changesOf(outcome: SyncOutcome | undefined): number {
  return outcome && "plan" in outcome ? outcome.plan.changes.length : 0;
}

// ---- Drawing helpers -----------------------------------------------------------

type Child = Node | string | false | null | undefined;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  made.append(...children.filter((child): child is Node | string => Boolean(child)));
  return made;
}

function html(
  tag: keyof HTMLElementTagNameMap,
  attributes: Record<string, string>,
  markup: string,
) {
  const made = el(tag, attributes);
  made.innerHTML = markup;
  return made;
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, reduced() ? 0 : ms));

/** Before the first sync, nights are drawn as they are, without judging them. */
function strip(nights: readonly Night[], label: string, judged = true): HTMLElement {
  const cells = nights.map((night) => {
    const classes = ["night"];
    const unsynced = !judged && night.risk;
    if (unsynced) classes.push("unsynced");
    else if (judged && night.risk) classes.push("risk", "flag");
    else if (judged && night.stuck) classes.push("stuck");
    else if (night.held !== "open") classes.push(night.held);
    if (night.clash) classes.push("clash");
    const state = unsynced
      ? "booked on the site, not synced yet"
      : !judged && night.held !== "open"
        ? "blocked"
        : night.risk
          ? "open while a guest is booked"
          : night.stuck
            ? "blocked, but nobody is booked"
            : night.held === "waiting"
              ? "blocked, waiting for your approval"
              : night.held === "open"
                ? "open"
                : night.held === "typical"
                  ? "blocked"
                  : `blocked by ${night.held === "both" ? "both sites" : siteName(night.held)}`;
    const cell = el(
      "div",
      {
        class: classes.join(" "),
        role: "listitem",
        "aria-label": `${pretty(night.day)}: ${state}${night.clash ? ", conflict" : ""}`,
        title: `${pretty(night.day)}: ${state}`,
      },
      el("i", { "aria-hidden": "true" }, WEEKDAY.format(new Date(night.day))),
      el("b", { "aria-hidden": "true" }, String(new Date(night.day).getUTCDate())),
    );
    return cell;
  });
  return el(
    "div",
    {},
    el("div", { class: "month", "aria-hidden": "true" }, el("span", {}, "June 2027 · nights")),
    el("div", { class: "strip", role: "list", "aria-label": label }, ...cells),
  );
}

function chips(t: Tally, engine: Engine): HTMLElement {
  return el(
    "div",
    { class: "chips" },
    t.risk > 0 &&
      el("span", { class: "chip risk" }, `${plural(t.risk, "night")} at risk of a double booking`),
    t.stuck > 0 &&
      el("span", { class: "chip stuck" }, `${plural(t.stuck, "night")} blocked for nobody`),
    t.waiting > 0 &&
      el("span", { class: "chip wait" }, `${plural(t.waiting, "night")} waiting for you`),
    t.risk === 0 &&
      t.stuck === 0 &&
      t.waiting === 0 &&
      el(
        "span",
        { class: "chip ok" },
        engine === "rs" ? "Matches the real bookings" : "Matches the real bookings",
      ),
  );
}

function legend(): HTMLElement {
  const item = (cls: string, text: string) =>
    el("span", {}, el("i", { class: `night ${cls}`, "aria-hidden": "true" }), text);
  return el(
    "div",
    { class: "legend", "aria-hidden": "true" },
    item("harbor", "Blocked for Harbor Stays"),
    item("dune", "Blocked for Dune & Door"),
    item("typical", "Blocked (typical sync)"),
    item("unsynced", "Booked on a site, not synced yet"),
    item("waiting", "Waiting for your approval"),
    item("risk", "Open while a guest is booked"),
    item("stuck", "Blocked for nobody"),
    item("clash", "Conflict"),
  );
}

// ---- The diagram ---------------------------------------------------------------

const SVG = "http://www.w3.org/2000/svg";
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const made = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, String(value));
  if (text !== undefined) made.textContent = text;
  return made;
}

interface Diagram {
  readonly root: SVGSVGElement;
  send: (
    from: "harbor" | "dune" | "hub",
    to: "harbor" | "dune" | "hub",
    tone: string,
    label: string,
  ) => Promise<void>;
  badge: (text: string, tone: string) => void;
}

const POS = { harbor: 54, hub: 200, dune: 346 } as const;
/** Half the width of a site's box, and of the hub's. */
const SW = 52;
const HW = 50;

function diagram(): Diagram {
  const root = svg("svg", {
    viewBox: "0 0 400 158",
    role: "img",
    "aria-label":
      "Harbor Stays and Dune & Door send their calendars to Rental Sync, which sends each a calendar back",
  });
  const wire = (x1: number, x2: number, y: number) =>
    svg("line", {
      x1,
      x2,
      y1: y,
      y2: y,
      stroke: "#9cc2e0",
      "stroke-width": 2,
      "stroke-dasharray": "4 5",
    });
  root.append(wire(POS.harbor + SW, POS.hub - HW, 58), wire(POS.hub + HW, POS.dune - SW, 58));
  root.append(wire(POS.harbor + SW, POS.hub - HW, 82), wire(POS.hub + HW, POS.dune - SW, 82));
  const arrow = (x: number, y: number, dir: 1 | -1) =>
    svg("path", {
      d: `M${x} ${y - 4} L${x + 6 * dir} ${y} L${x} ${y + 4}`,
      fill: "none",
      stroke: "#7aa9cf",
      "stroke-width": 1.6,
    });
  root.append(
    arrow(POS.hub - HW - 8, 58, 1),
    arrow(POS.hub + HW + 8, 58, -1),
    arrow(POS.harbor + SW + 8, 82, -1),
    arrow(POS.dune - SW - 8, 82, 1),
  );
  const node = (
    x: number,
    title: string,
    sub: string,
    fill: string,
    stroke: string,
    ink: string,
    w = SW * 2,
  ) => {
    const g = svg("g");
    g.append(
      svg("rect", {
        x: x - w / 2,
        y: 36,
        width: w,
        height: 68,
        rx: 12,
        fill,
        stroke,
        "stroke-width": 1.5,
      }),
      svg(
        "text",
        { x, y: 66, "text-anchor": "middle", "font-size": 14.5, "font-weight": 700, fill: ink },
        title,
      ),
      svg(
        "text",
        { x, y: 84, "text-anchor": "middle", "font-size": 11.5, fill: ink, opacity: 0.75 },
        sub,
      ),
    );
    return g;
  };
  root.append(
    node(POS.harbor, "Harbor Stays", "booking site", "#ffffff", "#1766a9", "#123a63"),
    node(POS.dune, "Dune & Door", "booking site", "#ffffff", "#0f7c68", "#0b4d41"),
    node(POS.hub, "Rental Sync", "Casa Lumen", "#0e2a47", "#0e2a47", "#ffffff", HW * 2),
  );
  root.append(
    svg(
      "text",
      {
        x: (POS.harbor + POS.hub) / 2,
        y: 26,
        "text-anchor": "middle",
        "font-size": 11,
        fill: "#5c7891",
      },
      ".ics feed →",
    ),
    svg(
      "text",
      {
        x: (POS.dune + POS.hub) / 2,
        y: 26,
        "text-anchor": "middle",
        "font-size": 11,
        fill: "#5c7891",
      },
      "← .ics feed",
    ),
    svg(
      "text",
      { x: 200, y: 152, "text-anchor": "middle", "font-size": 11, fill: "#5c7891" },
      "each site gets its own calendar back, dates only",
    ),
  );
  const badgeGroup = svg("g", { opacity: 0 });
  const badgeRect = svg("rect", { x: POS.hub - 46, y: 112, width: 92, height: 22, rx: 11 });
  const badgeText = svg("text", {
    x: POS.hub,
    y: 127,
    "text-anchor": "middle",
    "font-size": 10.5,
    "font-weight": 700,
    fill: "#fff",
  });
  badgeGroup.append(badgeRect, badgeText);
  root.append(badgeGroup);

  const send: Diagram["send"] = async (from, to, tone, label) => {
    if (reduced()) return;
    const y = from === "hub" ? 82 : 58;
    const x1 =
      from === "hub"
        ? POS.hub + (to === "harbor" ? -HW : HW)
        : POS[from] + (from === "harbor" ? SW : -SW);
    const x2 =
      to === "hub"
        ? POS.hub + (from === "harbor" ? -HW : HW)
        : POS[to] + (to === "harbor" ? SW : -SW);
    const g = svg("g");
    const dot = svg("rect", { x: -20, y: -9, width: 40, height: 18, rx: 6, fill: tone });
    const t = svg(
      "text",
      { x: 0, y: 3.8, "text-anchor": "middle", "font-size": 10, "font-weight": 700, fill: "#fff" },
      label,
    );
    g.append(dot, t);
    root.append(g);
    const anim = g.animate(
      [{ transform: `translate(${x1}px, ${y}px)` }, { transform: `translate(${x2}px, ${y}px)` }],
      { duration: 650, easing: "cubic-bezier(.5,0,.3,1)", fill: "forwards" },
    );
    await anim.finished.catch(() => undefined);
    g.remove();
  };
  const badge: Diagram["badge"] = (text, tone) => {
    badgeText.textContent = text;
    badgeRect.setAttribute("fill", tone);
    badgeGroup.setAttribute("opacity", "1");
    if (!reduced())
      badgeGroup.animate(
        [
          { opacity: 0, transform: "translateY(4px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 250 },
      );
  };
  return { root, send, badge };
}

// ---- Showing the engineering ---------------------------------------------------

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function json(value: unknown): string {
  const text = escapeHtml(JSON.stringify(value, null, 2));
  return text
    .replace(/"([^"]+)":/g, '<span class="key">"$1"</span>:')
    .replace(/: "([^"]*)"/g, ': <span class="str">"$1"</span>')
    .replace(/: (\d+|true|false|null)/g, ': <span class="num">$1</span>');
}

function feedHtml(feed: string | null, site: Site): string {
  if (feed === null) return '<span class="dim">(no file: the server answered HTTP 503)</span>';
  const text = escapeHtml(feed.replaceAll("\r\n", "\n"));
  if (site.mode === "page") return `<span class="hl">${text}</span>`;
  if (site.mode === "cut") return `${text}<span class="hl">⟵ the download stopped here</span>`;
  if (site.mode === "empty")
    return text.replace("END:VCALENDAR", '<span class="hl">END:VCALENDAR</span>');
  return text
    .replace(/(DTSTART:\d{8}T\d{6}Z|DTEND:\d{8}T\d{6}Z)/g, '<span class="hl">$1</span>')
    .replace(/(UID:[^\n]*@rental-sync)/g, '<span class="hl">$1</span>');
}

/** What the library returned, without the parts that only repeat themselves. */
function readingView(reading: FeedReading | null, outcome: SyncOutcome): unknown {
  if (outcome.status === "unavailable") return { status: "unavailable", failure: outcome.failure };
  if (outcome.status === "rejected") return { status: "rejected", issues: outcome.issues };
  return reading;
}

function planView(outcome: SyncOutcome): unknown {
  if (!("plan" in outcome))
    return { note: "No plan: nothing was read that could be trusted, so nothing is changed." };
  const { changes, awaitingApproval, releasesWithheld } = outcome.plan;
  return {
    status: outcome.status,
    changes: changes.map((c) => ({
      kind: c.kind,
      key: c.key,
      blocked: c.blocked,
      released: c.released,
      pendingRelease: c.after?.pendingRelease ?? null,
    })),
    awaitingApproval: awaitingApproval.map((p) => ({
      reason: p.reason,
      ranges: p.ranges,
      wholeFeedVanished: p.wholeFeedVanished,
      suspectedEcho: p.suspectedEcho,
    })),
    releasesWithheld,
  };
}

function engineering(w: World, scene: Scene): HTMLElement {
  const focus = w.sites[scene.focus];
  const trace = [...w.traces].reverse().find((t) => t.site === scene.focus);
  const other = scene.focus === "harbor" ? w.sites.dune : w.sites.harbor;
  const tabs: { name: string; render: () => Node[] }[] = [
    {
      name: `What ${focus.name} sent`,
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          "The calendar file as it arrived, faults highlighted. Every ID, date and name is made up.",
        ),
        html("pre", { tabindex: "0" }, trace ? feedHtml(trace.feed, focus) : "(not synced yet)"),
      ],
    },
    {
      name: "readFeed()",
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          "The parsed result, straight from the library. Guest names and descriptions are never returned, so they cannot leak into logs.",
        ),
        html(
          "pre",
          { tabindex: "0" },
          trace
            ? json(
                readingView(
                  "reading" in trace.outcome ? trace.outcome.reading : null,
                  trace.outcome,
                ),
              )
            : "(not synced yet)",
        ),
      ],
    },
    {
      name: "The plan",
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          "What planSync decided, and what is waiting for a person. Pure functions: same input, same plan.",
        ),
        html("pre", { tabindex: "0" }, trace ? json(planView(trace.outcome)) : "(not synced yet)"),
      ],
    },
    {
      name: `Sent to ${other.name}`,
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          `The calendar Rental Sync now publishes for ${other.name}: dates and “Not available”, nothing about any guest.`,
        ),
        html(
          "pre",
          { tabindex: "0" },
          escapeHtml(other.received.rs.replaceAll("\r\n", "\n") || "(nothing sent yet)"),
        ),
      ],
    },
    {
      name: "Calls and timing",
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          "Every library call this scene made, in order, measured in your browser.",
        ),
        el(
          "ul",
          { class: "calls" },
          ...w.calls.map((c) =>
            el(
              "li",
              {},
              el("span", {}, c.call),
              el("span", {}, `${c.result} · ${c.ms.toFixed(1)} ms`),
            ),
          ),
        ),
      ],
    },
    {
      name: "The typical sync",
      render: () => [
        el(
          "p",
          { class: "panel-note" },
          "The comparison, in full. It is not a straw man: it skips failed downloads and reads all-day dates correctly. It assumes two things: that a successful download is the truth, and that the eight digits after DTSTART are the date.",
        ),
        html("pre", { tabindex: "0" }, escapeHtml(TYPICAL_CODE)),
      ],
    },
    {
      name: "Why",
      render: () => [
        el(
          "div",
          { class: "why" },
          el("h5", {}, scene.why.title),
          ...scene.why.text.map((p) => el("p", {}, p)),
          el(
            "a",
            { href: `${REPO}${scene.why.anchor}`, target: "_blank", rel: "noopener" },
            `${scene.why.decision} in ARCHITECTURE.md ↗`,
          ),
        ),
      ],
    },
  ];
  const list = el("div", { class: "tabs", role: "tablist", "aria-label": "Engineering details" });
  const panel = el("div", { role: "tabpanel" });
  const select = (index: number, focusTab = false) => {
    [...list.children].forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.setAttribute("tabindex", i === index ? "0" : "-1");
    });
    panel.replaceChildren(...(tabs[index]?.render() ?? []));
    if (focusTab) (list.children[index] as HTMLElement | undefined)?.focus();
    selectedTab = index;
  };
  tabs.forEach((tab, i) => {
    const b = el("button", { class: "tab", role: "tab", type: "button" }, tab.name);
    b.addEventListener("click", () => select(i));
    b.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") select((i + 1) % tabs.length, true);
      if (event.key === "ArrowLeft") select((i - 1 + tabs.length) % tabs.length, true);
    });
    list.append(b);
  });
  select(Math.min(selectedTab, tabs.length - 1));
  const details = el(
    "details",
    { class: "eng" },
    el(
      "summary",
      {},
      el(
        "span",
        {},
        "Show the engineering",
        el("small", {}, "real input, real library output, and the decision behind it"),
      ),
    ),
    el("div", { class: "eng-body" }, list, panel),
  );
  details.open = engineeringOpen;
  details.addEventListener("toggle", () => {
    engineeringOpen = details.open;
  });
  return details;
}

// ---- The page ------------------------------------------------------------------

interface Played {
  readonly typical: Tally;
  readonly rs: Tally;
}

let current = 0;
let world = newWorld();
let option = "";
let stage: "ready" | "acted" | "followed" = "ready";
let busy = false;
let engineeringOpen = false;
let selectedTab = 0;
const played = new Map<string, Played>();
const seen = new Set<string>();

async function enter(index: number, chosen = ""): Promise<void> {
  const scene = SCENES[index];
  if (!scene) return;
  current = index;
  option = chosen || scene.options?.[0]?.id || "";
  stage = "ready";
  world = newWorld();
  await scene.setup(world);
  world.calls = [];
  draw();
}

function score(): void {
  const sum = (engine: Engine) =>
    [...played.values()].reduce((n, p) => n + p[engine].risk + p[engine].stuck, 0);
  for (const [id, engine] of [
    ["score-typical", "typical"],
    ["score-rs", "rs"],
  ] as const) {
    const node = byId(id);
    const value = String(sum(engine));
    if (node.textContent !== value) {
      node.textContent = value;
      node.classList.remove("bump");
      void node.offsetWidth;
      node.classList.add("bump");
    }
  }
}

function drawChapters(): void {
  byId("chapters").replaceChildren(
    ...SCENES.map((scene, i) => {
      const b = el(
        "button",
        { class: `chapter${seen.has(scene.id) ? " seen" : ""}`, type: "button" },
        el("b", {}, `SCENE ${i + 1}`),
        el("span", {}, scene.short),
      );
      if (i === current && byId("finale").hidden) b.setAttribute("aria-current", "step");
      b.addEventListener("click", () => go(i));
      return b;
    }),
    (() => {
      const b = el(
        "button",
        { class: "chapter", type: "button" },
        el("b", {}, "THE END"),
        el("span", {}, "What it adds up to"),
      );
      if (!byId("finale").hidden) b.setAttribute("aria-current", "step");
      b.addEventListener("click", () => finale(true));
      return b;
    })(),
  );
}

async function go(index: number): Promise<void> {
  if (busy) return;
  byId("finale").hidden = true;
  await enter(index);
  byId("stage").scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
}

let liveDiagram: Diagram | null = null;

function draw(): void {
  const scene = SCENES[current];
  if (!scene) return;
  drawChapters();
  const acted = stage !== "ready";
  const typicalN = typicalNights(world);
  const rsN = rsNights(world);
  const t = tally(typicalN);
  const r = tally(rsN);
  const verdict = acted ? scene.verdict(world, option, stage === "followed") : null;

  const d = diagram();
  liveDiagram = d;
  const hubNote = el("p", { class: "hub-note", id: "hub-note" });
  hubNote.innerHTML = acted
    ? noteFor(scene)
    : `Waiting for the next hourly sync. <b>${world.sites[scene.focus].name}</b>’s feed is ready.`;
  if (acted) badgeFor(d, scene);

  const optionButtons = scene.options
    ? el(
        "div",
        { class: "actions", role: "group", "aria-label": "How the feed misbehaves" },
        ...scene.options.map((o) => {
          const b = el(
            "button",
            { class: "choice", type: "button", "aria-pressed": String(o.id === option) },
            el("strong", {}, o.label),
            el("small", {}, o.hint),
          );
          b.addEventListener("click", () => act(o.id));
          return b;
        }),
      )
    : null;

  const actions = el("div", { class: "actions" });
  if (!scene.options && !acted) {
    const b = el("button", { class: "btn primary", type: "button" }, `▶ ${scene.action.label}`);
    b.addEventListener("click", () => act(option));
    actions.append(b);
  }
  if (acted && scene.follow && stage === "acted" && (scene.follow.when?.(world) ?? true)) {
    const b = el(
      "button",
      { class: `btn ${scene.follow.kind}`, type: "button" },
      scene.follow.label,
    );
    b.addEventListener("click", () => follow());
    actions.append(b);
  }
  if (acted && !scene.options) {
    const b = el("button", { class: "btn ghost", type: "button" }, "↺ Replay");
    b.addEventListener("click", () => run(() => enter(current)));
    actions.append(b);
  }

  const engineCard = (
    engine: Engine,
    nights: readonly Night[],
    tl: Tally,
    text: string | undefined,
  ) => {
    const tone = !acted ? "" : tl.risk + tl.stuck > 0 ? "bad" : tl.waiting > 0 ? "waitv" : "good";
    const mark = tone === "bad" ? "✕" : tone === "good" ? "✓" : tone === "waitv" ? "⏸" : "";
    return el(
      "section",
      { class: `engine ${tone}`, "aria-label": engine === "rs" ? "Rental Sync" : "A typical sync" },
      el(
        "header",
        {},
        el("h4", {}, engine === "rs" ? "Rental Sync" : "A typical sync"),
        el("small", {}, engine === "rs" ? "the real library" : "trusts any successful download"),
      ),
      strip(
        nights,
        `${engine === "rs" ? "Rental Sync" : "Typical sync"}: house calendar, June 8 to 21`,
        acted,
      ),
      el(
        "p",
        { class: "verdict" },
        text ? el("span", { class: "mark", "aria-hidden": "true" }, mark) : null,
        text ?? el("span", { class: "quiet" }, "Not synced yet."),
      ),
      acted ? chips(tl, engine) : null,
    );
  };

  const lesson = html("div", { class: "lesson" }, verdict?.lesson ?? "");
  lesson.hidden = !verdict?.lesson;

  const pager = el("div", { class: "pager" });
  if (current > 0) {
    const prev = el(
      "button",
      { class: "btn ghost", type: "button" },
      `← ${SCENES[current - 1]?.short}`,
    );
    prev.addEventListener("click", () => go(current - 1));
    pager.append(prev);
  } else pager.append(el("span"));
  const nextScene = SCENES[current + 1];
  const next = el(
    "button",
    { class: `btn ${acted ? "primary" : "ghost"}`, type: "button" },
    nextScene ? `Next: ${nextScene.short} →` : "See what it adds up to →",
  );
  next.addEventListener("click", () => (nextScene ? go(current + 1) : finale(true)));
  pager.append(next);

  byId("scene").replaceChildren(
    el("p", { class: "kicker" }, scene.kicker),
    el("h3", {}, scene.title),
    el("p", { class: "lead" }, scene.lead),
    el(
      "div",
      { class: "play" },
      el("div", {}, el("div", { class: "wire-box" }, d.root, hubNote), optionButtons, actions),
      el(
        "div",
        { class: "engines" },
        engineCard("typical", typicalN, t, verdict?.typical),
        engineCard("rs", rsN, r, verdict?.rs),
        legend(),
      ),
    ),
    lesson,
    engineering(world, scene),
    pager,
  );
  if (acted) {
    played.set(`${scene.id}:${option}`, { typical: t, rs: r });
    seen.add(scene.id);
  }
  score();
  drawChapters();
  // A scene can be drawn again while its sync is still running.
  if (busy)
    for (const b of document.querySelectorAll<HTMLButtonElement>("#scene button"))
      b.disabled = true;
}

function lastTrace(scene: Scene): Trace | undefined {
  return [...world.traces].reverse().find((t) => t.site === scene.focus);
}

function noteFor(scene: Scene): string {
  const trace = lastTrace(scene);
  if (!trace) return "";
  const o = trace.outcome;
  const name = world.sites[scene.focus].name;
  switch (o.status) {
    case "unavailable":
      return `${name} → <b>unavailable</b> · HTTP ${o.failure.httpStatus} · retryable. Nothing changed.`;
    case "rejected":
      return `${name} → <b>rejected</b> · ${o.issues.map((i) => i.code).join(", ")}. Nothing changed.`;
    case "superseded":
      return `${name} → superseded`;
    default: {
      const skipped = o.reading.issues.filter((i) => i.code === "own-event-skipped").length;
      const blocked = o.plan.changes.flatMap((c) => c.blocked);
      const released = o.plan.changes.flatMap((c) => c.released);
      const parts = [
        `${name} → <b>${o.reading.status}</b>`,
        blocked.length > 0 ? `blocked ${blocked.map(nightsText).join(", ")}` : null,
        released.length > 0 ? `released ${released.map(nightsText).join(", ")} (approved)` : null,
        o.plan.awaitingApproval.length > 0
          ? `${plural(o.plan.awaitingApproval.length, "release")} awaiting approval`
          : null,
        skipped > 0 ? `${plural(skipped, "own event")} recognised and skipped` : null,
        o.status === "unchanged" ? "no changes" : null,
      ];
      return parts.filter(Boolean).join(" · ");
    }
  }
}

function badgeFor(d: Diagram, scene: Scene): void {
  const o = lastTrace(scene)?.outcome;
  if (!o) return;
  if (o.status === "unavailable") d.badge("⏸ unavailable", "#6f7f8f");
  else if (o.status === "rejected") d.badge("✕ rejected", "#c2333d");
  else if ("plan" in o && o.plan.awaitingApproval.length > 0) d.badge("⏸ needs you", "#b8760c");
  else d.badge("✓ read", "#1a7a52");
}

async function animate(scene: Scene): Promise<void> {
  const d = liveDiagram;
  if (!d) return;
  const site = world.sites[scene.focus];
  const tone = site.mode === "ok" ? (scene.focus === "harbor" ? "#1766a9" : "#0f7c68") : "#c2333d";
  const label = { ok: ".ics", down: "503", page: "HTML", cut: ".ic…", empty: "∅" }[site.mode];
  const other = scene.focus === "harbor" ? "dune" : "harbor";
  await d.send(scene.focus, "hub", tone, label);
  await pause(120);
  await d.send("hub", other, "#0e2a47", "dates");
}

async function act(chosen: string): Promise<void> {
  const scene = SCENES[current];
  if (!scene) return;
  await run(async () => {
    if (scene.options) {
      // Each option starts the scene again from the same place.
      option = chosen;
      world = newWorld();
      await scene.setup(world);
      world.calls = [];
      draw();
    }
    world.sites[scene.focus].mode = scene.options ? (chosen as Mode) : "ok";
    await animate(scene);
    await scene.action.run(world, chosen);
    stage = "acted";
  });
}

async function follow(): Promise<void> {
  const scene = SCENES[current];
  if (!scene?.follow) return;
  const step = scene.follow;
  await run(async () => {
    if (step.kind === "ghost") await animate(scene);
    await step.run(world);
    stage = "followed";
  });
}

async function run(action: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  document.body.dataset.busy = "true";
  for (const b of document.querySelectorAll<HTMLButtonElement>("#scene button")) b.disabled = true;
  try {
    await action();
  } finally {
    busy = false;
    delete document.body.dataset.busy;
    draw();
  }
}

// ---- Hero and finale -----------------------------------------------------------

/** The hero shows scene 2's sign-in page, worked out by the real library on load. */
async function preview(): Promise<void> {
  const w = newWorld();
  const scene = SCENES[1] as Scene;
  await scene.setup(w);
  w.sites.harbor.mode = "page";
  await round(w);
  const t = typicalNights(w);
  const r = rsNights(w);
  const card = (nights: Night[], title: string, text: string, tone: string) =>
    el(
      "div",
      { class: `engine ${tone}` },
      el("header", {}, el("h4", {}, title)),
      strip(nights, `${title}: house calendar`),
      el(
        "p",
        { class: "verdict" },
        el("span", { class: "mark", "aria-hidden": "true" }, tone === "bad" ? "✕" : "✓"),
        text,
      ),
    );
  byId("preview").replaceChildren(
    el("h2", { id: "preview-title" }, "Harbor Stays sends a sign-in page instead of its calendar"),
    el("p", {}, "Two guests are booked. Here is what each sync does with that page."),
    card(
      t,
      "A typical sync",
      `Sees no bookings. Puts ${plural(tally(t).risk, "booked night")} back on sale.`,
      "bad",
    ),
    card(r, "Rental Sync", "Rejects the file. Every booked night stays blocked.", "good"),
  );
}

function finale(scroll: boolean): void {
  const total = (engine: Engine, key: "risk" | "stuck") =>
    [...played.values()].reduce((n, p) => n + p[engine][key], 0);
  const section = byId("finale");
  section.hidden = false;
  const runCount = seen.size;
  section.replaceChildren(
    el("h2", { id: "finale-title" }, "What it adds up to"),
    el(
      "p",
      {},
      runCount === 0
        ? "You haven’t run a scene yet. The numbers below fill in as you do."
        : `Across the ${plural(runCount, "scene")} you ran, on the same data:`,
    ),
    el(
      "div",
      { class: "tally" },
      el(
        "div",
        { class: "t" },
        el("span", {}, "A typical sync"),
        el("strong", {}, String(total("typical", "risk") + total("typical", "stuck"))),
        el(
          "span",
          { class: "quiet" },
          `${plural(total("typical", "risk"), "booked night")} put back on sale, ${plural(total("typical", "stuck"), "night")} blocked for nobody`,
        ),
      ),
      el(
        "div",
        { class: "r" },
        el("span", {}, "Rental Sync"),
        el("strong", {}, String(total("rs", "risk") + total("rs", "stuck"))),
        el(
          "span",
          { class: "quiet" },
          "It never reopened a night by itself. When it wasn’t sure, it asked.",
        ),
      ),
    ),
    el(
      "div",
      { class: "cols" },
      el(
        "section",
        {},
        el("h3", {}, "What you saw it do"),
        el(
          "ul",
          {},
          ...[
            "Turn every feed into nights, in the property’s time zone, with an exclusive check-out day",
            "Tell an outage, a fake “200 OK”, a cut-off file and an empty file apart, and reopen nothing on any of them",
            "Block new nights at once, but reopen a night only with a person’s approval of those exact nights",
            "Report double bookings with a sentence a person can act on",
            "Send each site its own calendar, and recognise it when it comes back",
          ].map((x) => el("li", {}, x)),
        ),
      ),
      el(
        "section",
        {},
        el("h3", {}, "Under the hood"),
        el(
          "ul",
          {},
          ...[
            "TypeScript, strict, no runtime dependency except ical.js",
            "Pure planning functions, with storage behind a small interface (memory, SQLite or your database)",
            "Optimistic concurrency: a save needs the revision it loaded",
            "SSRF-safe downloads: HTTPS only, every address checked as it connects and at each redirect, size and time limits",
            "389 tests, including property-based tests and a made-up booking site served over local HTTPS",
          ].map((x) => el("li", {}, x)),
        ),
      ),
      el(
        "section",
        {},
        el("h3", {}, "What it does not do"),
        el(
          "ul",
          {},
          ...[
            "Prevent every double booking: sites refresh on their own schedule, sometimes hours apart",
            "Promise real time",
            "Know a booking from an owner’s block: an event means “unavailable”, nothing more",
            "Run by itself: your app supplies the timer, the links and the approval screen",
          ].map((x) => el("li", {}, x)),
        ),
      ),
    ),
    el(
      "div",
      { class: "links" },
      el("a", { class: "btn primary", href: "../" }, "Read the case study"),
      el(
        "a",
        { class: "btn ghost", href: "https://github.com/brianalbert7/rental-sync" },
        "Source on GitHub ↗",
      ),
      el("a", { class: "btn ghost", href: "advanced.html" }, "Open the free-play sandbox"),
    ),
    el(
      "footer",
      {},
      "This page runs the Rental Sync library itself, compiled into the page. The sites, guests, links and IDs are made up, and nothing is sent anywhere. ical.js is under MPL-2.0; see ",
      el("a", { href: "licenses.txt" }, "licenses"),
      ".",
    ),
  );
  drawChapters();
  if (scroll) section.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
}

void (async () => {
  await preview();
  await enter(0);
})();
