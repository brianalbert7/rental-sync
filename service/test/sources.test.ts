import { randomBytes } from "node:crypto";
import { escapeIdentifier } from "pg";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import {
  addSource,
  getSource,
  readLink,
  reencryptLinks,
  SourceRefused,
} from "../src/db/sources.js";
import { PostgresStore } from "../src/db/store.js";
import { Keyring, LinkUnreadable } from "../src/links.js";
import { A, attempt, calendar, planFor } from "./support/contract.js";
import { freshDatabase } from "./support/db.js";
import { expectNothingSensitive, secretsOfLink } from "./support/exposure.js";

const keyring = (...versions: [number, Buffer][]) => new Keyring(new Map(versions));
const LINK = "https://calendar.example.com/ical/9f8e7d6c5b4a/listing-1234.ics?s=t0k3nv4lue";
const NY = "America/New_York";

async function migrated() {
  const database = await freshDatabase();
  await migrate(database.pool);
  return database;
}

describe("sources", () => {
  it("stores a link only encrypted, and gives it back only to whoever has the key", async () => {
    const { pool } = await migrated();
    const keys = keyring([1, randomBytes(32)]);
    const added = await addSource(pool, keys, { id: "beach/airbnb", timeZone: NY, link: LINK });
    expect(added).toEqual({
      id: "beach/airbnb",
      propertyId: "beach",
      timeZone: NY,
      everyMinutes: 60,
      enabled: true,
      copiesImports: false,
      linkKeyVersion: 1,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(await getSource(pool, "beach/airbnb")).toEqual(added);
    expect(await readLink(pool, keys, "beach/airbnb")).toBe(LINK);
    expect(await getSource(pool, "beach/airbnb")).not.toHaveProperty("link");
    await expect(readLink(pool, keyring([1, randomBytes(32)]), "beach/airbnb")).rejects.toThrow(
      LinkUnreadable,
    );
    expect(await readLink(pool, keys, "unknown")).toBeNull();
  });

  it("stores webcal links as https, as the library reads them", async () => {
    const { pool } = await migrated();
    const keys = keyring([1, randomBytes(32)]);
    await addSource(pool, keys, { id: "s", timeZone: NY, link: "webcal://cal.example.com/a.ics" });
    expect(await readLink(pool, keys, "s")).toBe("https://cal.example.com/a.ics");
  });

  it.each([
    "http://cal.example.com/a.ics",
    "https://10.0.0.1/a.ics",
    "https://127.0.0.1/a.ics",
    "https://[::1]/a.ics",
    "https://169.254.169.254/latest/meta-data",
    "https://user:password@cal.example.com/a.ics",
    "https://cal.example.com:8443/a.ics",
    "https://localhost/a.ics",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/calendar",
    "https://intranet/a.ics",
    "https://localhost./a.ics",
    "https://intranet./calendar",
    "file:///etc/passwd",
    "not a link",
  ])("refuses %s before anything is stored (SSRF)", async (link) => {
    const { pool } = await migrated();
    await expect(
      addSource(pool, keyring([1, randomBytes(32)]), { id: "s", timeZone: NY, link }),
    ).rejects.toThrow(SourceRefused);
    expect((await pool.query("select count(*)::int as n from sources")).rows[0].n).toBe(0);
  });

  it("refuses an unknown time zone, a bad ID and a second source with the same ID", async () => {
    const { pool } = await migrated();
    const keys = keyring([1, randomBytes(32)]);
    await expect(
      addSource(pool, keys, { id: "s", timeZone: "Mars/Olympus", link: LINK }),
    ).rejects.toThrow("time zone");
    for (const id of ["Bad ID!", "", "a".repeat(129), "/starts-with-slash"]) {
      await expect(addSource(pool, keys, { id, timeZone: NY, link: LINK })).rejects.toThrow(
        SourceRefused,
      );
    }
    await addSource(pool, keys, { id: "s", timeZone: NY, link: LINK });
    await expect(addSource(pool, keys, { id: "s", timeZone: NY, link: LINK })).rejects.toThrow(
      "exists already",
    );
  });

  it("cannot be tricked into reading one source's link as another's", async () => {
    const { pool } = await migrated();
    const keys = keyring([1, randomBytes(32)]);
    await addSource(pool, keys, { id: "a", timeZone: NY, link: LINK });
    await addSource(pool, keys, { id: "b", timeZone: NY, link: "https://cal.example.com/b.ics" });
    await pool.query(
      "update sources set link_ciphertext = (select link_ciphertext from sources where id = 'a') where id = 'b'",
    );
    await expect(readLink(pool, keys, "b")).rejects.toThrow(LinkUnreadable);
  });

  it("leaves no trace of a link, a guest's event or a key anywhere in the database", async () => {
    const { pool } = await migrated();
    const key = randomBytes(32);
    const keys = keyring([1, key]);
    await addSource(pool, keys, { id: "beach/airbnb", timeZone: NY, link: LINK });
    // A synced feed and an attempt as well, so every table has rows.
    const store = await PostgresStore.open(pool);
    await store.commit(planFor([], calendar(A), "beach/airbnb"), "0");
    await store.record(attempt("2027-06-01T10:00:00.000Z", { sourceId: "beach/airbnb" }));

    const columns = await pool.query<{ table: string; column: string; type: string }>(
      `select table_name as table, column_name as column, data_type as type
       from information_schema.columns where table_schema = 'public'`,
    );
    let everything = "";
    for (const { table, column, type } of columns.rows) {
      // Bytes as they are, not as hex, so a link stored in clear would show.
      const name = escapeIdentifier(column);
      const value = type === "bytea" ? `encode(${name}, 'escape')` : `${name}::text`;
      const { rows } = await pool.query(`select ${value} as value from ${escapeIdentifier(table)}`);
      everything += `${rows.map((row) => row.value).join("\n")}\n`;
    }
    expect(everything).toContain("beach/airbnb");
    expectNothingSensitive(everything, [
      ...secretsOfLink(LINK),
      key.toString("base64"),
      key.toString("hex"),
    ]);
  });
});

describe("changing keys", () => {
  it("re-encrypts every link with the new key, after which the old key can go", async () => {
    const { pool } = await migrated();
    const [one, two] = [randomBytes(32), randomBytes(32)];
    const old = keyring([1, one]);
    for (let i = 0; i < 5; i++) {
      await addSource(pool, old, { id: `s${i}`, timeZone: NY, link: `${LINK}&n=${i}` });
    }
    const both = keyring([1, one], [2, two]);
    expect(await reencryptLinks(pool, both)).toBe(5);
    expect(await reencryptLinks(pool, both)).toBe(0);
    const onlyNew = keyring([2, two]);
    for (let i = 0; i < 5; i++)
      expect(await readLink(pool, onlyNew, `s${i}`)).toBe(`${LINK}&n=${i}`);
  });

  it("shares the work when two runs go at once, and does each link once", async () => {
    const { newPool } = await migrated();
    const [one, two] = [randomBytes(32), randomBytes(32)];
    const pool = newPool();
    for (let i = 0; i < 30; i++) {
      await addSource(pool, keyring([1, one]), { id: `s${i}`, timeZone: NY, link: LINK });
    }
    const both = keyring([1, one], [2, two]);
    const counts = await Promise.all([
      reencryptLinks(newPool(1), both),
      reencryptLinks(newPool(1), both),
    ]);
    expect(counts[0] + counts[1]).toBe(30);
    const { rows } = await pool.query("select distinct link_key_version as v from sources");
    expect(rows).toEqual([{ v: 2 }]);
  });

  it("stops, changing nothing more, at a link whose key is missing", async () => {
    const { pool } = await migrated();
    await addSource(pool, keyring([1, randomBytes(32)]), { id: "a", timeZone: NY, link: LINK });
    await expect(reencryptLinks(pool, keyring([2, randomBytes(32)]))).rejects.toThrow(
      LinkUnreadable,
    );
    const { rows } = await pool.query("select link_key_version as v from sources");
    expect(rows).toEqual([{ v: 1 }]);
  });
});
