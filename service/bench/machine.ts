/** What a benchmark ran on, recorded with its results so the numbers can be compared fairly. */

import { execFileSync } from "node:child_process";
import os from "node:os";

export interface Machine {
  readonly at: string;
  readonly os: string;
  readonly cpu: string;
  readonly cores: number;
  readonly memoryGb: number;
  readonly node: string;
  /** Docker's own view: the CPUs and memory its VM is given, where that applies. */
  readonly docker?: {
    readonly version: string;
    readonly cpus: number;
    readonly memoryGb: number;
    readonly os: string;
  };
  readonly commit?: string;
  /** True if the working tree had changes not in that commit when this ran. */
  readonly uncommittedChanges?: boolean;
}

const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

export function machine(): Machine {
  const run = (command: string, args: string[]) => {
    try {
      return execFileSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  };
  const docker = run("docker", [
    "info",
    "--format",
    "{{.ServerVersion}}|{{.NCPU}}|{{.MemTotal}}|{{.OperatingSystem}}",
  ]);
  const [version = "", cpus = "0", memory = "0", dockerOs = ""] = docker?.split("|") ?? [];
  const commit = run("git", ["rev-parse", "--short", "HEAD"]);
  // The service's files, except the results this run is about to write.
  const status = run("git", ["status", "--porcelain", "--", ".", ":(exclude)bench/results"]);
  return {
    at: new Date().toISOString(),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    memoryGb: gb(os.totalmem()),
    node: process.version,
    ...(docker
      ? { docker: { version, cpus: Number(cpus), memoryGb: gb(Number(memory)), os: dockerOs } }
      : {}),
    ...(commit ? { commit, uncommittedChanges: status !== null && status !== "" } : {}),
  };
}
