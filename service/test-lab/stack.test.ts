/**
 * The Docker Compose lab, end to end: `npm run lab:test`, with the lab already
 * up (`docker compose --profile grafana up --wait`). CI runs it on every
 * change to the service.
 *
 * It checks what a person would: that everything is healthy and locked down,
 * that each demonstration scenario does what it says through the public API,
 * that Prometheus sees every process, that nothing secret reaches a log, and
 * that the lab survives a database restart, a killed worker and a second `up`.
 * The tests run in order and share the lab.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVICE = fileURLToPath(new URL("..", import.meta.url));
const API = "http://127.0.0.1:3000";
const PROMETHEUS = "http://127.0.0.1:9090";
const GRAFANA = "http://127.0.0.1:3001";

const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", ...args], {
    cwd: SERVICE,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 240_000,
    // `logs` after a load run (npm run lab:bench) is tens of megabytes.
    maxBuffer: 512 * 1024 * 1024,
  });
const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
/** A secret, read inside the container that holds it. Kept in memory only. */
const secret = (service: string, path: string) =>
  compose("exec", "-T", service, "cat", path).trim();
const demo = (command: string) => compose("run", "--rm", "-q", "demo", command);

const token = secret("seed", "/lab-client/api-token");
async function api(path: string, init: RequestInit = {}, tries = 2) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => {
    // Docker Desktop's port forwarding sometimes resets a kept-alive
    // connection. Every call here is safe to send twice.
    if (tries > 1) return null;
    throw error;
  });
  if (!response) return api(path, init, tries - 1);
  return { status: response.status, body: (await response.json().catch(() => null)) as never };
}

interface Range {
  start: string;
  end: string;
}
/** The day the made-up bookings count from, which setup saved. */
const anchor = Date.parse(`${secret("bookings", "/run/secrets/site/anchor")}T00:00:00Z`);
const day = (offset: number) => new Date(anchor + offset * 86_400_000).toISOString().slice(0, 10);
const closed = async (property: string) =>
  (
    (await api(`/v1/properties/${property}/availability?from=${day(0)}&to=${day(90)}`)).body as {
      unavailable: Range[];
    }
  ).unavailable;
/** Whether every night from `from` to `to` days ahead is closed. */
const holds = (ranges: Range[], from: number, to: number) =>
  ranges.some((range) => range.start <= day(from) && range.end >= day(to));
const lastAttempt = async (property: string, name: string) =>
  (
    (await api(`/v1/properties/${property}/sources/${name}/attempts?limit=1`)).body as {
      items: {
        result: string;
        failure: { code: string; httpStatus?: number } | null;
        issues: string[];
      }[];
    }
  ).items[0];
const releases = async (property: string, name: string) =>
  (
    (await api(`/v1/properties/${property}/sources/${name}/releases`)).body as {
      items: { nights: Range[] }[];
    }
  ).items;

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > end) return value;
    await new Promise((wait) => setTimeout(wait, 1_000));
  }
}

interface Container {
  Service: string;
  State: string;
  Health: string;
  ExitCode: number;
  Name: string;
}
const containers = (): Container[] =>
  compose("ps", "-a", "--format", "json")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Container);

describe("the lab starts", () => {
  it("with every service healthy and the one-shot steps finished cleanly", () => {
    const all = containers();
    const of = (service: string) => all.filter((c) => c.Service === service);
    for (const service of ["postgres", "api", "worker", "bookings", "prometheus", "seed"]) {
      expect(of(service).length, service).toBeGreaterThan(0);
      for (const c of of(service))
        expect([service, c.State, c.Health]).toEqual([service, "running", "healthy"]);
    }
    expect(of("worker")).toHaveLength(2);
    for (const service of ["setup", "migrate"]) {
      expect(of(service).map((c) => [c.State, c.ExitCode])).toEqual([["exited", 0]]);
    }
  });

  it("with the documentation open and every route behind the token", async () => {
    expect((await fetch(`${API}/docs`)).status).toBe(200);
    expect((await fetch(`${API}/v1/status`)).status).toBe(401);
    expect((await api("/v1/status")).status).toBe(200);
  });
});

