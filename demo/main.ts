/** A small world around the real library: two made-up booking sites and one house. */

import {
  addDays,
  approveReleases,
  type CalendarDate,
  CalendarUnavailable,
  type DateRange,
  dateRange,
  dayAt,
  type ExternalBlock,
  freshness,
  MemoryBlockStore,
  MemoryHistoryStore,
  type Occupancy,
  occupancyOf,
  outboundRanges,
  type ReleaseProposal,
  readFeed,
  reportConflicts,
  type SyncOutcome,
  syncDue,
  toCalendarDate,
  unavailableRanges,
  writeCalendar,
} from "../src/index.js";

const ZONE = "America/New_York";
const HOUSE = "house";
const FIRST = toCalendarDate("2027-06-01");
const DAYS = 28;
const HOUR = 3_600_000;

type FeedState = "works" | "down" | "cut" | "page" | "empty";

interface Site {
  readonly id: string;
  readonly name: string;
  readonly bookings: Map<number, DateRange>;
  imported: readonly DateRange[];
  feed: FeedState;
  copies: boolean;
}

interface World {
  readonly own: Map<number, DateRange>;
  readonly sites: readonly Site[];
  readonly store: MemoryBlockStore;
  readonly history: MemoryHistoryStore;
  blocks: ReadonlyMap<string, readonly ExternalBlock[]>;
  waiting: ReadonlyMap<string, readonly ReleaseProposal[]>;
  log: string[][];
  clock: number;
  /** Something changed on a site since the last sync. */
  dirty: boolean;
}

function newWorld(): World {
  const site = (id: string, name: string): Site => ({
    id,
    name,
    bookings: new Map(),
    imported: [],
    feed: "works",
    copies: false,
  });
  return {
    own: new Map(),
    sites: [site("harbor", "Harbor Stays"), site("dune", "Dune & Door")],
    store: new MemoryBlockStore(),
    history: new MemoryHistoryStore(),
    blocks: new Map(),
    waiting: new Map(),
    log: [],
    clock: Date.parse("2027-06-01T13:00:00Z"),
    dirty: false,
  };
}

let world = newWorld();
let nextId = 1;
let busy = false;

const now = () => new Date(world.clock);
const today = () => dayAt(now(), ZONE);
const nameOf = (id: string | null) =>
  world.sites.find((site) => site.id === id)?.name ?? "Your own calendar";

// ---- The made-up sites -------------------------------------------------------

