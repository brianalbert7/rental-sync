/**
 * Settings, all from environment variables and all checked at start, so a
 * container platform can supply them and a bad one stops the process before it
 * serves anything. Errors name the variable but never repeat its value: later
 * settings hold secrets.
 */

import { readFileSync } from "node:fs";

export interface Config {
  /** Where to listen. `127.0.0.1` unless told otherwise: the API holds calendar links. */
  readonly host: string;
  readonly port: number;
  /** How long a stop may take before the process gives up and exits with an error. */
  readonly shutdownMs: number;
  readonly logLevel: LogLevel;
  readonly metrics: MetricsConfig;
}

/** The operations port: probes and `/metrics`. Never exposed to clients. */
export interface MetricsConfig {
  readonly host: string;
  /** 0: no operations port. */
  readonly port: number;
}

const LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LEVELS)[number];

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

type Env = Readonly<Record<string, string | undefined>>;

/** Settings that hold secrets. Each may instead name a file, as `NAME_FILE`. */
export const SECRET_SETTINGS = ["DATABASE_URL", "LINK_KEYS", "API_TOKEN_HASHES"] as const;

/**
 * The environment, with each secret read from its `_FILE` if one is named:
 * Docker's and Kubernetes's way to give a secret as a mounted file, so it is
 * not in the environment, where `docker inspect` and crash reports show it.
 * Setting both forms is an error: which one wins would be a guess.
 */
export function withSecretFiles(
  env: Env,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Env {
  const resolved: Record<string, string | undefined> = { ...env };
  for (const name of SECRET_SETTINGS) {
    const path = env[`${name}_FILE`];
    if (path === undefined) continue;
    if (env[name] !== undefined) {
      throw new ConfigError(`Set ${name} or ${name}_FILE, not both.`);
    }
    let value: string;
    try {
      value = read(path);
    } catch {
      throw new ConfigError(`${name}_FILE names a file that cannot be read.`);
    }
    resolved[name] = value.trim();
  }
  return resolved;
}

export function loadConfig(env: Env): Config {
  return {
    host: text(env, "HOST", "127.0.0.1"),
    port: whole(env, "PORT", 3000, 1, 65_535),
    shutdownMs: whole(env, "SHUTDOWN_TIMEOUT_MS", 10_000, 1, 120_000),
    logLevel: level(env.LOG_LEVEL),
    metrics: metrics(env, 9464),
  };
}

export interface WorkerConfig {
  /** Jobs at once in one worker process. */
  readonly concurrency: number;
  readonly shutdownMs: number;
  readonly logLevel: LogLevel;
  readonly metrics: MetricsConfig;
}

export function loadWorkerConfig(env: Env): WorkerConfig {
  return {
    concurrency: whole(env, "WORKER_CONCURRENCY", 4, 1, 64),
    shutdownMs: whole(env, "SHUTDOWN_TIMEOUT_MS", 10_000, 1, 120_000),
    logLevel: level(env.LOG_LEVEL),
    // Its own default, so an API and a worker on one machine do not collide.
    metrics: metrics(env, 9465),
  };
}

function metrics(env: Env, fallback: number): MetricsConfig {
  return {
    host: text(env, "METRICS_HOST", "127.0.0.1"),
    port: whole(env, "METRICS_PORT", fallback, 0, 65_535),
  };
}

function level(value: string | undefined): LogLevel {
  if (value === undefined) return "info";
  const found = LEVELS.find((name) => name === value);
  if (!found) throw new ConfigError(`LOG_LEVEL must be one of ${LEVELS.join(", ")}.`);
  return found;
}

function text(env: Env, name: string, fallback: string): string {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value.trim() === "" || value.trim() !== value) {
    throw new ConfigError(`${name} must not be empty or start or end with spaces.`);
  }
  return value;
}

function whole(env: Env, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  // Digits only: Number("") is 0, Number("1e3") is 1000 and Number(" 8 ") is 8.
  const number = /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
  if (!(number >= min && number <= max)) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return number;
}
