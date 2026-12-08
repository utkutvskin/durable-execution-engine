import { systemTimers, type Timers } from "./timers.ts";

/**
 * Configuration of `startPeriodicLoop`. `pass` runs once per period and must
 * not reject: each loop reports its own errors. With `immediate`, the first
 * pass runs at once instead of after `intervalMs`.
 */
export interface PeriodicLoopOptions {
  readonly pass: () => Promise<void>;
  readonly intervalMs: number;
  readonly immediate: boolean;
  readonly timers?: Timers;
}

/**
 * A running periodic loop.
 */
export interface PeriodicLoop {
  /** Cancels the next pass and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Throws a `RangeError` unless `intervalMs` is a positive integer.
 */
export function requireLoopInterval(intervalMs: number): void {
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`intervalMs must be a positive integer, got ${String(intervalMs)}`);
  }
}

/**
 * Runs `pass` every `intervalMs`, one pass at a time: the next one is
 * scheduled only after the previous one finished.
 */
export function startPeriodicLoop(options: PeriodicLoopOptions): PeriodicLoop {
  requireLoopInterval(options.intervalMs);
  const timers = options.timers ?? systemTimers;
  let handle: unknown;
  let current: Promise<void> = Promise.resolve();
  let stopped = false;

  async function scheduledPass(): Promise<void> {
    handle = undefined;
    await options.pass();
    schedule();
  }

  function schedule(): void {
    if (stopped) {
      return;
    }
    handle = timers.setTimeout(() => {
      current = scheduledPass();
    }, options.intervalMs);
  }

  if (options.immediate) {
    current = scheduledPass();
  } else {
    schedule();
  }

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (handle !== undefined) {
        timers.clearTimeout(handle);
        handle = undefined;
      }
      await current;
    },
  };
}
