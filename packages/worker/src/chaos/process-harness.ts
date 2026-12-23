import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CrashPoint } from "./flow.ts";
import type { PlantedBug } from "./planted-bugs.ts";

/**
 * How to start a chaos child: the schema and queue it works on, the
 * checkpoint at which it parks itself (none runs to completion), the
 * version it stamps on its leases and, for the engine runtime, how long it
 * claims a run it decided (500 ms unless given). An engine child also takes
 * its visibility timeout (30 s unless given), how many tasks of each kind it
 * runs at once (1 unless given), the longest random pause its `double` step
 * takes (none unless given) and a bug to plant in its pool.
 */
export interface ChaosChildOptions {
  readonly schema: string;
  readonly queueName: string;
  readonly crashPoint?: CrashPoint;
  readonly version?: string;
  readonly runtime?: "recorder" | "engine";
  readonly stickyTimeoutMs?: number;
  readonly visibilityTimeoutMs?: number;
  readonly concurrency?: number;
  readonly maxStepDelayMs?: number;
  readonly plantedBug?: PlantedBug;
}

/**
 * A worker running in its own operating system process.
 */
export interface ChaosChild {
  readonly pid: number;
  /**
   * Resolves with the first output line that starts with `prefix`. With `timeoutMs` it rejects when no such line
   * appeared in time, which is how a caller tells a child that never got work from one that is slow.
   */
  waitForLine(prefix: string, timeoutMs?: number): Promise<string>;
  /** Sends `signal` and resolves with the exit code and signal once the process is gone. */
  kill(signal: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Sends `signal` without waiting for anything, which is how a caller stops a process with `SIGSTOP` and resumes it. */
  send(signal: NodeJS.Signals): void;
  /** Whether the process has exited. */
  readonly exited: boolean;
  /** The exit code, the signal and the last of what the process wrote to stderr, for a process that should not have exited. */
  describeExit(): string;
}

const STDERR_TAIL_LENGTH = 2_000;

const childPath = fileURLToPath(new URL("./child-worker.ts", import.meta.url));

/**
 * Starts the worker of the sample flow, or the engine runtime running it, as a separate Node process running the
 * workspace's TypeScript sources. The process inherits `DATABASE_URL` and the
 * `POSTGRES_*` variables of the caller.
 */
export function spawnChaosChild(options: ChaosChildOptions): ChaosChild {
  const child: ChildProcess = spawn(process.execPath, ["--conditions=development", childPath], {
    env: {
      ...process.env,
      DEE_CHAOS_SCHEMA: options.schema,
      DEE_CHAOS_QUEUE: options.queueName,
      DEE_CHAOS_VERSION: options.version ?? "0.0.0",
      DEE_CHAOS_RUNTIME: options.runtime ?? "recorder",
      ...(options.crashPoint === undefined ? {} : { DEE_CHAOS_CRASH_POINT: options.crashPoint }),
      ...(options.stickyTimeoutMs === undefined
        ? {}
        : { DEE_CHAOS_STICKY_TIMEOUT_MS: String(options.stickyTimeoutMs) }),
      ...(options.visibilityTimeoutMs === undefined
        ? {}
        : { DEE_CHAOS_VISIBILITY_TIMEOUT_MS: String(options.visibilityTimeoutMs) }),
      ...(options.concurrency === undefined
        ? {}
        : { DEE_CHAOS_CONCURRENCY: String(options.concurrency) }),
      ...(options.maxStepDelayMs === undefined
        ? {}
        : { DEE_CHAOS_MAX_STEP_DELAY_MS: String(options.maxStepDelayMs) }),
      ...(options.plantedBug === undefined ? {} : { DEE_CHAOS_PLANTED_BUG: options.plantedBug }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const listeners = new Set<() => void>();
  let buffered = "";
  let stderr = "";

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    const parts = buffered.split("\n");
    buffered = parts.pop() ?? "";
    lines.push(...parts);
    listeners.forEach((listener) => {
      listener();
    });
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
      listeners.forEach((listener) => {
        listener();
      });
    });
  });

  return {
    pid: child.pid ?? -1,
    get exited(): boolean {
      return child.exitCode !== null || child.signalCode !== null;
    },
    describeExit(): string {
      return `code ${String(child.exitCode)}, signal ${String(child.signalCode)}, stderr: ${stderr.trim().slice(-STDERR_TAIL_LENGTH) || "empty"}`;
    },
    waitForLine(prefix: string, timeoutMs?: number): Promise<string> {
      return new Promise<string>((resolve, reject) => {
        const timer =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                listeners.delete(check);
                reject(new Error(`child did not print "${prefix}" within ${String(timeoutMs)} ms`));
              }, timeoutMs);
        const check = (): void => {
          const found = lines.find((line) => line.startsWith(prefix));
          if (found !== undefined) {
            listeners.delete(check);
            clearTimeout(timer);
            resolve(found);
            return;
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            listeners.delete(check);
            clearTimeout(timer);
            reject(new Error(`child exited before printing "${prefix}": ${stderr}`));
          }
        };
        listeners.add(check);
        check();
      });
    },
    kill(signal: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
      child.kill(signal);
      return exited;
    },
    send(signal: NodeJS.Signals): void {
      child.kill(signal);
    },
  };
}
