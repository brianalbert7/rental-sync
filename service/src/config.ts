/**
 * Settings, all from environment variables and all checked at start, so a
 * container platform can supply them and a bad one stops the process before it
 * serves anything. Errors name the variable but never repeat its value: later
 * settings hold secrets.
 */

export interface Config {
  /** Where to listen. `127.0.0.1` unless told otherwise: the API holds calendar links. */
  readonly host: string;
  readonly port: number;
  /** How long a stop may take before the process gives up and exits with an error. */
  readonly shutdownMs: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

type Env = Readonly<Record<string, string | undefined>>;

export function loadConfig(env: Env): Config {
  return {
    host: text(env, "HOST", "127.0.0.1"),
    port: whole(env, "PORT", 3000, 1, 65_535),
    shutdownMs: whole(env, "SHUTDOWN_TIMEOUT_MS", 10_000, 1, 120_000),
  };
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
