/**
 * `node dist/lab/setup.js`: the lab's first step, run by Docker Compose
 * before anything else. It makes every secret the lab needs, so a clean
 * checkout starts with no `.env` file and no secret in git.
 *
 * Each secret is written once to the `lab-state` volume and kept on later
 * runs, so `docker compose up` is repeatable: the database password still
 * matches the database. Each service mounts only its own folder of the
 * volume. Nothing secret is printed.
 *
 *   db/password             Postgres, as POSTGRES_PASSWORD_FILE
 *   database/url            API, workers, migrations, as DATABASE_URL_FILE
 *   keys/link-keys          API and workers, as LINK_KEYS_FILE
 *   api/token-hashes        API, as API_TOKEN_HASHES_FILE
 *   client/api-token        The seed and demo commands only: the token itself
 *   grafana/admin-password  Grafana, as GF_SECURITY_ADMIN_PASSWORD__FILE
 *   ca/ca.pem               The workers, to trust the made-up booking site
 *   site/key.pem, cert.pem  The made-up booking site
 *   site/anchor             The day its made-up bookings count from (not secret)
 *
 * Each file is written to a temporary name and renamed, so a setup that is
 * stopped halfway never leaves a cut-off secret to be kept for ever.
 *
 * The CA's private key is never written: once the site's certificate is
 * signed, nothing can sign another. So the certificates are made to last ten
 * years, and made again only if they cannot be read or name another host.
 * Containers read them at start: after new ones are made, restart `bookings`
 * and `worker`.
 */

import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashToken, newToken } from "../api/tokens.js";
import { labCertificates } from "./certificates.js";

const RENEW_BEFORE_MS = 30 * 86_400_000;
const CERTIFICATE_DAYS = 3650;

export function setup(root: string, host: string, now = new Date()): string[] {
  const made: string[] = [];
  const write = (path: string, text: string, mode: number) => {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true, mode: 0o755 });
    writeFileSync(`${full}.new`, text, { mode });
    renameSync(`${full}.new`, full);
    made.push(path);
  };
  const keep = (path: string, make: () => string, mode = 0o600) => {
    if (!existsSync(join(root, path))) write(path, make(), mode);
    return readFileSync(join(root, path), "utf8");
  };

  // Postgres reads its file as its own user, so it is readable; only the
  // Postgres container mounts the db folder.
  const password = keep("db/password", () => randomBytes(24).toString("base64url"), 0o644);
  keep("database/url", () => `postgres://rental_sync:${password}@postgres:5432/rental_sync`);
  keep("keys/link-keys", () => `1:${randomBytes(32).toString("base64")}`);
  const token = keep("client/api-token", newToken);
  keep("api/token-hashes", () => hashToken(token));
  // Grafana runs as its own user too.
  keep("grafana/admin-password", () => randomBytes(18).toString("base64url"), 0o644);
  // Not a secret: the day the made-up bookings count from, kept so they do
  // not move at midnight.
  keep("site/anchor", () => now.toISOString().slice(0, 10), 0o644);

  const fresh = ["ca/ca.pem", "site/cert.pem"].every((path) => {
    try {
      const cert = new X509Certificate(readFileSync(join(root, path)));
      return (
        (path === "ca/ca.pem" || cert.checkHost(host) !== undefined) &&
        new Date(cert.validTo).getTime() - now.getTime() > RENEW_BEFORE_MS
      );
    } catch {
      // Missing, cut off or unreadable: made again.
      return false;
    }
  });
  if (!fresh || !existsSync(join(root, "site/key.pem"))) {
    const { authority, site } = labCertificates(host, CERTIFICATE_DAYS, now);
    write("ca/ca.pem", authority.cert, 0o644);
    write("site/key.pem", site.key, 0o600);
    write("site/cert.pem", site.cert, 0o644);
  }
  return made;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const made = setup(
    process.env.LAB_STATE_DIR ?? "/lab-state",
    process.env.LAB_CALENDAR_HOST ?? "bookings.example",
  );
  console.log(
    made.length === 0 ? "Lab secrets: all kept." : `Lab secrets made: ${made.join(", ")}.`,
  );
}
