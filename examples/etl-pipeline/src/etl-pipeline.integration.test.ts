import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowModule } from "@dee/cli";
import { createSlowDiskPool } from "../../../packages/worker/src/chaos/slow-pool.ts";
import {
  createShiftableClock,
  type ShiftableClock,
} from "../../../packages/worker/src/chaos/world.ts";
import {
  startTestEnvironment,
  type TestEnvironment,
  type TestEnvironmentOptions,
} from "../../../packages/cli/src/test-support.ts";
import { demo, steps as demoSteps } from "./index.ts";
import { scheduleNightlyEtl } from "./demo.ts";
import { createEtlSteps } from "./steps.ts";
import { createWarehouse, type DaySummary, type Warehouse } from "./warehouse.ts";
import { ETL_PIPELINE, partitionWorkflow, pipelineWorkflow } from "./workflows.ts";

const SLOW_WRITE_MS = 80;
const BACKOFF_SHIFT_MS = 200;
const MAX_CLOCK_SHIFTS = 20;

const WAIT_DEADLINE_MS = 20_000;

async function waitUntil(
  condition: () => Promise<boolean>,
  what: string,
  explain: () => Promise<string> = () => Promise.resolve("no further detail"),
): Promise<void> {
  const deadline = performance.now() + WAIT_DEADLINE_MS;
  while (performance.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `timed out after ${String(WAIT_DEADLINE_MS)} ms waiting for ${what}: ${await explain()}`,
  );
}

interface OpenTaskRow {
  run_id: string;
  workflow_type: string;
  run_status: string;
  task_type: string | null;
  state: string | null;
  attempts: number | null;
  reclaim_count: number | null;
  leased_by: string | null;
  visible_in_ms: number | null;
}

async function describeSchedulePath(test: TestEnvironment, clock: ShiftableClock): Promise<string> {
  const now = clock.now();
  const schedules = await test.database.pool.query<{
    name: string;
    state: string;
    next_in_ms: number | null;
    last_fired_at: Date | null;
  }>(
    `select name, state, last_fired_at,
            round(extract(epoch from (next_fire_at - $1::timestamptz)) * 1000)::float8 as next_in_ms
       from schedules order by name`,
    [now],
  );
  const tasks = await test.database.pool.query<OpenTaskRow>(
    `select r.id as run_id, r.workflow_type, r.status as run_status,
            t.task_type, t.state, t.attempts, t.reclaim_count, t.leased_by,
            round(extract(epoch from (t.visible_at - $1::timestamptz)) * 1000)::float8
              as visible_in_ms
       from workflow_runs r
       left join tasks t on t.run_id = r.id and t.state <> 'COMPLETED'
      order by r.created_at, r.id, t.created_at, t.id`,
    [now],
  );
  const scheduleLines = schedules.rows.map(
    (row) =>
      `schedule ${row.name} ${row.state}, next fire in ${String(row.next_in_ms)} ms, last fired ${row.last_fired_at?.toISOString() ?? "never"}`,
  );
  const taskLines = tasks.rows.map((row) =>
    row.state === null
      ? `run ${row.run_id} ${row.workflow_type} ${row.run_status} with no open task`
      : `run ${row.run_id} ${row.workflow_type} ${row.run_status}: ${String(row.task_type)} task ${row.state}, attempts ${String(row.attempts)}, reclaims ${String(row.reclaim_count)}, held by ${String(row.leased_by)}, visible in ${String(row.visible_in_ms)} ms`,
  );
  const lines = [
    `clock at ${now.toISOString()}`,
    ...scheduleLines,
    ...(taskLines.length === 0 ? ["no run"] : taskLines),
    ...test.errors.map((error) => `engine error: ${String(error)}`),
  ];
  return lines.join("; ");
}

