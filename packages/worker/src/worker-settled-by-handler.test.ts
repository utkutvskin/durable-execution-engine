import { describe, expect, it } from "vitest";
import { createMemoryQueue, createVirtualTime, waitFor } from "./test-support.ts";
import { createWorker, type TaskHandler, type WorkerOptions } from "./worker.ts";

function setup(handler: TaskHandler, overrides: Partial<WorkerOptions> = {}) {
  const queue = createMemoryQueue();
  const time = createVirtualTime();
  const worker = createWorker({
    queue,
    queueName: "q",
    handler,
    timers: time.timers,
    ...overrides,
  });
  return { queue, worker };
}

describe("a task its handler settled", () => {
  it("sends no ack for a task whose handler marked it settled and still reports it completed", async () => {
    const settled: { id: string; outcome: string }[] = [];
    const { queue, worker } = setup(
      (_task, context) => {
        context.markSettled?.();
        return Promise.resolve();
      },
      { onTaskSettled: (entry) => settled.push({ id: entry.task.id, outcome: entry.outcome }) },
    );
    queue.add(1);
    worker.start();
    await waitFor(() => settled.length === 1);
    await worker.stop();

    expect(queue.acked).toEqual([]);
    expect(queue.nacked).toEqual([]);
    expect(settled).toEqual([{ id: "task-1", outcome: "completed" }]);
  });

  it("acks the tasks of a batch whose handler did not mark them settled", async () => {
    const { queue, worker } = setup(
      (task, context) => {
        if (task.id === "task-2") {
          context.markSettled?.();
        }
        return Promise.resolve();
      },
      { concurrency: 3 },
    );
    queue.add(3);
    worker.start();
    await waitFor(() => queue.acked.length === 2);
    await worker.stop();

    expect([...queue.acked].sort()).toEqual(["task-1", "task-3"]);
  });

  it("nacks a task whose handler marked it settled and then threw", async () => {
    const errors: unknown[] = [];
    const { queue, worker } = setup(
      (_task, context) => {
        context.markSettled?.();
        return Promise.reject(new Error("follow-up failed"));
      },
      { onError: (error) => errors.push(error) },
    );
    queue.add(1);
    worker.start();
    await waitFor(() => queue.nacked.length === 1);
    await worker.stop();

    expect(queue.nacked).toEqual(["task-1"]);
    expect(queue.acked).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("keeps a mark to its own task, so the next task on the same slot is acked", async () => {
    const { queue, worker } = setup(
      (task, context) => {
        if (task.id === "task-1") {
          context.markSettled?.();
        }
        return Promise.resolve();
      },
      { concurrency: 1 },
    );
    queue.add(2);
    worker.start();
    await waitFor(() => queue.acked.length === 1);
    await worker.stop();

    expect(queue.acked).toEqual(["task-2"]);
  });
});
