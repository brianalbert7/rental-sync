import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, loadWorkerConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("listens only on this machine unless told otherwise", () => {
    expect(loadConfig({})).toEqual({
      host: "127.0.0.1",
      port: 3000,
      shutdownMs: 10_000,
      logLevel: "info",
      metrics: { host: "127.0.0.1", port: 9464 },
    });
  });

  it("takes every setting from the environment, as a container platform gives them", () => {
    expect(
      loadConfig({
        HOST: "0.0.0.0",
        PORT: "8080",
        SHUTDOWN_TIMEOUT_MS: "25000",
        LOG_LEVEL: "warn",
        METRICS_HOST: "0.0.0.0",
        METRICS_PORT: "9100",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: 8080,
      shutdownMs: 25_000,
      logLevel: "warn",
      metrics: { host: "0.0.0.0", port: 9100 },
    });
  });

  it.each([
    ["PORT", ""],
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "8.5"],
    ["PORT", "1e3"],
    ["PORT", " 8080"],
    ["PORT", "-1"],
    ["PORT", "eighty"],
    ["SHUTDOWN_TIMEOUT_MS", "0"],
    ["SHUTDOWN_TIMEOUT_MS", "120001"],
    ["HOST", ""],
    ["HOST", " 0.0.0.0"],
    ["LOG_LEVEL", "verbose"],
    ["METRICS_PORT", "-1"],
    ["METRICS_PORT", "65536"],
    ["METRICS_HOST", ""],
  ])("refuses %s=%j", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
  });

  it("names the setting but never repeats its value, since later ones are secrets", () => {
    const secret = "s3cret-value-that-must-not-show";
    let message = "";
    try {
      loadConfig({ PORT: secret });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("PORT");
    expect(message).not.toContain(secret);
  });
});

describe("loadWorkerConfig", () => {
  it("runs four jobs at once, with its own operations port, unless told otherwise", () => {
    expect(loadWorkerConfig({})).toEqual({
      concurrency: 4,
      shutdownMs: 10_000,
      logLevel: "info",
      metrics: { host: "127.0.0.1", port: 9465 },
    });
    expect(
      loadWorkerConfig({ WORKER_CONCURRENCY: "16", METRICS_PORT: "0", LOG_LEVEL: "debug" }),
    ).toMatchObject({ concurrency: 16, logLevel: "debug", metrics: { port: 0 } });
  });

  it.each([
    ["WORKER_CONCURRENCY", "0"],
    ["WORKER_CONCURRENCY", "65"],
    ["WORKER_CONCURRENCY", "four"],
    ["METRICS_PORT", "99999"],
  ])("refuses %s=%j", (name, value) => {
    expect(() => loadWorkerConfig({ [name]: value })).toThrow(ConfigError);
  });
});
