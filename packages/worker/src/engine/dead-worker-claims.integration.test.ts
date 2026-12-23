import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "@dee/core";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineFlow, ENGINE_RUN_RESULT } from "../chaos/engine-kit.ts";
import { spawnChaosChild, type ChaosChild } from "../chaos/process-harness.ts";
import { startEngine, type Engine } from "./runtime.ts";

const QUEUE = "dead-worker-claims";
const SPAWN_TIMEOUT_MS = 60_000;
const RESUME_BUDGET_MS = 5_000;

async function until(
  description: string,
  timeoutMs: number,
  predicate: () => Promise<boolean>,
): Promise<number> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`${description} did not happen within ${String(timeoutMs)} ms`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return Date.now() - started;
}

describe("the sticky claims of a killed worker", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;
  let service: RunService;
  let child: ChaosChild | undefined;
  let engine: Engine | undefined;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
    service = createRunService(pool, { queueName: QUEUE });
    const namespace = await pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterEach(async () => {
    await child?.kill("SIGKILL");
    child = undefined;
    await engine?.stop();
    engine = undefined;
  });

  afterAll(async () => {
    await database.close();
  });

  async function parkedRun(runId: string): Promise<boolean> {
    const result = await pool.query<{ parked: boolean }>(
      `select r.waiting_on = 'external'
              and exists (select 1 from run_stickiness s where s.run_id = r.id)
              and not exists (
                select 1 from tasks t where t.run_id = r.id and t.state in ('PENDING', 'LEASED')
              ) as parked
       from workflow_runs r where r.id = $1`,
      [runId],
    );
    return result.rows[0]?.parked === true;
  }

  async function runStatus(runId: string): Promise<string | undefined> {
    const result = await pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0]?.status;
  }

  it("resumes a run waiting on a signal within 5 s of the signal after kill -9 of the only worker", async () => {
    child = spawnChaosChild({
      schema: database.schema,
      queueName: QUEUE,
      runtime: "engine",
      stickyTimeoutMs: 60_000,
    });
    await child.waitForLine("ready", SPAWN_TIMEOUT_MS);
    const started = await service.startRun(namespaceId, { workflowType: "awaiter" });
    const runId = started.run.runId;
    await until("the run parking on its signal", SPAWN_TIMEOUT_MS, () => parkedRun(runId));
    await child.kill("SIGKILL");
    child = undefined;

    const flow = createEngineFlow();
    engine = startEngine({
      pool,
      queueName: QUEUE,
      workflows: flow.workflows,
      steps: flow.steps,
    });
    await service.signalRun(namespaceId, runId, "go", ENGINE_RUN_RESULT);
    const elapsed = await until("the run completing", RESUME_BUDGET_MS, async () => {
      return (await runStatus(runId)) === "COMPLETED";
    });

    expect(elapsed).toBeLessThanOrEqual(RESUME_BUDGET_MS);
  }, 90_000);

  it("beats while it runs and leaves no heartbeat and no claim after a clean stop", async () => {
    await pool.query("truncate worker_heartbeats, run_stickiness");
    const flow = createEngineFlow();
    const running = startEngine({
      pool,
      queueName: QUEUE,
      workflows: flow.workflows,
      steps: flow.steps,
    });
    engine = running;
    const started = await service.startRun(namespaceId, { workflowType: "awaiter" });
    await until("the run parking on its signal", 10_000, () => parkedRun(started.run.runId));
    const beats = await pool.query<{ worker_id: string }>(
      "select worker_id from worker_heartbeats",
    );
    expect(beats.rows.map((row) => row.worker_id)).toEqual([running.workerId]);

    await running.stop();
    engine = undefined;

    const left = await pool.query(
      "select 1 from worker_heartbeats union all select 1 from run_stickiness",
    );
    expect(left.rowCount).toBe(0);
  });
});