describe("etl pipeline", () => {
  let current: TestEnvironment | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  async function boot(
    warehouse: Warehouse,
    clock = createShiftableClock(),
    options: Omit<TestEnvironmentOptions, "clock"> = {},
  ): Promise<TestEnvironment> {
    const module: WorkflowModule = {
      workflows: [pipelineWorkflow, partitionWorkflow],
      steps: createEtlSteps(warehouse),
    };
    current = await startTestEnvironment(module, { ...options, clock });
    return current;
  }

  async function nothingLeasedOrDue(
    test: TestEnvironment,
    clock: ShiftableClock,
  ): Promise<boolean> {
    const result = await test.database.pool.query<{ count: string }>(
      `select count(*) from tasks
        where state = 'LEASED' or (state = 'PENDING' and visible_at <= $1)`,
      [clock.now()],
    );
    return Number(result.rows[0]?.count) === 0;
  }

  async function driveUntilClosed(
    test: TestEnvironment,
    runId: string,
    clock: ShiftableClock,
  ): Promise<void> {
    const isOpen = async (): Promise<boolean> =>
      (await test.environment.client.describe(runId)).status === "RUNNING";
    for (let shifts = 0; shifts < MAX_CLOCK_SHIFTS; shifts += 1) {
      await waitUntil(
        async () => !(await isOpen()) || (await nothingLeasedOrDue(test, clock)),
        "the run to close or to wait for the clock",
      );
      if (!(await isOpen())) {
        return;
      }
      clock.shift(BACKOFF_SHIFT_MS);
    }
    throw new Error(`the run was still running after ${String(MAX_CLOCK_SHIFTS)} clock shifts`);
  }

  it("loads every valid row of every partition and writes the day summary", async () => {
    const warehouse = createWarehouse();
    const { environment } = await boot(warehouse);
    const run = await environment.client.waitForClose(
      await environment.client.start(ETL_PIPELINE, { day: "2026-01-15" }),
    );
    expect(run.status).toBe("COMPLETED");
    const summary: DaySummary = {
      day: "2026-01-15",
      partitions: 4,
      extracted: 100,
      loaded: 92,
      rejected: 8,
    };
    expect(run.result).toEqual(summary);
    expect(warehouse.summaries().get("2026-01-15")).toEqual(summary);
    expect(warehouse.loadedRows().size).toBe(92);
  });

  it("writes each partition in batches of the requested size", async () => {
    const warehouse = createWarehouse({ partitions: 2 });
    const { environment } = await boot(warehouse);
    await environment.client.waitForClose(
      await environment.client.start(ETL_PIPELINE, { day: "2026-01-16", batchSize: 5 }),
    );
    expect(warehouse.loadedRows().size).toBe(46);
    expect(warehouse.loadCalls()).toBe(2 * Math.ceil(23 / 5));
  });

  it("retries a flaky partition without reading the others again", async () => {
    const warehouse = createWarehouse({ failFirstExtract: ["/p2"] });
    const clock = createShiftableClock();
    const test = await boot(warehouse, clock);
    const runId = await test.environment.client.start(ETL_PIPELINE, { day: "2026-01-17" });
    await driveUntilClosed(test, runId, clock);
    expect((await test.environment.client.describe(runId)).status).toBe("COMPLETED");
    expect(warehouse.extractCalls().get("2026-01-17/p2")).toBe(2);
    expect(warehouse.extractCalls().get("2026-01-17/p0")).toBe(1);
    expect(warehouse.loadedRows().size).toBe(92);
  });

  it("retries a flaky partition on a disk slow enough to outlast 300 rounds of 10 ms", async () => {
    const warehouse = createWarehouse({ failFirstExtract: ["/p2"] });
    const clock = createShiftableClock();
    const test = await boot(warehouse, clock, {
      wrapPool: (pool) => createSlowDiskPool(pool, () => SLOW_WRITE_MS),
    });
    const runId = await test.environment.client.start(ETL_PIPELINE, { day: "2026-01-17" });
    await driveUntilClosed(test, runId, clock);
    expect((await test.environment.client.describe(runId)).status).toBe("COMPLETED");
    expect(warehouse.extractCalls().get("2026-01-17/p2")).toBe(2);
    expect(warehouse.extractCalls().get("2026-01-17/p0")).toBe(1);
    expect(warehouse.loadedRows().size).toBe(92);
  }, 60_000);

  it("leaves the destination unchanged when the same day runs twice", async () => {
    const warehouse = createWarehouse();
    const { environment } = await boot(warehouse);
    for (let pass = 0; pass < 2; pass += 1) {
      const run = await environment.client.waitForClose(
        await environment.client.start(ETL_PIPELINE, { day: "2026-01-18" }),
      );
      expect(run.status).toBe("COMPLETED");
    }
    expect(warehouse.loadedRows().size).toBe(92);
  });

  it("runs the nightly schedule when the clock reaches two o'clock", async () => {
    const warehouse = createWarehouse();
    const clock = createShiftableClock();
    const test = await boot(warehouse, clock);
    const { environment } = test;
    await scheduleNightlyEtl(environment);
    const now = clock.now();
    const nextTwo = new Date(now);
    nextTwo.setUTCHours(2, 0, 1, 0);
    if (nextTwo <= now) {
      nextTwo.setUTCDate(nextTwo.getUTCDate() + 1);
    }
    clock.shift(nextTwo.getTime() - now.getTime());
    await waitUntil(
      async () => {
        const page = await environment.client.listRuns({ workflowType: ETL_PIPELINE });
        return page.runs.some((run) => run.status === "COMPLETED");
      },
      "the scheduled run to complete",
      () => describeSchedulePath(test, clock),
    );
    const page = await environment.client.listRuns({ workflowType: ETL_PIPELINE });
    expect(page.runs.filter((run) => run.status === "COMPLETED").length).toBeGreaterThanOrEqual(1);
    expect(warehouse.summaries().size).toBe(1);
    expect(warehouse.loadedRows().size).toBe(92);
  });

  it("plays the whole demo story with every claim holding", async () => {
    current = await startTestEnvironment({
      workflows: [pipelineWorkflow, partitionWorkflow],
      steps: demoSteps,
    });
    const lines: string[] = [];
    const report = await demo.run({
      api: { baseUrl: current.environment.url, apiKey: current.environment.apiKey },
      client: current.environment.client,
      schedules: current.environment.schedules,
      namespaceId: current.environment.namespaceId,
      log: (line) => lines.push(line),
    });
    expect(report).toEqual({ ok: true });
    expect(lines.filter((line) => line.includes("bad"))).toEqual([]);
  }, 30_000);
});
