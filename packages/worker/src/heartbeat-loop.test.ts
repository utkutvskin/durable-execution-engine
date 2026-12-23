import { describe, expect, it } from "vitest";
import type { WorkerHeartbeats } from "@dee/core/internal";
import { startWorkerHeartbeatLoop } from "./heartbeat-loop.ts";
import { createVirtualTime, waitFor } from "./test-support.ts";

interface RecordingHeartbeats extends WorkerHeartbeats {
  readonly calls: string[];
  failNextBeat: boolean;
}

function recordingHeartbeats(): RecordingHeartbeats {
  const recording: RecordingHeartbeats = {
    calls: [],
    failNextBeat: false,
    beat(workerId: string, ttlMs: number): Promise<void> {
      if (recording.failNextBeat) {
        recording.failNextBeat = false;
        return Promise.reject(new Error("database unreachable"));
      }
      recording.calls.push(`beat ${workerId} ${String(ttlMs)}`);
      return Promise.resolve();
    },
    forget(workerId: string): Promise<void> {
      recording.calls.push(`forget ${workerId}`);
      return Promise.resolve();
    },
    releaseExpired: () => Promise.resolve([]),
  };
  return recording;
}

describe("worker heartbeat loop", () => {
  it("beats on runOnce without waiting for the interval", async () => {
    const time = createVirtualTime();
    const heartbeats = recordingHeartbeats();
    const loop = startWorkerHeartbeatLoop({
      heartbeats,
      workerId: "worker-a",
      intervalMs: 1000,
      timers: time.timers,
    });

    await loop.runOnce();
    await loop.stop();

    expect(heartbeats.calls).toEqual([
      "beat worker-a 2500",
      "beat worker-a 2500",
      "forget worker-a",
    ]);
  });

  it("beats at once and then once per interval, each beat valid for two and a half intervals", async () => {
    const time = createVirtualTime();
    const heartbeats = recordingHeartbeats();
    const loop = startWorkerHeartbeatLoop({
      heartbeats,
      workerId: "worker-a",
      intervalMs: 1000,
      timers: time.timers,
    });

    await waitFor(() => heartbeats.calls.length === 1);
    time.advance(999);
    expect(heartbeats.calls).toHaveLength(1);
    time.advance(1);
    await waitFor(() => heartbeats.calls.length === 2);
    expect(heartbeats.calls).toEqual(["beat worker-a 2500", "beat worker-a 2500"]);
    await loop.stop();
  });

  it("keeps beating after a failed beat and reports the error", async () => {
    const time = createVirtualTime();
    const heartbeats = recordingHeartbeats();
    heartbeats.failNextBeat = true;
    const errors: unknown[] = [];
    const loop = startWorkerHeartbeatLoop({
      heartbeats,
      workerId: "worker-a",
      intervalMs: 1000,
      timers: time.timers,
      onError: (error) => errors.push(error),
    });

    await waitFor(() => errors.length === 1);
    time.advance(1000);
    await waitFor(() => heartbeats.calls.length === 1);
    expect(heartbeats.calls).toEqual(["beat worker-a 2500"]);
    await loop.stop();
  });

  it("forgets the heartbeat on stop and beats no more", async () => {
    const time = createVirtualTime();
    const heartbeats = recordingHeartbeats();
    const loop = startWorkerHeartbeatLoop({
      heartbeats,
      workerId: "worker-a",
      intervalMs: 1000,
      timers: time.timers,
    });
    await waitFor(() => heartbeats.calls.length === 1);

    await loop.stop();
    time.advance(5000);

    expect(heartbeats.calls).toEqual(["beat worker-a 2500", "forget worker-a"]);
  });

  it("rejects an interval that is not a positive integer", () => {
    expect(() =>
      startWorkerHeartbeatLoop({
        heartbeats: recordingHeartbeats(),
        workerId: "worker-a",
        intervalMs: 0,
      }),
    ).toThrow(RangeError);
  });
});
