import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("listens only on this machine unless told otherwise", () => {
    expect(loadConfig({})).toEqual({
      host: "127.0.0.1",
      port: 3000,
      shutdownMs: 10_000,
      logLevel: "info",
    });
  });

  it("takes every setting from the environment, as a container platform gives them", () => {
    expect(
      loadConfig({
        HOST: "0.0.0.0",
        PORT: "8080",
        SHUTDOWN_TIMEOUT_MS: "25000",
        LOG_LEVEL: "warn",
      }),
    ).toEqual({ host: "0.0.0.0", port: 8080, shutdownMs: 25_000, logLevel: "warn" });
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
