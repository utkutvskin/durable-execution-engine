import { describe, expect, it } from "vitest";
import { LeaseLostError, ShutdownTimeoutError, ZombieAttemptError } from "./errors.ts";
import { createDeferred, createMemoryQueue, createVirtualTime, waitFor } from "./test-support.ts";
import { createWorker, type TaskHandler } from "./worker.ts";

function setup(handler: TaskHandler, overrides: Partial<Parameters<typeof createWorker>[0]> = {}) {
  const queue = createMemoryQueue();
  const time = createVirtualTime();
  const worker = createWorker({
    queue,
    queueName: "q",
    handler,
    timers: time.timers,
    clock: time.clock,
    visibilityTimeoutMs: 9000,
    heartbeatIntervalMs: 3000,
    ...overrides,
  });
  return { queue, time, worker };
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => {
      resolve();
    });
  });
}

describe("a failing heartbeat", () => {
  it("keeps the step running while the lease may still be valid", async () => {
    const gate = createDeferred();
    let aborted = false;
    const { queue, time, worker } = setup(async (_task, { signal }) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await gate.promise;
    });
    queue.extendError = new Error("connection reset");
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    time.advance(3000);
    await waitFor(() => queue.extended.length === 1);
    time.advance(3000);
    await waitFor(() => queue.extended.length === 2);

    expect(aborted).toBe(false);
    gate.resolve();
    await worker.stop();
  });

  it("aborts the step once it has failed for a whole visibility timeout", async () => {
    let reason: unknown;
    const { queue, time, worker } = setup(async (_task, { signal }) => {
      await untilAborted(signal);
      reason = signal.reason;
    });
    queue.extendError = new Error("connection reset");
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    for (let beat = 1; beat <= 3; beat += 1) {
      time.advance(3000);
      await waitFor(() => queue.extended.length === beat);
    }
    await waitFor(() => worker.activeCount === 0);

    expect(reason).toBeInstanceOf(LeaseLostError);
    expect(queue.acked).toEqual([]);
    expect(queue.nacked).toEqual([]);
    await worker.stop();
  });

  it("forgives failures that end before the visibility timeout", async () => {
    const gate = createDeferred();
    let aborted = false;
    const { queue, time, worker } = setup(async (_task, { signal }) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await gate.promise;
    });
    queue.extendError = new Error("connection reset");
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);
    time.advance(3000);
    await waitFor(() => queue.extended.length === 1);
    queue.extendError = undefined;
    time.advance(3000);
    await waitFor(() => queue.extended.length === 2);
    queue.extendError = new Error("connection reset");

    time.advance(3000);
    await waitFor(() => queue.extended.length === 3);
    time.advance(3000);
    await waitFor(() => queue.extended.length === 4);

    expect(aborted).toBe(false);
    gate.resolve();
    await worker.stop();
  });
});

describe("a heartbeat that fails after a slow answer", () => {
  it.fails("counts the lease from when the confirming heartbeat was sent", async () => {
    let reason: unknown;
    const { queue, time, worker } = setup(async (_task, { signal }) => {
      await untilAborted(signal);
      reason = signal.reason;
    });
    const slow = createDeferred();
    const extend = queue.extend.bind(queue);
    queue.extend = async (taskId, leaseToken, visibilityTimeoutMs) => {
      const held = await extend(taskId, leaseToken, visibilityTimeoutMs);
      if (queue.extended.length === 1) {
        await slow.promise;
      }
      return held;
    };
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    time.advance(3000);
    await waitFor(() => queue.extended.length === 1);
    time.advance(6000);
    slow.resolve();
    await waitFor(() => time.pendingDelays().includes(3000));
    queue.extendError = new Error("connection reset");
    time.advance(3000);
    await waitFor(() => worker.activeCount === 0);

    expect(reason).toBeInstanceOf(LeaseLostError);
    await worker.stop();
  });

  it.fails("counts the first lease from when the poll that took it was sent", async () => {
    let reason: unknown;
    const { queue, time, worker } = setup(async (_task, { signal }) => {
      await untilAborted(signal);
      reason = signal.reason;
    });
    const slow = createDeferred();
    const dequeue = queue.dequeue.bind(queue);
    queue.dequeue = async (options) => {
      const tasks = await dequeue(options);
      if (tasks.length > 0) {
        await slow.promise;
      }
      return tasks;
    };
    queue.extendError = new Error("connection reset");
    queue.add(1);
    worker.start();
    await waitFor(() => queue.dequeueLimits.length === 1);
    time.advance(6000);
    slow.resolve();
    await waitFor(() => worker.activeCount === 1);

    time.advance(3000);
    await waitFor(() => worker.activeCount === 0);

    expect(reason).toBeInstanceOf(LeaseLostError);
    await worker.stop();
  });
});

