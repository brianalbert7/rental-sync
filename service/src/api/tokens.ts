/**
 * API tokens. A token is 32 random bytes, shown once when it is made and never
 * stored: the service keeps only SHA-256 hashes, in `API_TOKEN_HASHES`. Several
 * hashes may be listed, so a token can be replaced without downtime: add the
 * new one, move clients, remove the old one.
 *
 * SHA-256 without a salt is enough here, unlike for passwords: a token has 256
 * random bits, so there is nothing to guess from its hash.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ConfigError } from "../config.js";

const TOKEN = /^rsk_[A-Za-z0-9_-]{43}$/;

/** A new token. The `rsk_` prefix lets secret scanners recognise one that leaked. */
export function newToken(): string {
  return `rsk_${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class TokenVerifier {
  readonly #hashes: readonly Buffer[];

  constructor(hashes: readonly string[]) {
    if (hashes.length === 0) throw new ConfigError("At least one API token hash is needed.");
    this.#hashes = hashes.map((hash) => Buffer.from(hash, "hex"));
  }

  /** Reads `API_TOKEN_HASHES`: SHA-256 hashes in hex, separated by commas. */
  static fromEnv(value: string | undefined): TokenVerifier {
    if (!value)
      throw new ConfigError("API_TOKEN_HASHES is required. Make one with `npm run token`.");
    const hashes = value.split(",").map((hash) => hash.trim().toLowerCase());
    if (!hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash))) {
      throw new ConfigError("API_TOKEN_HASHES must be SHA-256 hashes in hex, separated by commas.");
    }
    return new TokenVerifier(hashes);
  }

  /**
   * The hash of the token in an `Authorization: Bearer …` header, if it is one
   * of ours; otherwise null. Every stored hash is compared, in constant time,
   * so the time taken says nothing about which or how much matched.
   */
  verify(header: string | undefined): string | null {
    const token = /^Bearer (\S+)$/.exec(header ?? "")?.[1];
    if (!token || !TOKEN.test(token)) return null;
    const hash = createHash("sha256").update(token).digest();
    let match = false;
    for (const known of this.#hashes) match = timingSafeEqual(hash, known) || match;
    return match ? hash.toString("hex") : null;
  }
}
