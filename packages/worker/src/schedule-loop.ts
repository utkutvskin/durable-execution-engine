import type { ScheduleManager, ScheduleTickReport } from "@dee/core";
import type { PendingStartFirer } from "@dee/core/internal";
import { startPeriodicLoop } from "./periodic-loop.ts";
import type { Timers } from "./timers.ts";

/**
 * Configuration for `startScheduleLoop`. `onTick` receives each report and
 * `onError` the errors a tick survives. With `pendingStarts`, every pass also
 * fires due debounced starts and queued singleton starts.
 */
export interface ScheduleLoopOptions {
  readonly manager: ScheduleManager;
  readonly pendingStarts?: PendingStartFirer;
  readonly intervalMs: number;
  readonly timers?: Timers;
  readonly onTick?: (report: ScheduleTickReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running schedule loop.
 */
export interface ScheduleLoop {
  /** Starts the runs of due schedules and pending starts now, after the pass in progress; `false` once the loop stopped. */
  runOnce(): Promise<boolean>;

  /** Cancels the next tick and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Starts the runs of due cron schedules: once immediately, which is the
 * catch-up for every trigger that came due while the engine was down, and then every `intervalMs`,
 * one pass at a time. A failing pass is reported to `onError` and does not
 * end the loop.
 */
export function startScheduleLoop(options: ScheduleLoopOptions): ScheduleLoop {
  return startPeriodicLoop({
    intervalMs: options.intervalMs,
    immediate: true,
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    pass: async () => {
      try {
        const report = await options.manager.catchUp();
        options.onTick?.(report);
      } catch (error) {
        options.onError?.(error);
      }
      try {
        await options.pendingStarts?.fireDue();
      } catch (error) {
        options.onError?.(error);
      }
    },
  });
}
