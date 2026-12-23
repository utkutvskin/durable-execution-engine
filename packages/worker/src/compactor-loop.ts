import type { CompactionReport, HistoryCompactor } from "@dee/core/internal";
import { startPeriodicLoop } from "./periodic-loop.ts";
import type { Timers } from "./timers.ts";

/**
 * Configuration for `startCompactorLoop`. `batchSize` bounds the runs one
 * sweep compacts. `onSweep` receives each report and `onError` the errors a
 * sweep survives.
 */
export interface CompactorLoopOptions {
  readonly compactor: HistoryCompactor;
  readonly intervalMs: number;
  readonly batchSize?: number;
  readonly timers?: Timers;
  readonly onSweep?: (report: CompactionReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running compactor schedule.
 */
export interface CompactorLoop {
  /** Compacts one batch now, after the sweep in progress; `false` once the loop stopped. */
  runOnce(): Promise<boolean>;

  /** Cancels the next sweep and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Runs `compactor.sweep` every `intervalMs`, one sweep at a time. A failing
 * sweep is reported to `onError` and does not end the loop.
 */
export function startCompactorLoop(options: CompactorLoopOptions): CompactorLoop {
  return startPeriodicLoop({
    intervalMs: options.intervalMs,
    immediate: false,
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    pass: async () => {
      try {
        const report = await options.compactor.sweep(options.batchSize);
        options.onSweep?.(report);
      } catch (error) {
        options.onError?.(error);
      }
    },
  });
}