/** What a site publishes: its bookings and, if it copies, what it imported from us. */
function siteCalendar(site: Site): string {
  const compact = (day: string) => day.replaceAll("-", "");
  const event = (uid: string, range: DateRange) => [
    "BEGIN:VEVENT",
    `UID:${uid}@${site.id}.example`,
    `DTSTART;VALUE=DATE:${compact(range.start)}`,
    `DTEND;VALUE=DATE:${compact(range.end)}`,
    "SUMMARY:Reserved",
    "END:VEVENT",
  ];
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...[...site.bookings].flatMap(([id, range]) => event(`booking-${id}`, range)),
    ...(site.copies ? site.imported : []).flatMap((r) => event(`import-${r.start}-${r.end}`, r)),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

async function readSite(site: Site): Promise<string> {
  const text = siteCalendar(site);
  switch (site.feed) {
    case "down":
      throw new CalendarUnavailable({ code: "http-status", retryable: true, httpStatus: 503 });
    case "cut":
      return text.slice(0, Math.floor(text.length * 0.6));
    case "page":
      return "<!doctype html><title>Please sign in</title>";
    case "empty":
      return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n";
    default:
      return text;
  }
}

// ---- Our side ----------------------------------------------------------------

function occupancies(): Occupancy[] {
  return [
    ...[...world.own].map(([id, range]) => ({
      id: `own-${id}`,
      propertyId: HOUSE,
      sourceId: null,
      ranges: [range],
    })),
    ...[...world.blocks.values()].flat().map((block) => occupancyOf(block, HOUSE)),
  ];
}

const sentTo = (site: Site) =>
  outboundRanges(occupancies(), { propertyId: HOUSE, destination: site.id, today: today() });

const publishedFor = (site: Site) =>
  writeCalendar(sentTo(site), { calendarId: `demo-${site.id}`, now: now() });

async function syncSite(site: Site, approved: readonly string[] = []): Promise<void> {
  const [result] = await syncDue(
    [
      {
        sourceId: site.id,
        propertyTimeZone: ZONE,
        everyMs: HOUR,
        input: { read: () => readSite(site) },
        store: world.store,
        approveRelease: approveReleases(approved),
        echoes: { sent: async () => sentTo(site) },
        ownCalendarIds: world.sites.map((each) => `demo-${each.id}`),
      },
    ],
    // The demo's clock moves an hour at a time, so every source is always due.
    { history: { ...historyPort(), state: async () => null }, now },
  );
  if (result?.status !== "synced") {
    say(`${site.name}: something went wrong in the demo.`);
    return;
  }
  const { outcome } = result;
  if ("plan" in outcome) {
    world.waiting = new Map(world.waiting).set(site.id, outcome.plan.awaitingApproval);
    const { blocks } = await world.store.load(site.id);
    world.blocks = new Map(world.blocks).set(site.id, blocks);
  }
  say(`${site.name}: ${tell(outcome)}`);
}

function historyPort() {
  const { history } = world;
  return {
    record: history.record.bind(history),
    recent: history.recent.bind(history),
  };
}

function tell(outcome: SyncOutcome): string {
  if (outcome.status === "unavailable") return "could not be reached. Nothing changed.";
  if (outcome.status === "rejected") {
    return `sent something that can’t be trusted. ${outcome.issues[0]?.message ?? ""} Nothing changed.`;
  }
  if (outcome.status === "superseded") return "another sync finished first.";
  const { changes, awaitingApproval } = outcome.plan;
  const blocked = changes.flatMap((change) => change.blocked);
  const released = changes.flatMap((change) => change.released);
  const parts = [
    ...(blocked.length > 0 ? [`blocked ${list(blocked)}`] : []),
    ...(released.length > 0 ? [`released ${list(released)}`] : []),
    ...(awaitingApproval.length > 0
      ? [`${list(awaitingApproval.flatMap((p) => p.ranges))} gone from its feed, kept blocked`]
      : []),
  ];
  return parts.length > 0 ? `${parts.join("; ")}.` : "read, nothing new.";
}

async function hour(): Promise<void> {
  world.clock += HOUR;
  world.dirty = false;
  world.log.unshift([]);
  for (const site of world.sites) {
    const reading = readFeed(publishedFor(site), { propertyTimeZone: ZONE });
    site.imported = reading.status === "rejected" ? [] : reading.claims.flatMap((c) => c.ranges);
  }
  for (const site of world.sites) await syncSite(site);
}

function say(text: string): void {
  if (world.log.length === 0) world.log.unshift([]);
  const time = now().toLocaleString("en-US", {
    timeZone: ZONE,
    month: "short",
    day: "numeric",
    hour: "numeric",
  });
  world.log[0]?.push(`${time}|${text}`);
}

// ---- Things to try -----------------------------------------------------------

const june = (from: number, to: number) =>
  dateRange(addDays(FIRST, from - 1), addDays(FIRST, to - 1));

const [harbor, dune] = [0, 1].map((i) => () => world.sites[i] as Site) as [() => Site, () => Site];

const TRIES: readonly { name: string; story: string; start: () => Promise<void> }[] = [
  {
    name: "A booking is cancelled",
    story:
      "Harbor Stays had a booking for June 8 to 12, and it has just been cancelled there. The nights stay blocked, because a missing event is not proof. Approve the release to open them.",
    start: async () => {
      const cancelled = nextId++;
      harbor().bookings.set(cancelled, june(8, 12));
      harbor().bookings.set(nextId++, june(23, 27));
      dune().bookings.set(nextId++, june(16, 20));
      await hour();
      harbor().bookings.delete(cancelled);
      await hour();
    },
  },
  {
    name: "A feed breaks",
    story:
      "Harbor Stays now sends a web page instead of its calendar. A careless sync would see no bookings and reopen every night. Sync again and see that nothing is released.",
    start: async () => {
      harbor().bookings.set(nextId++, june(5, 9));
      harbor().bookings.set(nextId++, june(15, 20));
      await hour();
      harbor().feed = "page";
      await hour();
    },
  },
  {
    name: "Two guests, same nights",
    story:
      "Both sites took a booking before either heard about the other. Calendar sync cannot prevent this. It can only tell you quickly, so you can call one of the guests.",
    start: async () => {
      harbor().bookings.set(nextId++, june(10, 15));
      dune().bookings.set(nextId++, june(13, 18));
      await hour();
    },
  },
  {
    name: "Sites that copy each other",
    story:
      "Both sites put your blocks into their own calendars under new names. Cancel your own stay by clicking it, then sync twice. The copies could have kept each other alive; instead they leave the feeds and wait for approval.",
    start: async () => {
      for (const site of world.sites) site.copies = true;
      world.own.set(nextId++, june(9, 14));
      await hour();
      await hour();
    },
  },
];

// ---- Drawing -----------------------------------------------------------------

type Child = Node | string | false | null;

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

function button(
  text: string,
  key: string,
  kind: string,
  onClick: () => unknown,
): HTMLButtonElement {
  const made = el("button", { type: "button", class: kind, "data-key": key }, text);
  made.addEventListener("click", () => run(onClick));
  return made;
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const offset = (day: CalendarDate) => (Date.parse(day) - Date.parse(FIRST)) / 86_400_000;
const pretty = (day: CalendarDate) =>
  new Date(day).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const span = (range: DateRange) => `${pretty(range.start)} to ${pretty(range.end)}`;
const list = (ranges: readonly DateRange[]) => ranges.map(span).join(", ");

function place(node: HTMLElement, { start, end }: DateRange): HTMLElement | null {
  const from = Math.max(offset(start) + 0.5, 0);
  const to = Math.min(offset(end) + 0.5, DAYS);
  if (to <= from) return null;
  node.style.left = `${(from / DAYS) * 100}%`;
  node.style.width = `calc(${((to - from) / DAYS) * 100}% - 2px)`;
  node.title ||= span({ start, end });
  return node;
}

function mark(range: DateRange, kind: string, label = ""): HTMLElement | null {
  const what = kind === "" ? "Blocked" : kind;
  return place(
    el("span", { class: `stay ${kind}`, title: `${what}: ${span(range)}` }, label),
    range,
  );
}

/** A row of the board. Rental Sync's own rows are tinted and tagged. */
function row(
  name: string,
  note: string,
  kind: { group: boolean; ours: boolean },
  ...content: Child[]
): HTMLElement {
  const classes = ["row", kind.group && "group", kind.ours && "ours"].filter(Boolean);
  return el(
    "div",
    { class: classes.join(" ") },
    el(
      "div",
      { class: "name" },
      kind.ours && el("span", { class: "tag" }, "Rental Sync"),
      el("strong", {}, name),
      note,
    ),
    el("div", { class: "lane" }, ...content),
  );
}

const emptyDays = () => Array.from({ length: DAYS }, () => el("span", { class: "day" }));

/** A calendar the visitor can edit: click a day to book, click a stay to cancel. */
function editable(owner: string, id: string, stays: Map<number, DateRange>): Child[] {
  const days = Array.from({ length: DAYS }, (_, i) => {
    const start = addDays(FIRST, i);
    const day = button("", `${id}-day-${i}`, "day", () => {
      const range = { start, end: addDays(start, 3) };
      const full = [...stays.values()].some((s) => s.start < range.end && range.start < s.end);
      if (full) say(`${owner}: those nights are already taken there.`);
      else {
        stays.set(nextId++, range);
        world.dirty = true;
      }
    });
    day.setAttribute("aria-label", `Book 3 nights from ${pretty(start)} on ${owner}`);
    return day;
  });
  const bars = [...stays].map(([stayId, range]) => {
    const bar = button(span(range), `${id}-stay-${stayId}`, "stay", () => {
      stays.delete(stayId);
      world.dirty = true;
    });
    bar.title = `Cancel ${span(range)}`;
    bar.setAttribute("aria-label", `Cancel the stay of ${span(range)} on ${owner}`);
    return place(bar, range);
  });
  return [...days, ...bars];
}

function draw(): void {
  const focused = document.activeElement?.getAttribute("data-key");
  const all = occupancies();
  const conflicts = reportConflicts(all, { today: today(), nameOf });

  const board = byId("board");
  board.style.setProperty("--days", String(DAYS));
  const head = el(
    "div",
    { class: "lane head" },
    ...Array.from({ length: DAYS }, (_, i) => el("span", {}, String(i + 1))),
  );
  board.replaceChildren(
    el("div", { class: "row" }, el("div", { class: "name" }, "June 2027"), head),
    row(
      "Your own calendar",
      "click a day to add a stay",
      { group: true, ours: false },
      ...editable("your own calendar", "own", world.own),
    ),
    ...world.sites.flatMap((site) => [
      row(
        site.name,
        "the site · click to book or cancel",
        { group: true, ours: false },
        ...editable(site.name, site.id, site.bookings),
        ...site.imported.map((range) => mark(range, "imported")),
      ),
      row(
        `Holds for ${site.name.split(" ")[0]}`,
        "changes when you sync",
        { group: false, ours: true },
        ...emptyDays(),
        ...(world.blocks.get(site.id) ?? []).flatMap((block) => [
          ...block.ranges.map((range) => mark(range, block.echo ? "copy" : "")),
          ...(block.pendingRelease?.ranges ?? []).map((range) => mark(range, "waiting")),
        ]),
      ),
    ]),
    row(
      "The house",
      "not available, all together",
      { group: true, ours: true },
      ...emptyDays(),
      ...unavailableRanges(all, HOUSE).map((range) => mark(range, "", span(range))),
      ...conflicts
        .filter((conflict) => !conflict.likelyCopy)
        .flatMap((conflict) => conflict.nights.map((range) => mark(range, "clash"))),
    ),
  );
  // Imported stays sit over the days but must not stop someone booking under them.
  for (const bar of board.querySelectorAll<HTMLElement>(".imported"))
    bar.style.pointerEvents = "none";

  byId("clock").textContent = now().toLocaleString("en-US", {
    timeZone: ZONE,
    dateStyle: "long",
    timeStyle: "short",
  });

  const waiting = world.sites.flatMap((site) =>
    (world.waiting.get(site.id) ?? []).map((proposal) => {
      const why = {
        missing: "is no longer in the feed",
        cancelled: "is marked as cancelled",
        "marked-free": "is marked as free",
        "dates-changed": "was dropped when the dates changed",
      }[proposal.reason];
      return el(
        "li",
        {},
        `${site.name}: ${list(proposal.ranges)} ${why}.`,
        proposal.suspectedEcho && " It was probably a copy of your own block.",
        proposal.wholeFeedVanished && " Everything vanished at once, so check the site first.",
        el(
          "div",
          { class: "buttons" },
          button("Approve release", `approve-${proposal.id}`, "action", () =>
            syncSite(site, [proposal.id]),
          ),
        ),
      );
    }),
  );
  fill("approvals", waiting, "Nothing is waiting. Nights that leave a feed show up here.");
  fill(
    "conflicts",
    conflicts.map((conflict) => el("li", {}, conflict.text)),
    "No nights are held twice.",
  );
  fill(
    "log",
    world.log.flat().map((entry) => {
      const [time = "", text = ""] = entry.split("|");
      return el("li", {}, el("time", {}, time), text);
    }),
    "Book a few stays, then sync.",
  );
  byId("next").textContent = nextStep(waiting.length, conflicts.length);
  byId("sync").classList.toggle("pulse", world.dirty);
  void drawSites();
  if (focused) {
    document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }
}

/** One sentence on what to do now, so the page never leaves a visitor guessing. */
function nextStep(waiting: number, conflicts: number): string {
  const broken = world.sites.find((site) => site.feed !== "works");
  if (world.dirty) {
    return broken
      ? `${broken.name} now sends ${FEEDS[broken.feed]}. Press Sync and watch the house: nothing it had blocked should reopen.`
      : "You changed a calendar, but Rental Sync hasn’t read it yet. Press Sync.";
  }
  if (waiting > 0) {
    return "Some nights left a feed. They stay blocked until you press “Approve release” under “Waiting for your approval”.";
  }
  if (conflicts > 0) return "Two sources hold the same night. See “Conflicts” below.";
  if (broken) {
    return `${broken.name} still sends ${FEEDS[broken.feed]}, and nothing it had blocked has reopened. Set it back to “${FEEDS.works}” under “The sites” when you’re done.`;
  }
  if (world.log.length === 0) {
    return "Click a day in Harbor Stays’ or Dune & Door’s calendar to book 3 nights, then press Sync.";
  }
  return "All in step. Try cancelling a stay, or break a feed under “The sites”, then press Sync.";
}

function fill(id: string, items: HTMLElement[], empty: string): void {
  byId(id).replaceChildren(...(items.length > 0 ? items : [el("li", { class: "quiet" }, empty)]));
}

const FEEDS: Record<FeedState, string> = {
  works: "its real calendar",
  down: "an error (503)",
  cut: "a file cut short",
  page: "a sign-in page",
  empty: "a valid but empty calendar",
};

async function drawSites(): Promise<void> {
  const { sites, history } = world;
  const states = await Promise.all(sites.map((site) => history.state(site.id)));
  // Something else may have been drawn while waiting.
  if (sites !== world.sites) return;
  const focused = document.activeElement?.getAttribute("data-key");
  const open = new Set(
    [...document.querySelectorAll("details[open]")].map((node) => node.getAttribute("data-key")),
  );
  byId("sites").replaceChildren(
    ...sites.map((site, i) => {
      const choose = el(
        "select",
        { "data-key": `${site.id}-feed` },
        ...Object.entries(FEEDS).map(([value, text]) => el("option", { value }, text)),
      );
      choose.value = site.feed;
      choose.addEventListener("change", () => {
        site.feed = choose.value as FeedState;
        world.dirty = true;
        draw();
      });
      const copies = el("input", { type: "checkbox", "data-key": `${site.id}-copies` });
      copies.checked = site.copies;
      copies.addEventListener("change", () => {
        site.copies = copies.checked;
        world.dirty = true;
        draw();
      });
      const details = el(
        "details",
        { "data-key": `${site.id}-text` },
        el("summary", {}, "Calendar we publish for this site"),
        el("pre", { tabindex: "0" }, publishedFor(site).replaceAll("\r\n", "\n").trim()),
      );
      details.open = open.has(`${site.id}-text`);
      const age = {
        "never-read": "Not read yet.",
        stale: "Stale: not read completely for more than 6 hours.",
        incomplete: "The last check did not read it completely.",
        current: "Up to date.",
      }[freshness(states[i] ?? null, now(), 6 * HOUR)];
      return el(
        "fieldset",
        {},
        el("legend", {}, site.name),
        el("p", { class: "quiet" }, age),
        el("label", {}, "Sends us", choose),
        el("label", {}, copies, "Copies our blocks into its own calendar"),
        details,
      );
    }),
  );
  if (focused) {
    document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }
}

/** One thing at a time, then draw. */
async function run(action: () => unknown): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await action();
  } finally {
    busy = false;
    draw();
  }
}

byId("tries").append(
  ...TRIES.map(({ name, story, start }, i) =>
    button(name, `try-${i}`, "action", async () => {
      world = newWorld();
      await start();
      byId("story").textContent = story;
      // On a narrow screen, bring the stays into view instead of June 1.
      requestAnimationFrame(() => {
        const scroll = document.querySelector<HTMLElement>(".scroll");
        const stay = scroll?.querySelector<HTMLElement>(".stay");
        if (!scroll || !stay) return;
        const name = scroll.querySelector<HTMLElement>(".name")?.offsetWidth ?? 0;
        const left = stay.getBoundingClientRect().left - scroll.getBoundingClientRect().left;
        scroll.scrollLeft += left - name - 24;
      });
    }),
  ),
);
byId("sync").addEventListener("click", () => run(hour));
byId("day").addEventListener("click", () =>
  run(async () => {
    for (let i = 0; i < 12; i++) await hour();
  }),
);
byId("reset").addEventListener("click", () =>
  run(() => {
    world = newWorld();
    byId("story").textContent = "";
  }),
);
(document.querySelector("#tries button") as HTMLButtonElement).click();