describe("a shutdown that drops a step", () => {
  it("aborts the step and nacks only after the handler has settled", async () => {
    const order: string[] = [];
    const { queue, time, worker } = setup(
      async (_task, { signal }) => {
        await untilAborted(signal);
        await Promise.resolve();
        order.push("handler settled");
      },
      { shutdownTimeoutMs: 1000 },
    );
    const nack = queue.nack.bind(queue);
    queue.nack = (taskId, leaseToken, delayMs) => {
      order.push("nack");
      return nack(taskId, leaseToken, delayMs);
    };
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    const stopped = worker.stop();
    await waitFor(() => time.pendingDelays().includes(1000));
    time.advance(1000);

    expect(await stopped).toEqual({ completed: 0, dropped: 1 });
    expect(order).toEqual(["handler settled", "nack"]);
    expect(queue.nackDelays).toEqual([0]);
  });

  it("carries a ShutdownTimeoutError on the signal the handler sees", async () => {
    let reason: unknown;
    const { time, queue, worker } = setup(
      async (_task, { signal }) => {
        await untilAborted(signal);
        reason = signal.reason;
      },
      { shutdownTimeoutMs: 1000 },
    );
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    const stopped = worker.stop();
    await waitFor(() => time.pendingDelays().includes(1000));
    time.advance(1000);
    await stopped;

    expect(reason).toBeInstanceOf(ShutdownTimeoutError);
  });

  it("leaves the lease of a handler that ignores the signal to expire instead of nacking it", async () => {
    const { queue, time, worker } = setup(() => new Promise<void>(() => undefined), {
      shutdownTimeoutMs: 1000,
      abortGraceMs: 400,
    });
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);

    const stopped = worker.stop();
    await waitFor(() => time.pendingDelays().includes(1000));
    time.advance(1000);
    await waitFor(() => time.pendingDelays().includes(400));
    expect(queue.nacked).toEqual([]);
    time.advance(400);

    expect(await stopped).toEqual({ completed: 0, dropped: 1 });
    expect(queue.nacked).toEqual([]);
    expect(queue.acked).toEqual([]);
  });
});

describe("a zombie attempt", () => {
  function zombies(errors: unknown[]): string[] {
    return errors
      .filter((error): error is ZombieAttemptError => error instanceof ZombieAttemptError)
      .map((error) => error.taskId);
  }

  async function dropAfterShutdown(
    handler: TaskHandler,
  ): Promise<{ errors: unknown[]; time: ReturnType<typeof createVirtualTime> }> {
    const errors: unknown[] = [];
    const { queue, time, worker } = setup(handler, {
      shutdownTimeoutMs: 1000,
      abortGraceMs: 400,
      onError: (error) => errors.push(error),
    });
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);
    const stopped = worker.stop();
    await waitFor(() => time.pendingDelays().includes(1000));
    time.advance(1000);
    await waitFor(() => time.pendingDelays().includes(400));
    time.advance(400);
    expect(await stopped).toEqual({ completed: 0, dropped: 1 });
    return { errors, time };
  }

  it("is reported with its task id when a dropped handler still runs as its lease expires", async () => {
    const { errors, time } = await dropAfterShutdown(() => new Promise<void>(() => undefined));

    time.advance(7599);
    expect(zombies(errors)).toEqual([]);
    time.advance(1);

    expect(zombies(errors)).toEqual(["task-1"]);
    expect(String(errors.at(-1))).toContain("task-1");
  });

  it("is not reported when a dropped handler settles before its lease expires", async () => {
    const finish = createDeferred();
    const { errors, time } = await dropAfterShutdown(() => finish.promise);

    time.advance(5000);
    finish.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    time.advance(5000);

    expect(zombies(errors)).toEqual([]);
  });

  it("is reported and frees its slot when a handler ignores a lost lease for the abort grace", async () => {
    const errors: unknown[] = [];
    const started: string[] = [];
    const { queue, time, worker } = setup(
      (task) => {
        started.push(task.id);
        return new Promise<void>(() => undefined);
      },
      { abortGraceMs: 400, pollIntervalMs: 100, onError: (error) => errors.push(error) },
    );
    queue.add(1);
    worker.start();
    await waitFor(() => started.length === 1);
    queue.extendResult = false;
    time.advance(3000);
    await waitFor(() => time.pendingDelays().includes(400));
    expect(worker.activeCount).toBe(1);
    queue.add(1);
    time.advance(400);

    expect(zombies(errors)).toEqual(["task-1"]);
    await waitFor(() => worker.activeCount === 1 && started.length === 2);
    expect(started).toEqual(["task-1", "task-2"]);
  });

  it("is not reported when a handler settles within the abort grace of a lost lease", async () => {
    const errors: unknown[] = [];
    const { queue, time, worker } = setup(
      async (_task, { signal }) => {
        await untilAborted(signal);
      },
      { abortGraceMs: 400, onError: (error) => errors.push(error) },
    );
    queue.add(1);
    worker.start();
    await waitFor(() => worker.activeCount === 1);
    queue.extendResult = false;
    time.advance(3000);
    await waitFor(() => worker.activeCount === 0);
    time.advance(400);

    expect(zombies(errors)).toEqual([]);
    await worker.stop();
  });
});
