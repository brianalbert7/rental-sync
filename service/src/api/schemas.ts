/**
 * Every request and response shape, once. Fastify checks requests against
 * these at run time, writes responses through them (so a field that is not
 * here is never sent, whatever a handler returns), and the OpenAPI document is
 * generated from them. Examples are made up: `example.com` names nobody.
 */

import { Type } from "@fastify/type-provider-typebox";

const PROPERTY = "^[a-z0-9][a-z0-9._-]{0,63}$";
const NAME = "^[a-z0-9][a-z0-9._-]{0,62}$";
const DATE = "^\\d{4}-\\d{2}-\\d{2}$";

export const PropertyParams = Type.Object({
  propertyId: Type.String({ pattern: PROPERTY, examples: ["beach-house"] }),
});

export const SourceParams = Type.Object({
  propertyId: Type.String({ pattern: PROPERTY, examples: ["beach-house"] }),
  name: Type.String({ pattern: NAME, examples: ["airbnb"] }),
});

export const ReleaseParams = Type.Object({
  propertyId: Type.String({ pattern: PROPERTY }),
  name: Type.String({ pattern: NAME }),
  releaseId: Type.String({ pattern: "^rel_[A-Za-z0-9_-]{22}$" }),
});

export const RequestParams = Type.Object({ id: Type.String({ format: "uuid" }) });

const Limit = Type.Integer({ minimum: 1, maximum: 200, default: 50 });
const Cursor = Type.String({
  maxLength: 200,
  description: "`nextCursor` from the previous page. Opaque.",
});

const Range = Type.Object(
  {
    start: Type.String({ pattern: DATE, description: "First night." }),
    end: Type.String({ pattern: DATE, description: "Check-out day: not a night." }),
  },
  { description: "Nights from `start` up to, not including, `end`." },
);

// ——— Errors ———

export const Problem = Type.Object(
  {
    type: Type.Literal("about:blank"),
    status: Type.Integer(),
    code: Type.String({ description: "Stable: act on this, not on the title." }),
    title: Type.String(),
    detail: Type.Optional(Type.String()),
    errors: Type.Optional(
      Type.Array(Type.Object({ field: Type.String(), message: Type.String() })),
    ),
  },
  {
    $id: "Problem",
    description: "RFC 9457. Never repeats a value from the request.",
    examples: [
      {
        type: "about:blank",
        status: 404,
        code: "not-found",
        title: "Source not found.",
      },
    ],
  },
);

const WHEN: Record<number, string> = {
  400: "The request is not valid. `errors` lists each problem.",
  401: "No valid API token.",
  404: "Nothing by that name.",
  409: "It conflicts with the current state: see `code`.",
  413: "The body is too large.",
  415: "Send JSON.",
  422: "This Idempotency-Key was used for a different request.",
  500: "Something went wrong. The cause is logged, not sent.",
  503: "Not ready to take requests.",
};

/** Error responses, each a problem document. */
export const errors = (...statuses: number[]) =>
  Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        description: WHEN[status] ?? "A problem.",
        content: { "application/problem+json": { schema: Type.Ref("Problem") } },
      },
    ]),
  );

/** Documents the header; the route checks it, to answer with its own code. */
export const IdempotencyHeaders = Type.Object({
  "idempotency-key": Type.Optional(
    Type.String({
      description:
        "Optional. 1 to 255 visible ASCII characters, unique per change, such as a UUID. A retry with the same key and body gets the first answer back, with `Idempotent-Replayed: true`, and changes nothing. Kept 24 hours.",
      examples: ["5f0c2a9e-3b1d-4e8a-9c7f-2d6b1a0e4c93"],
    }),
  ),
});

// ——— Sources ———

const Link = Type.String({
  minLength: 8,
  maxLength: 2048,
  writeOnly: true,
  description:
    "The calendar's https (or webcal) address. A credential: stored encrypted, never returned.",
  examples: ["https://calendar.example.com/ical/listing-1234.ics"],
});
const TimeZone = Type.String({
  minLength: 1,
  maxLength: 64,
  description: "The property's IANA time zone. Times in the feed are read in it.",
  examples: ["America/New_York"],
});
const EveryMinutes = Type.Integer({
  minimum: 15,
  maximum: 1440,
  description: "How often to read it when all is well. Sites refresh every 30 minutes to 3 hours.",
  examples: [60],
});

