import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, defineWorkflow, type Pool } from "@dee/core";
import { createTaskQueue, type LeasedTask, type TaskQueue } from "@dee/core/internal";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineTaskHandler, type DecisionReport } from "./task-handler.ts";

const POLL = { queueName: "default", visibilityTimeoutMs: 30_000 } as const;

describe("a workflow task delivered again after its decision was recorded", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;
  let service: RunService;
  let queue: TaskQueue;
  const now = new Date(Date.now() + 60_000);
  const clock = { now: () => now };
  const context = { signal: new AbortController().signal };

  const bump = defineStep<number, number>("bump", { handler: (value) => value + 1 });
  const pipeline = defineWorkflow("two-bumps", async (ctx, input: number) => {
    const first = await ctx.step<number>("bump", input);
    return ctx.step<number>("bump", first);
  });

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
    service = createRunService(pool, { queueName: "default", clock });
    queue = createTaskQueue(pool, { clock });
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await pool.query("truncate namespaces cascade");
    const namespace = await pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  function handler(reports: DecisionReport[] = []) {
    return createEngineTaskHandler({
      pool,
      queue,
      queueName: "default",
      workflows: [pipeline],
      steps: [bump],
      clock,
      onDecision: (report) => {
        reports.push(report);
      },
    });
  }

  async function takeOne(taskType: LeasedTask["taskType"]): Promise<LeasedTask> {
    const leased = await queue.dequeue(POLL);
    const task = leased.find((entry) => entry.taskType === taskType);
    if (task === undefined) {
      throw new Error(
        `no ${taskType} was ready, got ${leased.map((entry) => entry.taskType).join(", ") || "nothing"}`,
      );
    }
    for (const other of leased.filter((entry) => entry !== task)) {
      await queue.nack(other.id, other.leaseToken, 0);
    }
    return task;
  }

  async function handleAndAck(task: LeasedTask): Promise<void> {
    await handler()(task, context);
    await queue.ack(task.id, task.leaseToken);
  }

  async function redeliverFirstTaskAfterFirstStep(): Promise<{
    runId: string;
    first: LeasedTask;
    reports: DecisionReport[];
  }> {
    const started = await service.startRun(namespaceId, { workflowType: "two-bumps", input: 1 });
    const first = await takeOne("WORKFLOW_TASK");
    await handler()(first, context);
    await handleAndAck(await takeOne("STEP_TASK"));
    const reports: DecisionReport[] = [];
    await handler(reports)(first, context);
    return { runId: started.run.runId, first, reports };
  }

  async function stepsOf(runId: string): Promise<{ scheduled: string[]; tasked: string[] }> {
    const scheduled = await pool.query<{ step_id: string }>(
      `select payload->>'stepId' as step_id from run_events
       where run_id = $1 and event_type = 'step_scheduled' order by sequence_number`,
      [runId],
    );
    const tasked = await pool.query<{ step_id: string }>(
      `select payload->>'stepId' as step_id from tasks
       where run_id = $1 and task_type = 'STEP_TASK' order by created_at, id`,
      [runId],
    );
    return {
      scheduled: scheduled.rows.map((row) => row.step_id),
      tasked: tasked.rows.map((row) => row.step_id),
    };
  }

  it("gives no task to a step its unrecorded decision scheduled", async () => {
    const { runId, reports } = await redeliverFirstTaskAfterFirstStep();

    expect(reports.map((report) => report.recordedEvents)).toEqual([0]);
    expect(await stepsOf(runId)).toEqual({ scheduled: ["step-1"], tasked: ["step-1"] });
  });

  it("completes the run with each step scheduled, run and completed once", async () => {
    const { runId, first } = await redeliverFirstTaskAfterFirstStep();
    await queue.ack(first.id, first.leaseToken);

    await handleAndAck(await takeOne("WORKFLOW_TASK"));
    await handleAndAck(await takeOne("STEP_TASK"));
    await handleAndAck(await takeOne("WORKFLOW_TASK"));

    const run = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    expect(run.rows[0]).toEqual({ status: "COMPLETED", result: 3 });
    expect(await stepsOf(runId)).toEqual({
      scheduled: ["step-1", "step-2"],
      tasked: ["step-1", "step-2"],
    });
    const completed = await pool.query<{ step_id: string }>(
      `select payload->>'stepId' as step_id from run_events
       where run_id = $1 and event_type = 'step_completed' order by sequence_number`,
      [runId],
    );
    expect(completed.rows.map((row) => row.step_id)).toEqual(["step-1", "step-2"]);
  });
});
