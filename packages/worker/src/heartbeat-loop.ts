import type { WorkerHeartbeats } from "@dee/core";
import { systemTimers, type Timers } from "./timers.ts";

/**
 * How often a worker beats when nothing else is configured.
 */
export const DEFAULT_WORKER_HEARTBEAT_MS = 1000;

/**
 * How many beat intervals a beat stays valid for. A worker that misses two
 * beats in a row and half of the third is taken for dead and loses its
 * sticky claims.
 */
export const WORKER_HEARTBEAT_TTL_FACTOR = 2.5;

/**
 * Configuration for `startWorkerHeartbeatLoop`. Each beat is valid for
 * `intervalMs` times `WORKER_HEARTBEAT_TTL_FACTOR`, rounded up. `onError`
 * receives the errors of failed beats; the loop goes on.
 */
export interface WorkerHeartbeatLoopOptions {
  readonly heartbeats: WorkerHeartbeats;
  readonly workerId: string;
  readonly intervalMs: number;
  readonly timers?: Timers;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running heartbeat of one worker.
 */
export interface WorkerHeartbeatLoop {
  /**
   * Cancels the next beat, waits for one in flight, and removes the
   * worker's heartbeat so it is not later taken for a crashed one.
   */
  stop(): Promise<void>;
}

/**
 * Beats for `workerId` at once and then every `intervalMs`, one beat at a
 * time: the next one is scheduled only after the previous one settled.
 */
export function startWorkerHeartbeatLoop(options: WorkerHeartbeatLoopOptions): WorkerHeartbeatLoop {
  if (!Number.isInteger(options.intervalMs) || options.intervalMs <= 0) {
    throw new RangeError(
      `intervalMs must be a positive integer, got ${String(options.intervalMs)}`,
    );
  }
  const timers = options.timers ?? systemTimers;
  const ttlMs = Math.ceil(options.intervalMs * WORKER_HEARTBEAT_TTL_FACTOR);
  let handle: unknown;
  let current: Promise<void> = Promise.resolve();
  let stopped = false;

  async function beat(): Promise<void> {
    handle = undefined;
    try {
      await options.heartbeats.beat(options.workerId, ttlMs);
    } catch (error) {
      options.onError?.(error);
    }
    schedule();
  }

  function schedule(): void {
    if (stopped) {
      return;
    }
    handle = timers.setTimeout(() => {
      current = beat();
    }, options.intervalMs);
  }

  current = beat();

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (handle !== undefined) {
        timers.clearTimeout(handle);
        handle = undefined;
      }
      await current;
      await options.heartbeats.forget(options.workerId).catch((error: unknown) => {
        options.onError?.(error);
      });
    },
  };
}