describe("the lab is locked down", () => {
  const inspect = (name: string) => JSON.parse(docker("inspect", name))[0];

  it("runs our containers as non-root, read-only, with no capabilities", () => {
    for (const c of containers().filter((c) =>
      ["api", "worker", "bookings", "seed"].includes(c.Service),
    )) {
      const { Config, HostConfig } = inspect(c.Name);
      expect([c.Service, Config.User]).toEqual([c.Service, "node"]);
      expect(HostConfig.ReadonlyRootfs).toBe(true);
      expect(HostConfig.CapDrop).toEqual(["ALL"]);
      expect(HostConfig.CapAdd ?? []).toEqual([]);
      expect(HostConfig.SecurityOpt).toContain("no-new-privileges:true");
    }
  });

  it("publishes ports on 127.0.0.1 only, and keeps Postgres off every network but its own", () => {
    for (const c of containers().filter((c) => c.State === "running")) {
      const { HostConfig, NetworkSettings } = inspect(c.Name);
      for (const bindings of Object.values(HostConfig.PortBindings ?? {}) as {
        HostIp: string;
      }[][]) {
        for (const binding of bindings)
          expect([c.Service, binding.HostIp]).toEqual([c.Service, "127.0.0.1"]);
      }
      if (c.Service === "postgres") {
        expect(Object.keys(NetworkSettings.Networks)).toEqual(["rental-sync-lab_data"]);
        expect(HostConfig.PortBindings ?? {}).toEqual({});
      }
    }
    const data = JSON.parse(docker("network", "inspect", "rental-sync-lab_data"))[0];
    expect(data.Internal).toBe(true);
  });

  it("ships an image with no tests, sources, secrets, package manager or lab tools", () => {
    const listing = docker(
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      "rental-sync-service:local",
      "-c",
      "find / -xdev \\( -path /proc -o -path /sys \\) -prune -o -print | grep -v '^/proc\\|^/sys'; echo USER=$(id -un)",
    );
    const files = listing.split("\n");
    expect(listing).toContain("USER=node");
    expect(files).toContain("/app/service/dist/main.js");
    expect(files).toContain("/app/service/migrations/migrations.lock");
    const unwanted = files.filter((path) =>
      /^\/app\/(service\/)?(src|test|test-lab|private)(\/|$)|\/\.env|\/\.git(\/|$)|\.ics$|\/app\/service\/dist\/lab(\/|$)|\/usr\/local\/bin\/(npm|npx|corepack)$/.test(
        path,
      ),
    );
    expect(unwanted).toEqual([]);
  });
});

describe("the demonstration scenarios", () => {
  it("start from the made-up site as seeded", async () => {
    // Bookings an earlier run added are missing after a reset, so they wait
    // as releases, as they should. Approving them gives a clean start.
    demo("reset");
    demo("approve");
    for (const source of ["airbnb", "vrbo"])
      expect(await releases("beach-house", source)).toEqual([]);
    expect(holds(await closed("beach-house"), 3, 7)).toBe(true);
    expect(holds(await closed("city-loft"), 10, 13)).toBe(true);
  });

  it("new-booking: the new nights close after one read", async () => {
    expect(holds(await closed("beach-house"), 40, 44)).toBe(false);
    expect(demo("new-booking")).toContain("blocked after the next read");
    expect(holds(await closed("beach-house"), 40, 44)).toBe(true);
  });

  it("cancellation: the nights stay closed and a release waits; approval opens them", async () => {
    demo("cancellation");
    expect(holds(await closed("beach-house"), 25, 30)).toBe(true);
    expect((await releases("beach-house", "vrbo")).map((r) => r.nights)).toEqual([
      [{ start: day(25), end: day(30) }],
    ]);
    expect(demo("approve")).not.toContain("Waiting for approval");
    expect(holds(await closed("beach-house"), 25, 30)).toBe(false);
    expect(await releases("beach-house", "vrbo")).toEqual([]);
  });

  it("double-booking: both calendars keep the nights, and a conflict shows", async () => {
    expect(demo("double-booking")).toContain("Conflict: beach-house/airbnb and beach-house/vrbo");
    const conflicts = (await api("/v1/properties/beach-house/conflicts")).body as {
      items: { nights: Range[] }[];
    };
    expect(conflicts.items.map((c) => c.nights)).toEqual([[{ start: day(15), end: day(17) }]]);
  });

  it("outage: the read fails, and every night stays held", async () => {
    const before = await closed("city-loft");
    expect(demo("outage")).toContain("Last read of booking: unavailable (http-status 503)");
    expect(await lastAttempt("city-loft", "booking")).toMatchObject({
      result: "unavailable",
      failure: { code: "http-status", httpStatus: 503 },
    });
    expect(await closed("city-loft")).toEqual(before);
    const availability = (
      await api(`/v1/properties/city-loft/availability?from=${day(0)}&to=${day(30)}`)
    ).body as { allCurrent: boolean };
    expect(availability.allCurrent).toBe(false);
  });

  it("cut-short: the half calendar is not trusted, and nothing is released", async () => {
    const before = await closed("city-loft");
    demo("cut-short");
    const attempt = await lastAttempt("city-loft", "airbnb");
    expect(attempt).toBeDefined();
    expect(["rejected", "incomplete"]).toContain(attempt?.result);
    expect(await closed("city-loft")).toEqual(before);
    expect(await releases("city-loft", "airbnb")).toEqual([]);
  });

  it("recover: every calendar is current again", async () => {
    demo("recover");
    const availability = (
      await api(`/v1/properties/city-loft/availability?from=${day(0)}&to=${day(30)}`)
    ).body as { allCurrent: boolean };
    expect(availability.allCurrent).toBe(true);
    demo("reset");
  });
});

