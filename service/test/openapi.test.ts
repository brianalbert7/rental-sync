/** The OpenAPI document: committed, complete, and free of anything real. */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openApiDocument } from "../src/openapi.js";
import { LINK } from "./support/api.js";
import { expectNothingSensitive, secretsOfLink } from "./support/exposure.js";

interface Operation {
  security?: unknown[];
  responses: Record<string, { content?: Record<string, unknown> }>;
  summary?: string;
}
type Document = {
  security: unknown[];
  paths: Record<string, Record<string, Operation>>;
};

const committed = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));

describe("the OpenAPI document", () => {
  it("matches the committed openapi.json. If the API changed on purpose: npm run openapi", async () => {
    expect(await openApiDocument()).toEqual(committed);
  });

  it("asks for a token on every /v1 operation, and documents the refusal", async () => {
    const document = (await openApiDocument()) as Document;
    expect(document.security).toEqual([{ token: [] }]);
    const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
    );
    expect(operations.length).toBeGreaterThan(12);
    for (const { path, method, operation } of operations) {
      const name = `${method.toUpperCase()} ${path}`;
      expect(operation.summary, name).toBeTruthy();
      if (path.startsWith("/v1/")) {
        expect(operation.security, name).toBeUndefined();
        expect(operation.responses["401"], name).toBeDefined();
      } else {
        expect(operation.security, name).toEqual([]);
      }
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) >= 400) {
          expect(Object.keys(response.content ?? {}), `${name} ${status}`).toEqual([
            "application/problem+json",
          ]);
        }
      }
    }
  });

  it("uses only made-up examples, on reserved domains", async () => {
    const text = JSON.stringify(await openApiDocument());
    const hosts = [...text.matchAll(/https?:\/\/([^/"\\]+)/g)].map((match) => match[1]);
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) expect(host).toMatch(/(^|\.)example\.(com|org|net)$/);
    expectNothingSensitive(text, secretsOfLink(LINK));
  });

  it("never offers a link in a response", async () => {
    const document = (await openApiDocument()) as Document;
    for (const methods of Object.values(document.paths)) {
      for (const operation of Object.values(methods)) {
        for (const response of Object.values(operation.responses)) {
          expect(JSON.stringify(response)).not.toMatch(/"link"/);
        }
      }
    }
  });
});
