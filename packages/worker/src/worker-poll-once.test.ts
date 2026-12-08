import { describe, expect, it } from "vitest";
import { createDeferred, createMemoryQueue, createVirtualTime, waitFor } from "./test-support.ts";
import { createWorker, type TaskHandler } from "./worker.ts";

function setup(overrides: Partial<Parameters<typeof createWorker>[0]> = {}) {
  const queue = createMemoryQueue();
  const time = createVirtualTime();
  const handler: TaskHandler = () => Promise.resolve();
  const worker = createWorker({
    queue,
    queueName: "q",
    handler,
    timers: time.timers,
    ...overrides,
  });
  return { queue, time, worker };
}

describe("worker pollOnce", () => {
  it("runs the tasks of one poll on a worker that was never started and resolves once they settled", async () => {
    const { queue, worker } = setup({ concurrency: 4 });
    queue.add(2);

    await expect(worker.pollOnce()).resolves.toBe(2);

    expect(queue.acked).toEqual(["task-1", "task-2"]);
    expect(worker.activeCount).toBe(0);
    await worker.stop();
  });

  it("resolves with 0 on an empty queue", async () => {
    const { queue, worker } = setup({ concurrency: 4 });

    await expect(worker.pollOnce()).resolves.toBe(0);

    expect(queue.dequeueLimits).toEqual([4]);
    expect(queue.acked).toEqual([]);
    await worker.stop();
  });

  it("leases no more tasks than the free slots", async () => {
    const { queue, worker } = setup({ concurrency: 2 });
    queue.add(5);

    await expect(worker.pollOnce()).resolves.toBe(2);
    await expect(worker.pollOnce()).resolves.toBe(2);

    expect(queue.dequeueLimits).toEqual([2, 2]);
    expect(queue.acked).toEqual(["task-1", "task-2", "task-3", "task-4"]);
    await worker.stop();
  });

  it("asks the queue for nothing while every slot is busy", async () => {
    const gate = createDeferred();
    const { queue, worker } = setup({ concurrency: 1, handler: () => gate.promise });
    queue.add(2);
    const first = worker.pollOnce();
    await waitFor(() => worker.activeCount === 1);

    await expect(worker.pollOnce()).resolves.toBe(0);

    expect(queue.dequeueLimits).toEqual([1]);
    gate.resolve();
    await expect(first).resolves.toBe(1);
    await worker.stop();
  });

  it("counts a task whose handler failed and nacks it before resolving", async () => {
    const errors: unknown[] = [];
    const { queue, worker } = setup({
      handler: () => Promise.reject(new Error("boom")),
      onError: (error) => errors.push(error),
    });
    queue.add(1);

    await expect(worker.pollOnce()).resolves.toBe(1);

    expect(queue.nacked).toEqual(["task-1"]);
    expect(errors).toHaveLength(1);
    await worker.stop();
  });

  it("dequeues nothing once the worker stopped", async () => {
    const { queue, worker } = setup();
    queue.add(1);
    await worker.stop();

    await expect(worker.pollOnce()).resolves.toBe(0);

    expect(queue.dequeueLimits).toEqual([]);
    expect(queue.acked).toEqual([]);
  });
});
