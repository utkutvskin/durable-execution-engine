import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createPostgresEventStore, type EventStore } from "../event-store/event-store.ts";
import { createResultRecorder } from "../idempotency/recorder.ts";
import { createJanitor } from "./janitor.ts";

const GRACE_MS = 30_000;
const OPTIONS = { queueName: "q", graceMs: GRACE_MS } as const;

describe("healing a waiting run whose workflow task was lost", () => {
  let database: IsolatedSchema;
  let store: EventStore;
  let namespaceId: string;
  let now: Date;
  const clock = { now: () => now };

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    store = createPostgresEventStore(database.pool);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    now = new Date();
    await database.pool.query("truncate namespaces cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  function advance(ms: number): void {
    now = new Date(now.getTime() + ms);
  }

  async function decide(runId: string, taskKey: string, expectedSeq: number): Promise<void> {
    await createResultRecorder(database.pool).recordWorkflowTaskResult({
      runId,
      taskKey,
      expectedSeq,
      events: [],
      waitingOn: "external",
    });
  }

  async function waitingRun(queueName = "q"): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, queue_name)
       values ($1, 'approve', $2) returning id`,
      [namespaceId, queueName],
    );
    const runId = run.rows[0]?.id ?? "";
    await store.append(runId, 0, [{ type: "run_started", workflowType: "approve", input: null }]);
    await decide(runId, "first", 1);
    return runId;
  }

  async function loseSignal(runId: string): Promise<void> {
    await store.append(runId, 1, [{ type: "signal_received", signalName: "go", payload: null }]);
  }

  async function workflowTasks(runId: string): Promise<unknown[]> {
    const result = await database.pool.query<{ payload: unknown }>(
      "select payload from tasks where run_id = $1 and task_type = 'WORKFLOW_TASK' and state = 'PENDING'",
      [runId],
    );
    return result.rows.map((row) => row.payload);
  }

  it("enqueues a workflow task for a waiting run with an event no decision has seen", async () => {
    const runId = await waitingRun();
    await loseSignal(runId);
    advance(GRACE_MS + 1_000);

    const healed = await createJanitor(database.pool, { clock }).recoverWaitingRuns(OPTIONS);

    expect(healed).toEqual([{ runId, namespaceId, workflowType: "approve" }]);
    expect(await workflowTasks(runId)).toEqual([{ reason: "waiting_run_recovery" }]);
  });

  it("waits out the grace period after the newest event", async () => {
    const runId = await waitingRun();
    await loseSignal(runId);
    advance(GRACE_MS - 1_000);

    expect(await createJanitor(database.pool, { clock }).recoverWaitingRuns(OPTIONS)).toEqual([]);
    expect(await workflowTasks(runId)).toEqual([]);
  });

  it("leaves a waiting run alone when every event was seen by a decision", async () => {
    const runId = await waitingRun();
    advance(GRACE_MS * 10);

    expect(await createJanitor(database.pool, { clock }).recoverWaitingRuns(OPTIONS)).toEqual([]);
    expect(await workflowTasks(runId)).toEqual([]);
  });

  it("leaves a run alone that already has a workflow task, or that belongs to another queue", async () => {
    const pendingRun = await waitingRun();
    await loseSignal(pendingRun);
    await database.pool.query(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, payload)
       values ($1, $2, 'q', 'WORKFLOW_TASK', '{"reason":"signal"}')`,
      [namespaceId, pendingRun],
    );
    const elsewhere = await waitingRun("other");
    await loseSignal(elsewhere);
    advance(GRACE_MS + 1_000);

    expect(await createJanitor(database.pool, { clock }).recoverWaitingRuns(OPTIONS)).toEqual([]);
    expect(await workflowTasks(pendingRun)).toEqual([{ reason: "signal" }]);
  });

  it("heals a run once per lost enqueue: the decision that follows ends it", async () => {
    const runId = await waitingRun();
    await loseSignal(runId);
    advance(GRACE_MS + 1_000);
    const janitor = createJanitor(database.pool, { clock });
    await janitor.recoverWaitingRuns(OPTIONS);
    await decide(runId, "healed", 2);
    await database.pool.query("update tasks set state = 'COMPLETED' where run_id = $1", [runId]);
    advance(GRACE_MS * 10);

    expect(await janitor.recoverWaitingRuns(OPTIONS)).toEqual([]);
  });

  it("heals waiting runs in a sweep only when the sweep is given waiting run options", async () => {
    const runId = await waitingRun();
    await loseSignal(runId);
    advance(GRACE_MS + 1_000);
    const janitor = createJanitor(database.pool, { clock });

    const plain = await janitor.sweep(OPTIONS);
    expect(plain.recovered).toEqual([]);
    expect(plain.healed).toEqual([]);
    const slow = await janitor.sweep(OPTIONS, OPTIONS);
    expect(slow.healed.map((run) => run.runId)).toEqual([runId]);
  });
});