const CopiesImports = Type.Boolean({
  description:
    "Its site puts the nights it imports from this service into its own calendar under new IDs. Such copies are then marked, still block here, and are never published. Leave it off unless the site is known to do this.",
});

export const NewSource = Type.Object(
  {
    name: Type.String({ pattern: NAME, examples: ["airbnb"] }),
    timeZone: TimeZone,
    link: Link,
    everyMinutes: Type.Optional(EveryMinutes),
    enabled: Type.Optional(Type.Boolean({ default: true })),
    copiesImports: Type.Optional(CopiesImports),
  },
  { additionalProperties: false },
);

export const SourceChange = Type.Object(
  {
    timeZone: Type.Optional(TimeZone),
    link: Type.Optional(Link),
    everyMinutes: Type.Optional(EveryMinutes),
    enabled: Type.Optional(Type.Boolean()),
    copiesImports: Type.Optional(CopiesImports),
  },
  { additionalProperties: false, minProperties: 1 },
);

const Freshness = Type.Union(
  [
    Type.Literal("never-read"),
    Type.Literal("stale"),
    Type.Literal("incomplete"),
    Type.Literal("current"),
  ],
  { description: "Only `current` means the last read understood the whole calendar recently." },
);

export const Source = Type.Object(
  {
    id: Type.String({ examples: ["beach-house/airbnb"] }),
    propertyId: Type.String({ examples: ["beach-house"] }),
    name: Type.String({ examples: ["airbnb"] }),
    timeZone: Type.String({ examples: ["America/New_York"] }),
    everyMinutes: Type.Integer({ examples: [60] }),
    enabled: Type.Boolean(),
    copiesImports: CopiesImports,
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { description: "A calendar source. Its link is never returned." },
);

export const SourceStatus = Type.Object({
  freshness: Freshness,
  lastAttemptAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  lastCompleteAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  nextAttemptAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  consecutiveFailures: Type.Integer(),
  blocks: Type.Integer({ description: "Stays and blocks held for this source." }),
  awaitingApproval: Type.Integer({ description: "Releases waiting for a person." }),
});

export const SourceDetail = Type.Object({
  source: Source,
  status: SourceStatus,
});

export const SourceList = Type.Object({
  items: Type.Array(Source),
  nextCursor: Type.Union([Type.String(), Type.Null()]),
});

export const SourceQuery = Type.Object(
  {
    propertyId: Type.Optional(Type.String({ pattern: PROPERTY })),
    enabled: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Limit),
    cursor: Type.Optional(Cursor),
  },
  { additionalProperties: false },
);

// ——— Blocks and releases ———

export const Block = Type.Object({
  id: Type.String({
    description: "A hash: the feed's own event ID can name a guest, so it is never shown.",
    examples: ["blk_Q2xh1n0d9tS7mHqk3V5x8w"],
  }),
  nights: Type.Array(Range),
  waitingForRelease: Type.Boolean(),
  suspectedCopy: Type.Boolean({ description: "Probably a copy of nights we sent to the site." }),
});

export const BlockList = Type.Object({ items: Type.Array(Block) });

export const Release = Type.Object({
  id: Type.String({
    description: "Names these exact nights for this reason. Any change gives a new ID.",
    examples: ["rel_7Hc2pQ0wXk4LmN8sT1vB6e"],
  }),
  blockId: Type.String(),
  reason: Type.String({ examples: ["missing"] }),
  since: Type.String({ format: "date-time" }),
  nights: Type.Array(Range),
  wholeFeedVanished: Type.Boolean({
    description:
      "Every upcoming block disappeared at once: more likely a broken feed than cancellations.",
  }),
});

export const ReleaseList = Type.Object({ items: Type.Array(Release) });

// ——— Sync requests ———