describe("observability", () => {
  it("Prometheus scrapes the API and both workers, and has the alert rules", async () => {
    type Targets = { data: { activeTargets: { labels: { job: string }; health: string }[] } };
    const targets = await until(
      async () =>
        ((await (await fetch(`${PROMETHEUS}/api/v1/targets`)).json()) as Targets).data
          .activeTargets,
      (list) => list.length === 3 && list.every((t) => t.health === "up"),
    );
    expect(targets.map((t) => [t.labels.job, t.health]).sort()).toEqual([
      ["api", "up"],
      ["worker", "up"],
      ["worker", "up"],
    ]);
    const query = async (q: string) =>
      (
        (await (
          await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(q)}`)
        ).json()) as {
          data: { result: { value: [number, string] }[] };
        }
      ).data.result.map((r) => Number(r.value[1]));
    expect(
      await until(
        () => query("max(rental_sync_workers_alive)"),
        (v) => v[0] === 2,
      ),
    ).toEqual([2]);
    expect(
      await until(
        () => query("sum(max by (freshness) (rental_sync_sources))"),
        (v) => v[0] === 4,
      ),
    ).toEqual([4]);
    expect((await query("sum(rental_sync_sync_attempts_total)"))[0]).toBeGreaterThan(0);
    const rules = (await (await fetch(`${PROMETHEUS}/api/v1/rules`)).json()) as {
      data: { groups: { rules: { name: string; health: string }[] }[] };
    };
    const all = rules.data.groups.flatMap((g) => g.rules);
    expect(all).toHaveLength(8);
    expect(all.every((rule) => rule.health === "ok")).toBe(true);
    expect(
      compose(
        "exec",
        "-T",
        "prometheus",
        "promtool",
        "check",
        "rules",
        "/etc/prometheus/alerts.yml",
      ),
    ).toContain("SUCCESS: 8 rules found");
  });

  it("Grafana, when started, shows the dashboard to anyone who can reach it, read-only", async () => {
    if (!containers().some((c) => c.Service === "grafana")) return;
    const health = await until(
      async () => (await fetch(`${GRAFANA}/api/health`).catch(() => null))?.status,
      (status) => status === 200,
    );
    expect(health).toBe(200);
    const dashboard = await fetch(`${GRAFANA}/api/dashboards/uid/rental-sync`);
    expect(dashboard.status).toBe(200);
    expect(((await dashboard.json()) as { dashboard: { title: string } }).dashboard.title).toBe(
      "Rental Sync",
    );
    const save = await fetch(`${GRAFANA}/api/dashboards/db`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dashboard: { title: "Changed" }, overwrite: true }),
    });
    expect([401, 403]).toContain(save.status);
  });

  it("two-way: each listing imports the calendar published for it, and a sold night cannot be sold again", async () => {
    const out = demo("two-way");
    expect(out).toContain("refused");
    // The secret links went from the API to the site, and were never printed.
    expect(out).not.toContain("rsc_");
    const { imports } = JSON.parse(
      compose("exec", "-T", "bookings", "wget", "-q", "-O", "-", "http://127.0.0.1:8080/imports"),
    ) as { imports: Record<string, { nights: Range[]; imported: number }> };
    const vrbo = imports["beach-house-vrbo"];
    // Airbnb's nights, never Vrbo's own.
    expect(vrbo && holds(vrbo.nights, 3, 7)).toBe(true);
    expect(vrbo && holds(vrbo.nights, 9, 12)).toBe(false);
    expect(JSON.stringify(imports)).not.toContain("rsc_");
    const calendars = (await api("/v1/properties/beach-house/calendars")).body as {
      items: { lastServedAt: string | null; revokedAt: string | null }[];
    };
    const working = calendars.items.filter((c) => c.revokedAt === null);
    expect(working).toHaveLength(2);
    expect(working.every((c) => c.lastServedAt !== null)).toBe(true);
    // A made-up link gets nothing, without a token or with one.
    const guessed = await fetch(`${API}/calendars/rsc_${"A".repeat(43)}.ics`);
    expect(guessed.status).toBe(404);
  });

  it("no log line of any container holds a secret, a feed link or a guest's name", () => {
    const logs = compose("logs", "--no-color", "--no-log-prefix");
    const secrets = [
      token,
      secret("postgres", "/run/secrets/db/password"),
      ...secret("api", "/run/secrets/keys/link-keys")
        .split(",")
        .map((pair) => pair.split(":")[1] ?? ""),
    ];
    for (const value of secrets) {
      expect(value.length).toBeGreaterThan(20);
      expect(logs.includes(value)).toBe(false);
    }
    for (const value of [
      "/feeds/",
      "rsc_",
      "Avery Example",
      "Jordan Sample",
      "Riley Placeholder",
    ]) {
      expect(logs, value).not.toContain(value);
    }
    // The logs are there to be searched, though.
    expect(logs).toContain('"event":"sync-attempt"');
  });
});

describe("the lab recovers", () => {
  const syncNow = async () => {
    const { status, body } = await api("/v1/properties/beach-house/sources/airbnb/sync-requests", {
      method: "POST",
    });
    expect(status).toBe(202);
    const id = (body as { id: string }).id;
    return until(
      async () => ((await api(`/v1/sync-requests/${id}`)).body as { status: string }).status,
      (state) => state === "done" || state === "failed",
    );
  };

  it("from a database restart, without restarting the API or the workers", async () => {
    const started = (service: string) =>
      containers()
        .filter((c) => c.Service === service)
        .map((c) => JSON.parse(docker("inspect", c.Name))[0].State.StartedAt as string);
    const before = [...started("api"), ...started("worker")];
    compose("restart", "postgres");
    const ready = await until(
      async () => (await fetch(`${API}/readyz`).catch(() => null))?.status,
      (status) => status === 200,
    );
    expect(ready).toBe(200);
    expect(await syncNow()).toBe("done");
    expect([...started("api"), ...started("worker")]).toEqual(before);
  });

  it("from a killed worker: the other carries on, and `up` brings it back", async () => {
    const victim = containers().find((c) => c.Service === "worker")?.Name ?? "";
    docker("kill", victim);
    expect(await syncNow()).toBe("done");
    compose("up", "--wait", "--wait-timeout", "120");
    expect(
      containers().filter((c) => c.Service === "worker" && c.Health === "healthy"),
    ).toHaveLength(2);
  });

  it("from a second `up`: secrets and data kept, migrations already applied", async () => {
    const password = secret("postgres", "/run/secrets/db/password");
    compose("up", "--wait", "--wait-timeout", "120");
    expect(compose("logs", "--no-log-prefix", "migrate")).toContain("Already up to date.");
    expect(compose("logs", "--no-log-prefix", "setup")).toContain("Lab secrets: all kept.");
    expect(secret("postgres", "/run/secrets/db/password")).toBe(password);
    const sources = (await api("/v1/sources")).body as { items: unknown[] };
    expect(sources.items).toHaveLength(4);
  });
});
