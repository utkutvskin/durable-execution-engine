import type {
  DequeueOptions,
  EnqueueInput,
  LeasedTask,
  TaskQueue,
  TaskType,
} from "@dee/core/internal";
import type { Timers } from "./timers.ts";

export interface VirtualTime {
  readonly timers: Timers;
  readonly clock: { now(): Date };
  advance(ms: number): void;
  pendingDelays(): number[];
}

export function createVirtualTime(start = new Date("2026-01-01T00:00:00.000Z")): VirtualTime {
  let elapsed = 0;
  let nextId = 0;
  const scheduled = new Map<number, { at: number; callback: () => void }>();

  return {
    timers: {
      setTimeout(callback: () => void, delayMs: number): unknown {
        nextId += 1;
        scheduled.set(nextId, { at: elapsed + delayMs, callback });
        return nextId;
      },
      clearTimeout(handle: unknown): void {
        scheduled.delete(handle as number);
      },
    },
    clock: { now: () => new Date(start.getTime() + elapsed) },
    advance(ms: number): void {
      const target = elapsed + ms;
      for (;;) {
        const due = [...scheduled.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
        if (due === undefined) {
          break;
        }
        scheduled.delete(due[0]);
        elapsed = Math.max(elapsed, due[1].at);
        due[1].callback();
      }
      elapsed = target;
    },
    pendingDelays(): number[] {
      return [...scheduled.values()].map((entry) => entry.at - elapsed);
    },
  };
}

export async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error("condition was not met in time");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export interface MemoryQueue extends TaskQueue {
  readonly acked: string[];
  readonly nacked: string[];
  readonly extended: string[];
  readonly nackDelays: number[];
  readonly quarantined: { readonly id: string; readonly reason: string }[];
  readonly dequeueLimits: number[];
  readonly dequeueTaskTypes: (readonly TaskType[] | undefined)[];
  extendResult: boolean;
  extendError: Error | undefined;
  dequeueError: Error | undefined;
  add(count: number, attempts?: number, reclaims?: number): void;
}

export function createMemoryQueue(): MemoryQueue {
  let sequence = 0;
  const pending: LeasedTask[] = [];
  const queue: MemoryQueue = {
    acked: [],
    nacked: [],
    extended: [],
    nackDelays: [],
    quarantined: [],
    dequeueLimits: [],
    dequeueTaskTypes: [],
    extendResult: true,
    extendError: undefined,
    dequeueError: undefined,
    add(count: number, attempts = 1, reclaims = 0): void {
      for (let index = 0; index < count; index += 1) {
        sequence += 1;
        pending.push({
          id: `task-${String(sequence)}`,
          namespaceId: "ns",
          runId: "run",
          queueName: "q",
          taskType: "STEP_TASK",
          payload: {},
          attempts,
          reclaims,
          leaseToken: `lease-${String(sequence)}`,
          visibleAt: new Date(0),
          priority: 0,
          concurrencyKey: null,
          stepConcurrencyKey: null,
        });
      }
    },
    enqueue(_input: EnqueueInput): Promise<string> {
      return Promise.reject(new Error("not supported by the memory queue"));
    },
    dequeue(options: DequeueOptions): Promise<LeasedTask[]> {
      queue.dequeueLimits.push(options.limit ?? 1);
      queue.dequeueTaskTypes.push(options.taskTypes);
      if (queue.dequeueError !== undefined) {
        return Promise.reject(queue.dequeueError);
      }
      return Promise.resolve(pending.splice(0, options.limit ?? 1));
    },
    ack(taskId: string): Promise<boolean> {
      queue.acked.push(taskId);
      return Promise.resolve(true);
    },
    nack(taskId: string, _leaseToken: string, delayMs = 0): Promise<boolean> {
      queue.nacked.push(taskId);
      queue.nackDelays.push(delayMs);
      return Promise.resolve(true);
    },
    quarantine(taskId: string, _leaseToken: string, reason: string): Promise<boolean> {
      queue.quarantined.push({ id: taskId, reason });
      return Promise.resolve(true);
    },
    extend(taskId: string): Promise<boolean> {
      queue.extended.push(taskId);
      if (queue.extendError !== undefined) {
        return Promise.reject(queue.extendError);
      }
      return Promise.resolve(queue.extendResult);
    },
  };
  return queue;
}

export function createDeferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * How many times slower than alone a large test may run on a loaded
 * runner. Three parallel copies of the engine and chaos suites on four
 * CPUs ran the 1,000-run batch test 5.0 times and the 20-worker crash
 * test more than 5.1 times slower than alone (day 69).
 */
export const SLOW_RUNNER_FACTOR = 8;

/**
 * The time a test may take on a loaded runner, given the time its work
 * took alone.
 */
export function budgetFor(measuredAloneMs: number): number {
  return Math.ceil(measuredAloneMs * SLOW_RUNNER_FACTOR);
}
