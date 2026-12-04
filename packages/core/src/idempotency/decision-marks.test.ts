import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { ConcurrencyError } from "../event-store/errors.ts";
import { createPostgresEventStore } from "../event-store/event-store.ts";
import { createResultRecorder, type ResultRecorder } from "./recorder.ts";

const NOW = new Date("2026-12-04T10:00:00.000Z");

interface RunMarks {
  readonly waitingOn: string | null;
  readonly recoveryCount: number;
  readonly claim: { readonly workerId: string; readonly expiresAt: string } | null;
}

describe("the marks a decision records with itself", () => {
  let database: IsolatedSchema;
  let namespaceId: string;
  let runId: string;
  let recorder: ResultRecorder;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    recorder = createResultRecorder(database.pool, undefined, { clock: { now: () => NOW } });
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("truncate namespaces cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
    const run = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, recovery_count)
       values ($1, 'approve', 3) returning id`,
      [namespaceId],
    );
    runId = run.rows[0]?.id ?? "";
    await createPostgresEventStore(database.pool).append(runId, 0, [
      { type: "run_started", workflowType: "approve", input: null },
    ]);
  });

  async function marks(): Promise<RunMarks> {
    const run = await database.pool.query<{ waiting_on: string | null; recovery_count: number }>(
      "select waiting_on, recovery_count from workflow_runs where id = $1",
      [runId],
    );
    const claim = await database.pool.query<{ worker_id: string; expires_at: Date }>(
      "select worker_id, expires_at from run_stickiness where run_id = $1",
      [runId],
    );
    const row = claim.rows[0];
    return {
      waitingOn: run.rows[0]?.waiting_on ?? null,
      recoveryCount: run.rows[0]?.recovery_count ?? -1,
      claim:
        row === undefined
          ? null
          : { workerId: row.worker_id, expiresAt: row.expires_at.toISOString() },
    };
  }

  it("sets the waiting marker, resets the recovery backoff and claims the run in one decision", async () => {
    const recorded = await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "task-1",
      expectedSeq: 1,
      events: [{ type: "timer_started", timerId: "nap", fireAt: NOW.toISOString() }],
      waitingOn: "external",
      sticky: { workerId: "worker-a", claimForMs: 60_000 },
    });

    expect(recorded.recorded).toBe(true);
    expect(await marks()).toEqual({
      waitingOn: "external",
      recoveryCount: 0,
      claim: { workerId: "worker-a", expiresAt: "2026-12-04T10:01:00.000Z" },
    });
  });

  it("keeps the recovery backoff of a decision that appends nothing and clears the marker", async () => {
    await database.pool.query("update workflow_runs set waiting_on = 'external' where id = $1", [
      runId,
    ]);

    await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "task-1",
      expectedSeq: 1,
      events: [],
      waitingOn: null,
    });

    expect(await marks()).toEqual({ waitingOn: null, recoveryCount: 3, claim: null });
  });

  it("leaves the marker and the claim alone when the caller passes neither", async () => {
    await database.pool.query("update workflow_runs set waiting_on = 'dead_letter' where id = $1", [
      runId,
    ]);

    await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "task-1",
      expectedSeq: 1,
      events: [],
    });

    expect(await marks()).toEqual({ waitingOn: "dead_letter", recoveryCount: 3, claim: null });
  });

  it("writes no marker and no claim for a superseded decision", async () => {
    await createPostgresEventStore(database.pool).append(runId, 1, [
      { type: "signal_received", signalName: "go", payload: null },
    ]);

    await expect(
      recorder.recordWorkflowTaskResult({
        runId,
        taskKey: "task-1",
        expectedSeq: 1,
        events: [],
        waitingOn: "external",
        sticky: { workerId: "worker-a", claimForMs: 60_000 },
      }),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    expect(await marks()).toEqual({ waitingOn: null, recoveryCount: 3, claim: null });
  });

  it("writes nothing again for a repeated task key", async () => {
    const first = { runId, taskKey: "task-1", expectedSeq: 1, events: [] } as const;
    await recorder.recordWorkflowTaskResult({ ...first, waitingOn: "external" });
    await database.pool.query("update workflow_runs set waiting_on = null where id = $1", [runId]);

    const again = await recorder.recordWorkflowTaskResult({
      ...first,
      waitingOn: "external",
      sticky: { workerId: "worker-b", claimForMs: 60_000 },
    });

    expect(again.recorded).toBe(false);
    expect(await marks()).toEqual({ waitingOn: null, recoveryCount: 3, claim: null });
  });

  it("keeps another worker's live claim and takes over an expired one", async () => {
    await database.pool.query(
      "insert into run_stickiness (run_id, worker_id, expires_at) values ($1, 'worker-a', $2)",
      [runId, new Date(NOW.getTime() + 1_000)],
    );
    await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "task-1",
      expectedSeq: 1,
      events: [],
      sticky: { workerId: "worker-b", claimForMs: 60_000 },
    });
    expect((await marks()).claim?.workerId).toBe("worker-a");

    await database.pool.query("update run_stickiness set expires_at = $2 where run_id = $1", [
      runId,
      NOW,
    ]);
    await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "task-2",
      expectedSeq: 1,
      events: [],
      sticky: { workerId: "worker-b", claimForMs: 60_000 },
    });
    expect((await marks()).claim).toEqual({
      workerId: "worker-b",
      expiresAt: "2026-12-04T10:01:00.000Z",
    });
  });

  it("releases only the deciding worker's claim when claimForMs is null", async () => {
    await database.pool.query(
      "insert into run_stickiness (run_id, worker_id, expires_at) values ($1, 'worker-a', $2)",
      [runId, new Date(NOW.getTime() + 60_000)],
    );
    const release = (workerId: string, taskKey: string) =>
      recorder.recordWorkflowTaskResult({
        runId,
        taskKey,
        expectedSeq: 1,
        events: [],
        sticky: { workerId, claimForMs: null },
      });

    await release("worker-b", "task-1");
    expect((await marks()).claim?.workerId).toBe("worker-a");
    await release("worker-a", "task-2");
    expect((await marks()).claim).toBeNull();
  });

  it("rejects a claim that is not a positive whole number of milliseconds", async () => {
    await expect(
      recorder.recordWorkflowTaskResult({
        runId,
        taskKey: "task-1",
        expectedSeq: 1,
        events: [],
        sticky: { workerId: "worker-a", claimForMs: 0 },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await marks()).toEqual({ waitingOn: null, recoveryCount: 3, claim: null });
  });
});
