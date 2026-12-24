import { drainToQuiescence } from "./replay-support.ts";

/**
 * How a recorded command ended.
 */
export type RecordedOutcome<TValue> =
  | { readonly fulfilled: true; readonly value: TValue }
  | { readonly fulfilled: false; readonly error: Error };

/**
 * A `ctx.condition()` the workflow waits for. `settle` gets the predicate's
 * answer once it is true, or what it threw.
 */
export interface PendingCondition {
  readonly predicate: () => boolean;
  readonly settle: (outcome: ConditionOutcome) => void;
}

/**
 * What checking a condition gave.
 */
export type ConditionOutcome = { readonly met: boolean } | { readonly error: unknown };

/**
 * Hands the recorded results of one replay to the workflow in history order.
 * A result is not visible to the workflow before every event ahead of it was
 * delivered, so promises settle in the order they were recorded in rather than
 * in the order the workflow asked for them.
 */
export interface HistoryFeed {
  /** Runs `release` when the event at `historyIndex` is delivered. */
  deliverAt(historyIndex: number, release: () => void): void;
  /** A promise that settles as `outcome` when the event at `historyIndex` is delivered. */
  completedAt<TValue>(historyIndex: number, outcome: RecordedOutcome<TValue>): Promise<TValue>;
  /** The history index a promise from `completedAt` settles at. */
  positionOf(promise: Promise<unknown>): number | undefined;
  /** Checks `condition` after every delivery until it holds or throws. */
  watch(condition: PendingCondition): void;
  /** Stops checking `condition`; false when it was settled already. */
  unwatch(condition: PendingCondition): boolean;
  /** Delivers everything that was asked for, oldest event first. */
  run(): Promise<void>;
}

/**
 * Creates the `HistoryFeed` of one replay.
 */
export function createHistoryFeed(): HistoryFeed {
  const pendingConditions: PendingCondition[] = [];
  const completionPositions = new WeakMap<Promise<unknown>, number>();
  const deliveries = new Map<number, (() => void)[]>();
  let fedUpTo = -1;

  function deliverAt(historyIndex: number, release: () => void): void {
    const queued = deliveries.get(historyIndex);
    if (queued === undefined) {
      deliveries.set(historyIndex, [release]);
    } else {
      queued.push(release);
    }
  }

  function completedAt<TValue>(
    historyIndex: number,
    outcome: RecordedOutcome<TValue>,
  ): Promise<TValue> {
    const promise = new Promise<TValue>((resolve, reject) => {
      const release = (): void => {
        if (outcome.fulfilled) {
          resolve(outcome.value);
        } else {
          reject(outcome.error);
        }
      };
      if (historyIndex <= fedUpTo) {
        release();
        return;
      }
      deliverAt(historyIndex, release);
    });
    promise.catch(() => undefined);
    completionPositions.set(promise, historyIndex);
    return promise;
  }

  function checkConditions(): boolean {
    let settledAny = false;
    for (const pending of [...pendingConditions]) {
      let outcome: ConditionOutcome;
      try {
        outcome = { met: pending.predicate() };
      } catch (error: unknown) {
        outcome = { error };
      }
      if ("error" in outcome || outcome.met) {
        pendingConditions.splice(pendingConditions.indexOf(pending), 1);
        pending.settle(outcome);
        settledAny = true;
      }
    }
    return settledAny;
  }

  async function settleConditions(): Promise<void> {
    while (checkConditions()) {
      await drainToQuiescence();
    }
  }

  async function run(): Promise<void> {
    await settleConditions();
    for (;;) {
      let next: number | undefined;
      for (const index of deliveries.keys()) {
        if (next === undefined || index < next) {
          next = index;
        }
      }
      if (next === undefined) {
        return;
      }
      fedUpTo = next;
      const releases = deliveries.get(next) ?? [];
      deliveries.delete(next);
      for (const release of releases) {
        release();
      }
      await drainToQuiescence();
      await settleConditions();
    }
  }

  return {
    deliverAt,
    completedAt,
    positionOf: (promise) => completionPositions.get(promise),
    watch: (condition) => {
      pendingConditions.push(condition);
    },
    unwatch(condition) {
      const position = pendingConditions.indexOf(condition);
      if (position < 0) {
        return false;
      }
      pendingConditions.splice(position, 1);
      return true;
    },
    run,
  };
}
