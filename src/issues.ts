import type { CalendarDate } from "./dates.js";

/**
 * What can be wrong with a feed, and how much it matters.
 *
 * - `fatal`: the file cannot be trusted. Nothing in it is used.
 * - `incomplete`: something that may hold unavailable nights was not
 *   understood. What was understood is used, but nothing may be released.
 * - `notice`: understood, with an assumption worth showing someone.
 */
const SEVERITY = {
  "empty-input": "fatal",
  "too-large": "fatal",
  "not-a-calendar": "fatal",
  malformed: "fatal",
  "unsupported-version": "fatal",
  "unsupported-calendar-system": "fatal",
  "unsupported-method": "fatal",
  "nothing-understood": "fatal",

  "unsupported-component": "incomplete",
  "unsupported-recurrence": "incomplete",
  "repeated-property": "incomplete",
  "missing-start": "incomplete",
  "invalid-start": "incomplete",
  "invalid-end": "incomplete",
  "invalid-duration": "incomplete",
  "end-and-duration": "incomplete",
  "end-before-start": "incomplete",
  "unknown-time-zone": "incomplete",
  "unknown-status": "incomplete",

  "missing-version": "notice",
  "missing-uid": "notice",
  "duplicate-uid": "notice",
  "mixed-date-and-time": "notice",
  "no-night-covered": "notice",
  "free-event-blocked": "notice",
  "free-event-ignored": "notice",
  "own-event-skipped": "notice",
} as const;

export type IssueCode = keyof typeof SEVERITY;
export type IssueSeverity = (typeof SEVERITY)[IssueCode];

/**
 * A problem found in a feed. It never carries text from the feed other than
 * the event's UID: summaries and raw lines can hold guest names, and issues
 * end up in logs.
 */
export interface FeedIssue {
  readonly code: IssueCode;
  readonly severity: IssueSeverity;
  readonly message: string;
  /** Position of the event in the file, counting from 1. */
  readonly event?: number;
  readonly uid?: string;
  /**
   * The event's own dates on the property's calendar, as far as they could be
   * read. For a repeating event, those of this entry only.
   */
  readonly starts?: CalendarDate;
  readonly ends?: CalendarDate;
}

export function issue(
  code: IssueCode,
  message: string,
  where: Partial<Pick<FeedIssue, "event" | "starts" | "ends">> & { uid?: string | null } = {},
): FeedIssue {
  return {
    code,
    severity: SEVERITY[code],
    message,
    ...(where.event === undefined ? {} : { event: where.event }),
    ...(where.uid ? { uid: where.uid } : {}),
    ...(where.starts ? { starts: where.starts } : {}),
    ...(where.ends ? { ends: where.ends } : {}),
  };
}
