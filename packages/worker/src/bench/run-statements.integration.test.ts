import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createStickyRouter,
  createTaskQueue,
  defineStep,
  defineWorkflow,
  type Pool,
  type WorkflowContext,
} from "@dee/core";
import { createRunService } from "../../../api/src/index.ts";
import { createCountingPool } from "../../../core/src/db/statement-counter.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineTaskHandler } from "../engine/task-handler.ts";
import { createWorkerIdentity } from "../identity.ts";
import { createDeferred, waitFor } from "../test-support.ts";
import { createWorker } from "../worker.ts";
import { POLL_STATEMENT } from "./engine-bench.ts";

const QUEUE = "run-statements";
const ACK = "update tasks set state = 'COMPLETED'";
const HEAL_LOCK = "pg_advisory_xact_lock";
const DEAD_LETTER_READ = "from dead_letters where run_id";

const addOne = defineStep<number, number>("add-one", {
  handler: (value) => Promise.resolve(value + 1),
});

const threeSteps = defineWorkflow("three-steps", async (ctx, value: number) => {
  let current = value;
  for (let index = 0; index < 3; index += 1) {
    current = await ctx.step("add-one", current);
  }
  return current;
});

let gate = createDeferred();
const gated = defineStep<number, number>("gated", {
  handler: async (value) => {
    await gate.promise;
    return value + 1;
  },
});

const fanOut = defineWorkflow("fan-out", async (ctx: WorkflowContext, value: number) => {
  const [first, second] = await Promise.all([
    ctx.step<number>("add-one", value),
    ctx.step<number>("gated", value + 10),
  ]);
  return first + second;
});

describe("the statements of one engine run", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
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
    gate = createDeferred();
  });

  async function runStatus(runId: string): Promise<string | undefined> {
    const result = await pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0]?.status;
  }

  async function statementsOfOneRun(
    workflowType: string,
    onDecision: (decisions: number) => void = () => undefined,
  ): Promise<readonly string[]> {
    let decisions = 0;
    const counting = createCountingPool(pool);
    const identity = createWorkerIdentity({ version: "dev" });
    const queue = createTaskQueue(counting.pool);
    const handler = createEngineTaskHandler({
      pool: counting.pool,
      queue,
      queueName: QUEUE,
      workflows: [threeSteps, fanOut],
      steps: [addOne, gated],
      onDecision: () => {
        decisions += 1;
        onDecision(decisions);
      },
      router: createStickyRouter(counting.pool),
      workerId: identity.id,
    });
    const worker = createWorker({
      queue,
      queueName: QUEUE,
      handler,
      identity,
      concurrency: 3,
      pollIntervalMs: 10,
      maxPollIntervalMs: 20,
    });
    const service = createRunService(counting.pool, { queueName: QUEUE });
    worker.start();
    try {
      const started = await service.startRun(namespaceId, { workflowType, input: 1 });
      await waitFor(async () => (await runStatus(started.run.runId)) === "COMPLETED");
    } finally {
      await worker.stop();
    }
    return counting.statements.filter((sql) => !POLL_STATEMENT.test(sql));
  }

  it.fails("runs a three step workflow in at most 40 statements besides the polls", async () => {
    const statements = await statementsOfOneRun("three-steps");

    expect(statements.length).toBeLessThanOrEqual(40);
  });

  it.fails(
    "acks only the four workflow tasks, since recording a step result settles its step task",
    async () => {
      const statements = await statementsOfOneRun("three-steps");

      expect(statements.filter((sql) => sql.startsWith(ACK))).toHaveLength(4);
      expect(statements.filter((sql) => sql.includes("from record_step_result("))).toHaveLength(3);
    },
  );

  it.fails("checks no step task again that the decision itself scheduled", async () => {
    const statements = await statementsOfOneRun("three-steps");

    expect(statements.filter((sql) => sql.includes(HEAL_LOCK))).toEqual([]);
  });

  it.fails("reads no dead letters while the open step was scheduled by the decision", async () => {
    const statements = await statementsOfOneRun("three-steps");

    expect(statements.filter((sql) => sql.includes(DEAD_LETTER_READ))).toEqual([]);
  });

  it.fails(
    "still checks the task and the dead letters of a step scheduled by an earlier decision",
    async () => {
      const statements = await statementsOfOneRun("fan-out", (decisions) => {
        if (decisions === 2) {
          gate.resolve();
        }
      });

      expect(statements.filter((sql) => sql.includes("from record_workflow_task("))).toHaveLength(
        3,
      );
      expect(statements.filter((sql) => sql.includes(HEAL_LOCK))).toHaveLength(1);
      expect(statements.filter((sql) => sql.includes(DEAD_LETTER_READ))).toHaveLength(1);
    },
  );
});
