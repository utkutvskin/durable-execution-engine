import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createPostgresEventStore, type EventStore } from "../event-store/event-store.ts";
import type { WorkflowEvent } from "../event-store/events.ts";
import { createTaskQueue } from "../queue/task-queue.ts";
import { refreshProjection } from "../run/projection-store.ts";
import { createResultRecorder } from "../idempotency/recorder.ts";
import {
  createInvariantChecker,
  type InvariantChecker,
  type InvariantName,
} from "./invariant-checker.ts";

describe("invariant checker", () => {
  let database: IsolatedSchema;
  let store: EventStore;
  let checker: InvariantChecker;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    store = createPostgresEventStore(database.pool);
    checker = createInvariantChecker(database.pool, store);
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterAll(async () => {
    await database.close();
  });

  async function createRun(events: readonly WorkflowEvent[] = []): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'double') returning id",
      [namespaceId],
    );
    const runId = run.rows[0]?.id ?? "";
    await store.append(runId, 0, [
      { type: "run_started", workflowType: "double", input: {} },
      ...events,
    ]);
    return runId;
  }

  async function enqueueStepTask(runId: string, stepId: string): Promise<string> {
    return createTaskQueue(database.pool).enqueue({
      namespaceId,
      runId,
      queueName: "default/steps",
      taskType: "STEP_TASK",
      payload: { stepId },
    });
  }

  async function violationsOf(runId: string, expectedTaskIds: string[] = []) {
    const report = await checker.check({ runIds: [runId], expectedTaskIds });
    return report.violations;
  }

  it("reports nothing for a run that completed through the recorder", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    ]);
    const taskId = await enqueueStepTask(runId, "s1");
    const recorder = createResultRecorder(database.pool);
    await recorder.recordStepResult({
      runId,
      stepId: "s1",
      attemptKey: "s1#1",
      outcome: { status: "completed", result: 2 },
    });
    await recorder.recordWorkflowTaskResult({
      runId,
      taskKey: "finish",
      expectedSeq: 3,
      events: [{ type: "run_completed", result: 2 }],
    });
    await database.pool.query("update tasks set state = 'COMPLETED' where id = $1", [taskId]);
    await refreshProjection(database.pool, store, runId);

    const report = await checker.check({ runIds: [runId], expectedTaskIds: [taskId] });

    expect(report.violations).toEqual([]);
    expect(report.runsChecked).toBe(1);
    expect(report.tasksChecked).toBe(1);
  });

  it("flags a running run that has no open task, timer, dead letter or child", async () => {
    const runId = await createRun();
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.invariant)).toEqual(["run-terminal-or-advancing"]);
  });

  it("accepts a running run that waits on a pending timer", async () => {
    const runId = await createRun();
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) values ($1, 't1', now())",
      [runId],
    );
    expect(await violationsOf(runId)).toEqual([]);
  });

  it("flags an expected task that no longer exists", async () => {
    const runId = await createRun();
    const taskId = await enqueueStepTask(runId, "s1");
    await database.pool.query("delete from tasks where id = $1", [taskId]);
    const violations = await violationsOf(runId, [taskId]);
    expect(violations.some((entry) => entry.invariant === "task-not-lost")).toBe(true);
    expect(violations.find((entry) => entry.invariant === "task-not-lost")?.taskId).toBe(taskId);
  });

  it("flags a leased task without a lease token", async () => {
    const runId = await createRun();
    const taskId = await enqueueStepTask(runId, "s1");
    await database.pool.query("update tasks set state = 'LEASED' where id = $1", [taskId]);
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.detail)).toContain(
      "task is LEASED without a lease token",
    );
  });

  it("flags an acked step task whose step recorded nothing", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    ]);
    const taskId = await enqueueStepTask(runId, "s1");
    await database.pool.query("update tasks set state = 'COMPLETED' where id = $1", [taskId]);
    const violations = await violationsOf(runId);
    expect(violations.filter((entry) => entry.invariant === "task-not-lost")).toHaveLength(1);
  });

  it("flags a step with two terminal events", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
      { type: "step_completed", stepId: "s1", result: 2 },
      { type: "step_completed", stepId: "s1", result: 2 },
    ]);
    await enqueueStepTask(runId, "s1");
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.invariant)).toContain("step-result-written-once");
  });

  it("flags a stored step result that has no event", async () => {
    const runId = await createRun();
    await enqueueStepTask(runId, "s1");
    await database.pool.query(
      "insert into step_results (run_id, step_id, attempt_key, result) values ($1, 's1', 'a', '1')",
      [runId],
    );
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.detail)).toContain(
      'step "s1" has a stored result but no terminal event',
    );
  });

  it("flags a step outcome the history never scheduled", async () => {
    const runId = await createRun([{ type: "step_completed", stepId: "s1", result: 2 }]);
    await enqueueStepTask(runId, "s1");
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([
      'step "s1" has a step_completed event without an earlier step_scheduled',
    ]);
  });

  it("flags a step failure recorded before the step was scheduled", async () => {
    const runId = await createRun([
      {
        type: "step_failed",
        stepId: "s1",
        error: { name: "Error", message: "boom" },
      },
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    ]);
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([
      'step "s1" has a step_failed event without an earlier step_scheduled',
    ]);
  });

  it("flags a failed attempt of a step scheduled under another id", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
      {
        type: "step_attempt_failed",
        stepId: "s2",
        attempt: 1,
        error: { name: "Error", message: "boom" },
        retryAt: null,
      },
    ]);
    await enqueueStepTask(runId, "s1");
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([
      'step "s2" has a step_attempt_failed event without an earlier step_scheduled',
    ]);
  });

  it("accepts a step whose failed attempt and outcome follow its scheduled event", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
      {
        type: "step_attempt_failed",
        stepId: "s1",
        attempt: 1,
        error: { name: "Error", message: "boom" },
        retryAt: null,
      },
      { type: "step_completed", stepId: "s1", result: 2 },
    ]);
    await enqueueStepTask(runId, "s1");
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([]);
  });

  it("does not judge a step outcome whose scheduled event a snapshot may have pruned", async () => {
    const runId = await createRun([{ type: "step_completed", stepId: "s1", result: 2 }]);
    await enqueueStepTask(runId, "s1");
    await database.pool.query(
      `insert into run_snapshots (run_id, last_sequence_number, pruned_event_count, projection)
       values ($1, 1, 1, $2)`,
      [
        runId,
        JSON.stringify({
          state: "RUNNING",
          input: {},
          result: null,
          error: null,
          closedAt: null,
          lastSequenceNumber: 1,
        }),
      ],
    );
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([]);
  });

  it("flags a result the recorder accepted for a step the history never scheduled", async () => {
    const runId = await createRun();
    await enqueueStepTask(runId, "s1");
    const recorded = await createResultRecorder(database.pool).recordStepResult({
      runId,
      stepId: "s1",
      attemptKey: "s1#1",
      outcome: { status: "completed", result: 2 },
    });

    expect(recorded.recorded).toBe(true);
    expect(await ruleViolations(runId, "step-result-scheduled")).toEqual([
      'step "s1" has a step_completed event without an earlier step_scheduled',
    ]);
  });

  it("flags a projection that is ahead of the log", async () => {
    const runId = await createRun();
    await enqueueStepTask(runId, "s1");
    await database.pool.query("update workflow_runs set last_sequence_number = 9 where id = $1", [
      runId,
    ]);
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.invariant)).toContain("projection-consistent");
  });

  it("flags a projection that still shows a run the log has closed", async () => {
    const runId = await createRun([{ type: "run_completed", result: 1 }]);
    const violations = await violationsOf(runId);
    expect(violations.map((entry) => entry.detail)).toContain(
      "the log closed the run as COMPLETED but the row is still RUNNING",
    );
  });

  it("flags a projection whose status disagrees with its own sequence number", async () => {
    const runId = await createRun([{ type: "run_completed", result: 1 }]);
    await refreshProjection(database.pool, store, runId);
    await database.pool.query("update workflow_runs set status = 'FAILED' where id = $1", [runId]);
    const violations = await violationsOf(runId);
    expect(violations.some((entry) => entry.invariant === "projection-consistent")).toBe(true);
  });

  it("flags a timer with two timer_fired events and one that fired early", async () => {
    const runId = await createRun([
      { type: "timer_started", timerId: "t1", fireAt: "2030-01-01T00:00:00.000Z" },
      { type: "timer_fired", timerId: "t1" },
      { type: "timer_fired", timerId: "t1" },
    ]);
    await enqueueStepTask(runId, "s1");
    await database.pool.query(
      `insert into timers (run_id, timer_id, fire_at, state, fired_at)
       values ($1, 't1', now() + interval '1 hour', 'FIRED', now())`,
      [runId],
    );
    const details = (await violationsOf(runId)).map((entry) => entry.detail);
    expect(details).toContain('timer "t1" has 2 timer_fired events');
    expect(details).toContain('timer "t1" fired before it was due');
  });

  async function closedRunWithTimer(timerState: "PENDING" | "CANCELLED"): Promise<string> {
    const runId = await createRun([
      { type: "timer_started", timerId: "t1", fireAt: "2030-01-01T00:00:00.000Z" },
      { type: "run_completed", result: 1 },
    ]);
    await refreshProjection(database.pool, store, runId);
    await database.pool.query(
      `insert into timers (run_id, timer_id, fire_at, state, fired_at)
       values ($1, 't1', '2030-01-01T00:00:00.000Z', $2, case when $2 = 'PENDING' then null else now() end)`,
      [runId, timerState],
    );
    return runId;
  }

  it("flags a pending timer left on a closed run", async () => {
    const runId = await closedRunWithTimer("PENDING");
    const violations = await violationsOf(runId);
    expect(violations).toEqual([
      {
        invariant: "closed-run-timers-settled",
        runId,
        taskId: null,
        detail: 'timer "t1" is still pending on a COMPLETED run',
      },
    ]);
  });

  it("accepts a cancelled timer on a closed run", async () => {
    const runId = await closedRunWithTimer("CANCELLED");
    expect(await violationsOf(runId)).toEqual([]);
  });

  it("limits the check to the given runs", async () => {
    const stalled = await createRun();
    const other = await createRun();
    await enqueueStepTask(other, "s1");
    const report = await checker.check({ runIds: [other] });
    expect(report.runsChecked).toBe(1);
    expect(report.violations.every((entry) => entry.runId !== stalled)).toBe(true);
  });

  it("tells a run parked on a signal from a stalled run", async () => {
    const waiting = await createRun();
    const stalled = await createRun();
    await database.pool.query("update workflow_runs set waiting_on = 'external' where id = $1", [
      waiting,
    ]);
    const report = await checker.check({ runIds: [waiting, stalled] });
    expect(report.waitingRuns).toBe(1);
    expect(report.violations.map((entry) => entry.runId)).toEqual([stalled]);
  });

  it("does not count a marked run that has an open task as waiting", async () => {
    const runId = await createRun();
    await enqueueStepTask(runId, "s1");
    await database.pool.query("update workflow_runs set waiting_on = 'external' where id = $1", [
      runId,
    ]);
    const report = await checker.check({ runIds: [runId] });
    expect(report.waitingRuns).toBe(0);
    expect(report.violations).toEqual([]);
  });

  it("counts a run marked as waiting on a dead letter", async () => {
    const runId = await createRun();
    await database.pool.query("update workflow_runs set waiting_on = 'dead_letter' where id = $1", [
      runId,
    ]);
    expect((await checker.check({ runIds: [runId] })).waitingRuns).toBe(1);
  });

  it("reports no waiting runs for a terminal run", async () => {
    const runId = await createRun([{ type: "run_completed", result: 1 }]);
    await refreshProjection(database.pool, store, runId);
    await database.pool.query("update workflow_runs set waiting_on = 'external' where id = $1", [
      runId,
    ]);
    expect((await checker.check({ runIds: [runId] })).waitingRuns).toBe(0);
  });
  it("reports runs of one key whose slot history overlaps beyond the limit", async () => {
    const first = await createRun();
    const second = await createRun();
    await database.pool.query(
      `insert into concurrency_slot_history
         (namespace_id, scope, concurrency_key, slot, slot_limit, run_id, acquired_seq,
          released_seq)
       values ($1, 'run', 'overlap-key', 0, 1, $2, 1, 4), ($1, 'run', 'overlap-key', 1, 1, $3, 2, 3)`,
      [namespaceId, first, second],
    );

    const held = async (runId: string) =>
      (await violationsOf(runId)).filter((found) => found.invariant === "concurrency-limit-held");

    expect(await held(second)).toEqual([
      {
        invariant: "concurrency-limit-held",
        runId: second,
        taskId: null,
        detail: '2 runs held a slot of key "overlap-key" at once, over its limit of 1',
      },
    ]);
    expect(await held(first)).toEqual([]);
  });

  it("reports a leased task of a keyed run that holds no slot", async () => {
    const runId = await createRun([
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    ]);
    await database.pool.query(
      "update workflow_runs set concurrency_key = 'lonely', concurrency_limit = 1 where id = $1",
      [runId],
    );
    const taskId = await enqueueStepTask(runId, "s1");
    await database.pool.query(
      "update tasks set state = 'LEASED', lease_token = gen_random_uuid() where id = $1",
      [taskId],
    );

    const violations = await violationsOf(runId, [taskId]);

    expect(violations).toContainEqual({
      invariant: "concurrency-limit-held",
      runId,
      taskId,
      detail: 'a leased task of workflow key "lonely" holds no slot',
    });
  });

  async function ruleViolations(runId: string, invariant: InvariantName): Promise<string[]> {
    const report = await checker.check({ runIds: [runId] });
    return report.violations
      .filter((found) => found.invariant === invariant)
      .map((found) => found.detail);
  }

  async function createChild(
    parentId: string,
    childId: string,
    status: string,
    events: readonly WorkflowEvent[] = [],
  ): Promise<string> {
    const childRunId = await createRun(events);
    await database.pool.query(
      `update workflow_runs set parent_run_id = $2, parent_child_id = $3,
              parent_close_policy = 'abandon', status = $4
       where id = $1`,
      [childRunId, parentId, childId, status],
    );
    return childRunId;
  }

  const childStarted = (childId: string): WorkflowEvent => ({
    type: "child_started",
    childId,
    workflowType: "double",
    input: {},
    parentClosePolicy: "abandon",
  });

  it("accepts a parent that received the outcome of each closed child once", async () => {
    const parentId = await createRun([
      childStarted("c1"),
      { type: "child_completed", childId: "c1", result: 2 },
      childStarted("c2"),
    ]);
    await createChild(parentId, "c1", "COMPLETED");
    await createChild(parentId, "c2", "RUNNING");
    expect(await ruleViolations(parentId, "child-result-delivered-once")).toEqual([]);
  });

  it("flags a child outcome that reached its parent twice", async () => {
    const parentId = await createRun([
      childStarted("c1"),
      { type: "child_completed", childId: "c1", result: 2 },
      { type: "child_completed", childId: "c1", result: 2 },
    ]);
    await createChild(parentId, "c1", "COMPLETED");
    expect(await ruleViolations(parentId, "child-result-delivered-once")).toEqual([
      'child "c1" reached its parent 2 times',
    ]);
  });

  it("flags a child that closed while its parent runs and an outcome for a child never started", async () => {
    const parentId = await createRun([
      childStarted("c1"),
      { type: "child_failed", childId: "c9", error: { name: "Error", message: "lost" } },
    ]);
    const childRunId = await createChild(parentId, "c1", "FAILED");
    expect(await ruleViolations(parentId, "child-result-delivered-once")).toEqual([
      'the parent recorded an outcome for child "c9" it never started',
      `child "c1" (run ${childRunId}) closed as FAILED but its running parent never received its outcome`,
    ]);
  });

  it("accepts an update accepted once and completed once", async () => {
    const runId = await createRun([
      { type: "update_accepted", updateId: "u1", updateName: "add", argument: 1 },
      { type: "update_completed", updateId: "u1", result: 1 },
      { type: "update_accepted", updateId: "u2", updateName: "add", argument: 2 },
    ]);
    expect(await ruleViolations(runId, "update-completed-once")).toEqual([]);
  });

  it("flags an update completed twice and one completed without being accepted", async () => {
    const runId = await createRun([
      { type: "update_accepted", updateId: "u1", updateName: "add", argument: 1 },
      { type: "update_completed", updateId: "u1", result: 1 },
      { type: "update_completed", updateId: "u1", result: 2 },
      { type: "update_completed", updateId: "u7", result: 7 },
    ]);
    expect(await ruleViolations(runId, "update-completed-once")).toEqual([
      'update "u1" has 2 update_completed events',
      'update "u7" completed without being accepted first',
    ]);
  });

  const waitStarted = (waitId: string): WorkflowEvent => ({
    type: "event_wait_started",
    waitId,
    eventName: "paid",
    key: "k",
  });
  const eventReceived = (waitId: string, eventId: string): WorkflowEvent => ({
    type: "event_received",
    waitId,
    eventId,
    eventName: "paid",
    key: "k",
    payload: 1,
  });

  it("accepts a wait that received its one event", async () => {
    const runId = await createRun([waitStarted("w1"), eventReceived("w1", "e1")]);
    expect(await ruleViolations(runId, "event-delivered-once")).toEqual([]);
  });

  it("flags a wait that received two events and an event that reached the run twice", async () => {
    const runId = await createRun([
      waitStarted("w1"),
      eventReceived("w1", "e1"),
      eventReceived("w1", "e2"),
      waitStarted("w2"),
      eventReceived("w2", "e1"),
    ]);
    expect(await ruleViolations(runId, "event-delivered-once")).toEqual([
      'event "e1" reached the run 2 times',
      'wait "w1" received 2 events',
    ]);
  });

  it("flags a delivered wait without its event and an event no wait asked for", async () => {
    const runId = await createRun([waitStarted("w1"), eventReceived("w5", "e5")]);
    await database.pool.query(
      `insert into event_waits (run_id, wait_id, namespace_id, event_name, correlation_key,
                                delivered_at)
       values ($1, 'w1', $2, 'paid', 'k', now())`,
      [runId, namespaceId],
    );
    expect(await ruleViolations(runId, "event-delivered-once")).toEqual([
      'wait "w5" received an event the run never waited for',
      'wait "w1" is marked delivered but has no event_received event for its event',
    ]);
  });

  async function createChainRun(
    head: string | null,
    previous: string | null,
    status: string,
  ): Promise<string> {
    const runId = await createRun();
    await database.pool.query(
      `update workflow_runs set first_run_id = coalesce($2, id), continued_from_run_id = $3,
              status = $4
       where id = $1`,
      [runId, head, previous, status],
    );
    return runId;
  }

  it("accepts a chain in which each run hands over to exactly one successor", async () => {
    const head = await createChainRun(null, null, "CONTINUED_AS_NEW");
    const second = await createChainRun(head, head, "CONTINUED_AS_NEW");
    await createChainRun(head, second, "RUNNING");
    expect(await ruleViolations(head, "chain-continued-once")).toEqual([]);
  });

  it("flags a run continued twice into two running runs", async () => {
    const head = await createChainRun(null, null, "CONTINUED_AS_NEW");
    await createChainRun(head, head, "RUNNING");
    await createChainRun(head, head, "RUNNING");
    expect(await ruleViolations(head, "chain-continued-once")).toEqual([
      "chain has 2 RUNNING runs",
      "run was continued by 2 runs",
    ]);
  });

  it("flags a continued run that no run continues", async () => {
    const head = await createChainRun(null, null, "CONTINUED_AS_NEW");
    expect(await ruleViolations(head, "chain-continued-once")).toEqual([
      "run is CONTINUED_AS_NEW but no run continues it",
    ]);
  });

  const beforeCut: readonly WorkflowEvent[] = [
    { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    { type: "step_completed", stepId: "s1", result: 2 },
  ];

  async function createResetRun(
    sourceId: string,
    cut: number,
    events: readonly WorkflowEvent[],
  ): Promise<string> {
    const runId = await createRun(events);
    await database.pool.query(
      `update workflow_runs set reset_from_run_id = $2, reset_event_sequence = $3,
              reset_kind = 'reset'
       where id = $1`,
      [runId, sourceId, cut],
    );
    return runId;
  }

  it("accepts a reset run that runs only the steps after its cut", async () => {
    const sourceId = await createRun([
      ...beforeCut,
      { type: "step_scheduled", stepId: "s2", stepType: "double", input: 2 },
    ]);
    const resetId = await createResetRun(sourceId, 3, [
      ...beforeCut,
      { type: "step_scheduled", stepId: "s2", stepType: "double", input: 2 },
    ]);
    await enqueueStepTask(resetId, "s2");
    expect(await ruleViolations(resetId, "reset-cut-respected")).toEqual([]);
  });

  it("flags a reset run that schedules and executes a step finished before its cut", async () => {
    const sourceId = await createRun([...beforeCut]);
    const resetId = await createResetRun(sourceId, 3, [
      ...beforeCut,
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
    ]);
    await enqueueStepTask(resetId, "s1");
    expect(await ruleViolations(resetId, "reset-cut-respected")).toEqual([
      'step "s1" finished before the cut at 3 and has a step_scheduled event after it',
      'step "s1" finished before the cut at 3 and was given a task',
    ]);
  });

  it("flags a reset run whose copied history differs from its source", async () => {
    const sourceId = await createRun([...beforeCut]);
    const resetId = await createResetRun(sourceId, 3, [
      { type: "step_scheduled", stepId: "s1", stepType: "double", input: 1 },
      { type: "step_completed", stepId: "s1", result: 3 },
    ]);
    expect(await ruleViolations(resetId, "reset-cut-respected")).toEqual([
      "copied event 3 differs from the same event of the run it was copied from",
    ]);
  });
});
