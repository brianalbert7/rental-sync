/** Why a calendar could not be obtained. */

export type FetchFailureCode =
  | "invalid-url"
  | "host-not-allowed"
  | "address-not-allowed"
  | "too-many-redirects"
  | "http-status"
  | "too-large"
  | "cut-short"
  | "unsupported-encoding"
  | "timeout"
  | "cancelled"
  | "network"
  /** The input threw something that was not a `CalendarUnavailable`. */
  | "unknown";

export interface FetchFailure {
  readonly code: FetchFailureCode;
  /** Whether the same request might work later without anyone changing anything. */
  readonly retryable: boolean;
  /** The HTTP status, when there was one. */
  readonly httpStatus?: number;
  /** How long the server asked us to wait. */
  readonly retryAfterMs?: number;
}

/**
 * Thrown by a `CalendarInput` to say why. Holds nothing that could reveal the
 * feed's link: no URL, no host, and no `cause`, since network errors name both.
 */
export class CalendarUnavailable extends Error implements FetchFailure {
  override readonly name = "CalendarUnavailable";
  readonly code: FetchFailureCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(failure: FetchFailure) {
    super(`The calendar could not be obtained (${failure.code}).`);
    this.code = failure.code;
    this.retryable = failure.retryable;
    if (failure.httpStatus !== undefined) this.httpStatus = failure.httpStatus;
    if (failure.retryAfterMs !== undefined) this.retryAfterMs = failure.retryAfterMs;
  }
}

/** Only the safe facts about whatever an input threw. */
export function failureOf(error: unknown): FetchFailure {
  if (!(error instanceof CalendarUnavailable)) return { code: "unknown", retryable: true };
  const { code, retryable, httpStatus, retryAfterMs } = error;
  return {
    code,
    retryable,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
