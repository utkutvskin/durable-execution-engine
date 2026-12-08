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
  /**
   * Runs one pass now, after the pass in progress if there is one, and
   * resolves once it finished: `true` when it ran, `false` once the loop
   * stopped. It does not move the next scheduled pass.
   */
  runOnce(): Promise<boolean>;
  /** Cancels the next pass and waits for the one in progress and every `runOnce` before it. */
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
 * scheduled only after the previous one finished. Passes asked for with
 * `runOnce` queue behind the one in progress, so two passes never overlap.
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
      void enqueue(scheduledPass);
    }, options.intervalMs);
  }

  function enqueue(pass: () => Promise<void>): Promise<void> {
    current = current.then(pass);
    return current;
  }

  if (options.immediate) {
    void enqueue(scheduledPass);
  } else {
    schedule();
  }

  return {
    async runOnce(): Promise<boolean> {
      if (stopped) {
        return false;
      }
      await enqueue(options.pass);
      return true;
    },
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
