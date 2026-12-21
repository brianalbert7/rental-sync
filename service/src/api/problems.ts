/**
 * Every error is a problem document (RFC 9457): one shape, a stable `code` to
 * act on, and a `title` for people. Nothing from the request is ever repeated
 * in it: JSON parser messages quote the body, and a body may hold a link.
 */

import type { FastifyError, FastifyInstance } from "fastify";

export interface Problem {
  readonly type: "about:blank";
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly errors?: readonly { readonly field: string; readonly message: string }[];
}

/** Thrown by routes. Its words are written here, so they are safe to show. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
  ) {
    super(title);
  }
}

export const notFound = (what: string) => new ApiError(404, "not-found", `${what} not found.`);

const problem = (status: number, code: string, title: string, more: Partial<Problem> = {}) =>
  ({ type: "about:blank", status, code, title, ...more }) satisfies Problem;

/** Fastify's own client errors, by code, with words that quote nothing. */
const CLIENT_ERRORS: Record<string, [number, string, string]> = {
  FST_ERR_CTP_INVALID_JSON_BODY: [400, "invalid-json", "The body is not valid JSON."],
  FST_ERR_CTP_EMPTY_JSON_BODY: [400, "invalid-json", "The body is empty."],
  FST_ERR_CTP_BODY_TOO_LARGE: [413, "body-too-large", "The body is too large."],
  FST_ERR_CTP_INVALID_MEDIA_TYPE: [415, "unsupported-media-type", "Send JSON."],
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: [400, "invalid-request", "Content-Length is wrong."],
};

export function registerProblems(app: FastifyInstance) {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    let body: Problem;
    if (error instanceof ApiError) {
      body = problem(
        error.status,
        error.code,
        error.title,
        error.detail ? { detail: error.detail } : {},
      );
    } else if (error.validation) {
      body = problem(400, "invalid-request", "The request is not valid.", {
        // Where and which rule, never the value that broke it. A missing
        // field's name is ours, from the schema; an unknown field's name came
        // with the request, so only the object that held it is named.
        errors: error.validation.map((issue) => ({
          field: `${error.validationContext ?? "body"}${issue.instancePath}${
            typeof issue.params?.missingProperty === "string"
              ? `/${issue.params.missingProperty}`
              : ""
          }`,
          message: issue.message ?? "is not valid",
        })),
      });
    } else if (error.code && CLIENT_ERRORS[error.code]) {
      const [status, code, title] = CLIENT_ERRORS[error.code] as [number, string, string];
      body = problem(status, code, title);
    } else if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      body = problem(error.statusCode, "invalid-request", "The request could not be handled.");
    } else {
      // Only facts that hold no request data: the class and code of the error.
      request.log.error({ err: { name: error.name, code: error.code } }, "request failed");
      body = problem(500, "internal", "Something went wrong.");
    }
    return reply.status(body.status).type("application/problem+json").send(body);
  });

  app.setNotFoundHandler((_request, reply) =>
    reply
      .status(404)
      .type("application/problem+json")
      .send(problem(404, "no-such-route", "There is nothing at this address.")),
  );
}
