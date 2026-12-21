/**
 * Calendar links are credentials: anyone with one can read the bookings. They
 * are stored only encrypted, with AES-256-GCM.
 *
 * - A fresh random 12-byte IV for every encryption, so the same link stored
 *   twice gives different bytes.
 * - The source ID is bound in as associated data: a value copied to another
 *   row cannot be decrypted there, so links cannot be swapped between sources.
 * - GCM's tag detects any change to the bytes. A wrong key, a changed byte or a
 *   wrong row all fail the same way, without saying which.
 * - Every value records the version of its key, so keys can be replaced: add a
 *   new one, re-encrypt, then remove the old one.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { ConfigError } from "./config.js";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptedLink {
  /** IV, then tag, then the encrypted text. */
  readonly ciphertext: Buffer;
  readonly keyVersion: number;
}

/** Thrown when a link cannot be decrypted. Says nothing about why, on purpose. */
export class LinkUnreadable extends Error {
  override readonly name = "LinkUnreadable";
  constructor() {
    super("The calendar link could not be decrypted.");
  }
}

export class Keyring {
  readonly #keys: ReadonlyMap<number, Buffer>;
  /** New links use the highest version. */
  readonly current: number;

  constructor(keys: ReadonlyMap<number, Buffer>) {
    if (keys.size === 0) throw new ConfigError("At least one link key is needed.");
    for (const [version, key] of keys) {
      if (!Number.isInteger(version) || version < 1 || key.length !== 32) {
        throw new ConfigError("Each link key needs a version from 1 and exactly 32 bytes.");
      }
    }
    this.#keys = new Map(keys);
    this.current = Math.max(...keys.keys());
  }

  /**
   * A key for another purpose, derived from the current link key (HKDF), so the
   * service needs no second secret. It changes when a new link key is added.
   */
  derive(purpose: string): Buffer {
    const key = this.#keys.get(this.current) as Buffer;
    return Buffer.from(
      hkdfSync("sha256", key, Buffer.alloc(0), `rental-sync-service/${purpose}`, 32),
    );
  }

  /**
   * Reads `LINK_KEYS`: `version:base64key` pairs separated by commas, such as
   * `1:…,2:…`. Generate a key with `openssl rand -base64 32`. Errors never
   * quote the value.
   */
  static fromEnv(value: string | undefined): Keyring {
    if (!value) throw new ConfigError("LINK_KEYS is required.");
    const keys = new Map<number, Buffer>();
    for (const pair of value.split(",")) {
      const match = /^(\d{1,4}):([A-Za-z0-9+/]{43}=)$/.exec(pair.trim());
      if (!match) throw new ConfigError("LINK_KEYS must be version:base64key pairs.");
      const version = Number(match[1]);
      if (keys.has(version)) throw new ConfigError("LINK_KEYS has a version twice.");
      keys.set(version, Buffer.from(match[2] as string, "base64"));
    }
    return new Keyring(keys);
  }

  encrypt(link: string, sourceId: string): EncryptedLink {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#key(this.current), iv);
    cipher.setAAD(associated(sourceId));
    const body = Buffer.concat([cipher.update(link, "utf8"), cipher.final()]);
    return {
      ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]),
      keyVersion: this.current,
    };
  }

  decrypt(encrypted: EncryptedLink, sourceId: string): string {
    const key = this.#keys.get(encrypted.keyVersion);
    const { ciphertext } = encrypted;
    if (!key || ciphertext.length <= IV_BYTES + TAG_BYTES) throw new LinkUnreadable();
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, ciphertext.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(associated(sourceId));
      decipher.setAuthTag(ciphertext.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const body = ciphertext.subarray(IV_BYTES + TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      // Node's message is harmless, but one rule is simpler: say nothing.
      throw new LinkUnreadable();
    }
  }

  #key(version: number): Buffer {
    const key = this.#keys.get(version);
    if (!key) throw new LinkUnreadable();
    return key;
  }
}

// Versioned, so a later change of format cannot be confused with this one.
const associated = (sourceId: string) => Buffer.from(`rental-sync-service/link/v1/${sourceId}`);
