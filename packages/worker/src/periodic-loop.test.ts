import { describe, expect, it } from "vitest";
import { startPeriodicLoop } from "./periodic-loop.ts";
import { createDeferred, createVirtualTime, waitFor } from "./test-support.ts";

describe("periodic loop", () => {
  it("runs a pass on runOnce before the interval elapsed and resolves once it finished", async () => {
    const time = createVirtualTime();
    const gate = createDeferred();
    let started = 0;
    let finished = 0;
    const loop = startPeriodicLoop({
      intervalMs: 60_000,
      immediate: false,
      timers: time.timers,
      pass: async () => {
        started += 1;
        await gate.promise;
        finished += 1;
      },
    });

    const tick = loop.runOnce();
    await waitFor(() => started === 1);
    expect(finished).toBe(0);
    gate.resolve();
    await expect(tick).resolves.toBe(true);
    expect(finished).toBe(1);
    await loop.stop();
  });

  it("queues runOnce behind the scheduled pass in progress, so two passes never overlap", async () => {
    const time = createVirtualTime();
    const gate = createDeferred();
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const loop = startPeriodicLoop({
      intervalMs: 1000,
      immediate: false,
      timers: time.timers,
      pass: async () => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(`start ${String(order.length)}`);
        await gate.promise;
        active -= 1;
      },
    });

    time.advance(1000);
    await waitFor(() => order.length === 1);
    const tick = loop.runOnce();
    await Promise.resolve();
    expect(order).toHaveLength(1);
    gate.resolve();
    await tick;
    await loop.stop();

    expect(order).toEqual(["start 0", "start 1"]);
    expect(peak).toBe(1);
  });

  it("keeps the schedule of the next pass when runOnce runs one in between", async () => {
    const time = createVirtualTime();
    let passes = 0;
    const loop = startPeriodicLoop({
      intervalMs: 1000,
      immediate: false,
      timers: time.timers,
      pass: () => {
        passes += 1;
        return Promise.resolve();
      },
    });

    time.advance(400);
    await loop.runOnce();
    expect(passes).toBe(1);
    expect(time.pendingDelays()).toEqual([600]);
    time.advance(600);
    await waitFor(() => passes === 2);
    await loop.stop();
  });

  it("runs no pass on runOnce once the loop stopped", async () => {
    const time = createVirtualTime();
    let passes = 0;
    const loop = startPeriodicLoop({
      intervalMs: 1000,
      immediate: false,
      timers: time.timers,
      pass: () => {
        passes += 1;
        return Promise.resolve();
      },
    });

    await loop.stop();

    await expect(loop.runOnce()).resolves.toBe(false);
    expect(passes).toBe(0);
  });

  it("waits in stop for a pass asked for with runOnce", async () => {
    const time = createVirtualTime();
    const gate = createDeferred();
    let finished = false;
    const loop = startPeriodicLoop({
      intervalMs: 1000,
      immediate: false,
      timers: time.timers,
      pass: async () => {
        await gate.promise;
        finished = true;
      },
    });

    const tick = loop.runOnce();
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;

    expect(finished).toBe(true);
    await expect(tick).resolves.toBe(true);
    expect(time.pendingDelays()).toEqual([]);
  });

  it("rejects an interval that is not a positive integer", () => {
    expect(() =>
      startPeriodicLoop({ intervalMs: 0, immediate: false, pass: () => Promise.resolve() }),
    ).toThrow("intervalMs must be a positive integer, got 0");
  });
});
