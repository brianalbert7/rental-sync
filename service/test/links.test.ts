import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { Keyring, LinkUnreadable } from "../src/links.js";

const key = () => randomBytes(32);
const LINK = "https://calendar.example.com/export/a1b2c3d4e5f6.ics";

describe("Keyring", () => {
  it("decrypts what it encrypted, for the same source only", () => {
    const keys = new Keyring(new Map([[1, key()]]));
    const encrypted = keys.encrypt(LINK, "beach/airbnb");
    expect(keys.decrypt(encrypted, "beach/airbnb")).toBe(LINK);
    expect(() => keys.decrypt(encrypted, "beach/vrbo")).toThrow(LinkUnreadable);
  });

  it("never gives the same bytes twice, and the bytes hold no part of the link", () => {
    const keys = new Keyring(new Map([[1, key()]]));
    const [a, b] = [keys.encrypt(LINK, "s"), keys.encrypt(LINK, "s")];
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    for (const bytes of [a.ciphertext, b.ciphertext]) {
      expect(bytes.toString("latin1")).not.toContain("calendar.example.com");
      expect(bytes.toString("latin1")).not.toContain("a1b2c3d4e5f6");
    }
  });

  it("refuses a changed byte anywhere, a wrong key, an unknown version, and short input", () => {
    const keys = new Keyring(new Map([[1, key()]]));
    const good = keys.encrypt(LINK, "s");
    for (let i = 0; i < good.ciphertext.length; i++) {
      const bad = Buffer.from(good.ciphertext);
      bad[i] = (bad[i] as number) ^ 1;
      expect(() => keys.decrypt({ ...good, ciphertext: bad }, "s")).toThrow(LinkUnreadable);
    }
    const other = new Keyring(new Map([[1, key()]]));
    expect(() => other.decrypt(good, "s")).toThrow(LinkUnreadable);
    expect(() => keys.decrypt({ ...good, keyVersion: 2 }, "s")).toThrow(LinkUnreadable);
    expect(() =>
      keys.decrypt({ ...good, ciphertext: good.ciphertext.subarray(0, 28) }, "s"),
    ).toThrow(LinkUnreadable);
  });

  it("says nothing about why a link could not be read", () => {
    const keys = new Keyring(new Map([[1, key()]]));
    const error = (() => {
      try {
        keys.decrypt(keys.encrypt(LINK, "s"), "t");
      } catch (caught) {
        return caught as Error;
      }
      return undefined;
    })();
    expect(error?.message).toBe("The calendar link could not be decrypted.");
    expect(error?.cause).toBeUndefined();
  });

  it("encrypts with the newest key and still reads with the older ones", () => {
    const [one, two] = [key(), key()];
    const old = new Keyring(new Map([[1, one]]));
    const both = new Keyring(
      new Map([
        [1, one],
        [2, two],
      ]),
    );
    const before = old.encrypt(LINK, "s");
    expect(both.current).toBe(2);
    expect(both.decrypt(before, "s")).toBe(LINK);
    expect(both.encrypt(LINK, "s").keyVersion).toBe(2);
  });

  it("reads LINK_KEYS, and never repeats it in an error", () => {
    const [a, b] = [key().toString("base64"), key().toString("base64")];
    expect(Keyring.fromEnv(`1:${a}, 2:${b}`).current).toBe(2);
    for (const bad of [
      undefined,
      "",
      a,
      `1:${a.slice(1)}`,
      `0:${a}`,
      `1:${a},1:${b}`,
      `1:${randomBytes(16).toString("base64")}`,
    ]) {
      let message = "";
      try {
        Keyring.fromEnv(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(a.slice(0, 12));
      expect(message).not.toContain(b.slice(0, 12));
    }
  });
});