export const SyncRequest = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    sourceId: Type.String({ examples: ["beach-house/airbnb"] }),
    kind: Type.Union([Type.Literal("sync"), Type.Literal("approve")]),
    releaseId: Type.Union([Type.String(), Type.Null()]),
    status: Type.Union([
      Type.Literal("queued"),
      Type.Literal("running"),
      Type.Literal("done"),
      Type.Literal("failed"),
    ]),
    origin: Type.Union([Type.Literal("api"), Type.Literal("schedule")], {
      description: "Asked for through the API, or queued by the schedule.",
    }),
    tries: Type.Integer({ description: "Times a worker took it." }),
    runAfter: Type.String({
      format: "date-time",
      description: "Not taken before this time. Later after each failed try.",
    }),
    createdAt: Type.String({ format: "date-time" }),
    startedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    outcome: Type.Union(
      [
        Type.Object({
          result: Type.Optional(Type.String({ examples: ["complete"] })),
          changes: Type.Optional(Type.Integer()),
          awaitingApproval: Type.Optional(Type.Integer()),
          failure: Type.Optional(Type.Union([Type.String({ examples: ["timeout"] }), Type.Null()])),
          released: Type.Optional(
            Type.Boolean({
              description:
                "Approvals only: whether the nights were opened. False if the release had changed or the calendar could not be read completely.",
            }),
          ),
          skipped: Type.Optional(Type.String({ examples: ["disabled"] })),
          replaced: Type.Optional(
            Type.Boolean({ description: "A newer request of the same kind did the work." }),
          ),
        }),
        Type.Null(),
      ],
      {
        description:
          "What the work found, once done. A calendar that could not be read is a result, not a failed job.",
      },
    ),
    failures: Type.Array(
      Type.Object({
        try: Type.Integer(),
        at: Type.String({ format: "date-time" }),
        code: Type.String({ examples: ["lease-expired"] }),
      }),
      {
        description:
          "Tries that failed for the service's own reasons, such as a worker that stopped. Codes only.",
      },
    ),
  },
  { description: "A request to read a source, or to apply one approved release." },
);

export const SyncRequestList = Type.Object({
  items: Type.Array(SyncRequest),
  nextCursor: Type.Union([Type.String(), Type.Null()]),
});

export const RequestQuery = Type.Object(
  {
    status: Type.Optional(
      Type.Union([
        Type.Literal("queued"),
        Type.Literal("running"),
        Type.Literal("done"),
        Type.Literal("failed"),
      ]),
    ),
    limit: Type.Optional(Limit),
    cursor: Type.Optional(Cursor),
  },
  { additionalProperties: false },
);

// ——— History ———

export const AttemptItem = Type.Object({
  id: Type.String(),
  startedAt: Type.String({ format: "date-time" }),
  finishedAt: Type.String({ format: "date-time" }),
  result: Type.Union([
    Type.Literal("complete"),
    Type.Literal("incomplete"),
    Type.Literal("rejected"),
    Type.Literal("unavailable"),
    Type.Literal("superseded"),
  ]),
  failure: Type.Union([
    Type.Object({
      code: Type.String({ examples: ["timeout"] }),
      retryable: Type.Boolean(),
      httpStatus: Type.Optional(Type.Integer()),
    }),
    Type.Null(),
  ]),
  issues: Type.Array(Type.String(), { description: "Kinds of problem found in the feed." }),
  changes: Type.Integer(),
  awaitingApproval: Type.Integer(),
  nextAttemptAt: Type.String({ format: "date-time" }),
});

export const AttemptList = Type.Object({
  items: Type.Array(AttemptItem),
  nextCursor: Type.Union([Type.String(), Type.Null()]),
});

export const AttemptQuery = Type.Object(
  {
    result: Type.Optional(
      Type.Union([
        Type.Literal("complete"),
        Type.Literal("incomplete"),
        Type.Literal("rejected"),
        Type.Literal("unavailable"),
        Type.Literal("superseded"),
      ]),
    ),
    limit: Type.Optional(Limit),
    cursor: Type.Optional(Cursor),
  },
  { additionalProperties: false },
);

// ——— Properties ———

