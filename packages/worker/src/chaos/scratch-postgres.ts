import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chown, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool } from "@dee/core";

/**
 * How a scratch server is stopped. `fast` is a fast shutdown (`SIGINT`):
 * open transactions are rolled back and the server checkpoints. `immediate`
 * is an immediate shutdown (`SIGQUIT`): the server exits at once and replays
 * its write-ahead log when it starts again, as after a crash.
 */
export type ShutdownMode = "fast" | "immediate";

/**
 * A Postgres server of its own that a test can stop and start while clients
 * are connected to it.
 */
export interface ScratchPostgres {
  /** The connection string of the server's `postgres` database. */
  readonly url: string;
  readonly running: boolean;
  stop(mode: ShutdownMode): Promise<void>;
  start(): Promise<void>;
  /** Stops the server and deletes its data directory. */
  close(): Promise<void>;
}

const START_DEADLINE_MS = 30_000;
const SIGNALS: Readonly<Record<ShutdownMode, NodeJS.Signals>> = {
  fast: "SIGINT",
  immediate: "SIGQUIT",
};

function hasInitdb(directory: string): boolean {
  return existsSync(join(directory, "initdb"));
}

function versionOf(directory: string): number {
  return Number(/postgresql\/(\d+)\//.exec(directory)?.[1] ?? 0);
}

function pgConfigBindir(): string | undefined {
  try {
    return execFileSync("pg_config", ["--bindir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Finds the directory that holds `initdb` and `postgres`: `DEE_PG_BINDIR` if
 * set, otherwise what `pg_config --bindir` names, otherwise the newest
 * `/usr/lib/postgresql/<version>/bin`. Throws when none holds `initdb`.
 */
export function findPostgresBinaries(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["DEE_PG_BINDIR"];
  if (configured !== undefined && configured !== "") {
    if (!hasInitdb(configured)) {
      throw new Error(`DEE_PG_BINDIR ${configured} holds no initdb`);
    }
    return configured;
  }
  const candidates = [pgConfigBindir()].filter(
    (candidate): candidate is string => candidate !== undefined,
  );
  const root = "/usr/lib/postgresql";
  if (existsSync(root)) {
    candidates.push(
      ...readdirSync(root)
        .map((version) => join(root, version, "bin"))
        .sort((left, right) => versionOf(right) - versionOf(left)),
    );
  }
  const found = candidates.find(hasInitdb);
  if (found === undefined) {
    throw new Error(
      "no Postgres server binaries found: install PostgreSQL 16 or set DEE_PG_BINDIR to the directory that holds initdb and postgres",
    );
  }
  return found;
}

function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

function postgresUser(): { readonly uid: number; readonly gid: number } | undefined {
  if (process.getuid?.() !== 0) {
    return undefined;
  }
  const read = (flag: string): number =>
    Number(execFileSync("id", [flag, "postgres"], { encoding: "utf8" }).trim());
  return { uid: read("-u"), gid: read("-g") };
}

async function acceptsConnections(url: string): Promise<boolean> {
  const probe = createPool({ DATABASE_URL: url }, { max: 1, acquireTimeoutMillis: 1_000 });
  try {
    await probe.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

/**
 * Creates a Postgres cluster in a temporary directory and starts it on a
 * free port of `127.0.0.1`, with `fsync` off and trust authentication for the
 * user `dee`. When the caller runs as root, the server runs as the
 * `postgres` user, because Postgres refuses to run as root.
 */
export async function startScratchPostgres(): Promise<ScratchPostgres> {
  const binaries = findPostgresBinaries();
  const owner = postgresUser();
  const dataDirectory = await mkdtemp(join(tmpdir(), "dee-chaos-pg-"));
  if (owner !== undefined) {
    await chown(dataDirectory, owner.uid, owner.gid);
  }
  execFileSync(
    join(binaries, "initdb"),
    ["-D", dataDirectory, "-U", "dee", "--auth=trust", "-E", "UTF8", "--no-sync"],
    { stdio: "ignore", ...(owner ?? {}) },
  );
  const port = await freePort();
  const url = `postgres://dee@127.0.0.1:${String(port)}/postgres`;
  let server: ChildProcess | undefined;
  let exited: Promise<void> = Promise.resolve();

  async function start(): Promise<void> {
    if (server !== undefined) {
      return;
    }
    const child = spawn(
      join(binaries, "postgres"),
      [
        "-D",
        dataDirectory,
        "-p",
        String(port),
        "-c",
        "listen_addresses=127.0.0.1",
        "-c",
        `unix_socket_directories=${dataDirectory}`,
        "-c",
        "fsync=off",
        "-c",
        "max_connections=200",
      ],
      { stdio: "ignore", ...(owner ?? {}) },
    );
    server = child;
    exited = new Promise<void>((resolve) => {
      child.once("exit", () => {
        if (server === child) {
          server = undefined;
        }
        resolve();
      });
    });
    const deadline = Date.now() + START_DEADLINE_MS;
    while (!(await acceptsConnections(url))) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
        throw new Error(`the scratch Postgres server on port ${String(port)} did not start`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  async function stop(mode: ShutdownMode): Promise<void> {
    if (server === undefined) {
      return;
    }
    server.kill(SIGNALS[mode]);
    await exited;
  }

  await start();
  return {
    url,
    get running(): boolean {
      return server !== undefined;
    },
    stop,
    start,
    async close(): Promise<void> {
      await stop("fast");
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
}