export const AvailabilityQuery = Type.Object(
  {
    from: Type.String({ pattern: DATE, examples: ["2027-06-01"] }),
    to: Type.String({
      pattern: DATE,
      examples: ["2027-07-01"],
      description: "Not included. At most 731 days after `from`.",
    }),
  },
  { additionalProperties: false },
);

export const Availability = Type.Object({
  propertyId: Type.String(),
  from: Type.String(),
  to: Type.String(),
  unavailable: Type.Array(Range, {
    description:
      "Nights some calendar holds, waiting releases included. Nights not listed are free only as far as these calendars know.",
  }),
  sources: Type.Array(Type.Object({ id: Type.String(), freshness: Freshness })),
  allCurrent: Type.Boolean({
    description:
      "False if any calendar is stale, partly unreadable or never read: then free nights may not be free.",
  }),
});

export const Conflict = Type.Object({
  nights: Type.Array(Range),
  a: Type.Object({ sourceId: Type.String(), blockId: Type.String() }),
  b: Type.Object({ sourceId: Type.String(), blockId: Type.String() }),
  sameNights: Type.Boolean(),
  likelyCopy: Type.Boolean(),
  text: Type.String({ description: "One sentence for a person. Names no guest." }),
});

export const ConflictList = Type.Object({ items: Type.Array(Conflict) });

// ——— Health ———

export const Health = Type.Object({ status: Type.Literal("ok") });

const Count = Type.Integer({ minimum: 0 });
const ByKind = Type.Object({ sync: Count, approve: Count });

export const Status = Type.Object(
  {
    workersAlive: Type.Integer({
      minimum: 0,
      description: "Workers that wrote their heartbeat in the last 30 s. 0 means nothing is read.",
    }),
    jobs: Type.Object({
      queued: ByKind,
      running: ByKind,
      oldestReadySeconds: Type.Number({
        minimum: 0,
        description: "How long the oldest job that could run has waited.",
      }),
    }),
    sources: Type.Object(
      {
        current: Count,
        incomplete: Count,
        stale: Count,
        "never-read": Count,
        disabled: Count,
      },
      { description: "Enabled sources by freshness, and how many are disabled." },
    ),
    nightsHeld: Type.Integer({ minimum: 0, description: "From today (UTC) on, all sources." }),
    releasesWaiting: Count,
  },
  { $id: "Status" },
);

// ——— Outbound calendars (milestone 7) ———

export const CalendarParams = Type.Object({
  propertyId: Type.String({ pattern: PROPERTY, examples: ["beach-house"] }),
  id: Type.String({ format: "uuid" }),
});

export const NewCalendar = Type.Object(
  {
    destination: Type.Union([Type.String({ pattern: NAME }), Type.Null()], {
      description:
        "The name of the source whose site will import this calendar, so that site is never sent its own nights. Null for a calendar app or a site this service does not read.",
      examples: ["vrbo"],
    }),
  },
  { additionalProperties: false },
);

const Instant = Type.String({ format: "date-time" });

export const OutboundCalendar = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    propertyId: Type.String({ examples: ["beach-house"] }),
    destination: Type.Union([Type.String(), Type.Null()], { examples: ["vrbo"] }),
    calendarId: Type.String({
      description: "Public: it is part of every event ID, and stays when the link is replaced.",
      examples: ["0b5e2a6c-1f7d-4c8e-9a3b-6d2f4e8a1c5b"],
    }),
    createdAt: Instant,
    linkChangedAt: Instant,
    revokedAt: Type.Union([Instant, Type.Null()]),
    lastServedAt: Type.Union([Instant, Type.Null()], {
      description: "When a site last downloaded it, to the minute. Null if never.",
    }),
  },
  { description: "A calendar this service publishes. Its secret link is never returned again." },
);

export const OutboundCalendarList = Type.Object({ items: Type.Array(OutboundCalendar) });

export const OutboundCalendarWithLink = Type.Object({
  calendar: OutboundCalendar,
  path: Type.String({
    description:
      "Where the calendar is served, after this service's public address. It holds the secret: shown only now, never stored, never logged. Give it to the one site it is for.",
    examples: ["/calendars/rsc_EXAMPLEexampleEXAMPLEexampleEXAMPLEexample1.ics"],
  }),
});
