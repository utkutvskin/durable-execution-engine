import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWorkflowRegistry,
  defaultMigrationsDir,
  migrateUp,
  pendingMigrations,
  replayHistories,
  type Pool,
} from "../../packages/core/src/index.ts";
import {
  createHistoryExport,
  createInvariantChecker,
  createPostgresEventStore,
  loadMigrations,
} from "../../packages/core/src/internal.ts";
import {
  createIsolatedSchema,
  type IsolatedSchema,
} from "../../packages/core/src/db/test-harness.ts";
import { createApiKeyStore } from "../../packages/api/src/index.ts";
import { createRunService, type RunService } from "../../packages/api/src/internal.ts";
import { startEngine, type Engine } from "../../packages/worker/src/index.ts";
import {
  createUpgradeDefinitions,
  EXPORTED_ROWS,
  PAYMENT_EVENT,
  TALLY_TARGET,
  TALLY_UPDATE,
} from "../fixtures/upgrade-v0.2.0/workflows.ts";
import { copyMigrations, restoreRows, waitUntil, type RecordedDatabase } from "./restore.ts";

type RecordedRun =
  | "completed"
  | "terminated"
  | "waiting"
  | "sleeping"
  | "parent"
  | "child"
  | "retrying"
  | "unpaid"
  | "tallying"
  | "exporting"
  | "queued";

interface UpgradeFixture extends RecordedDatabase {
  readonly apiKey: string;
  readonly namespaceId: string;
  readonly runs: Readonly<Record<RecordedRun, string>>;
  readonly debouncedRunId: string;
  readonly firstUpdate: { readonly status: string; readonly result: unknown };
}

const FIXTURE_PATH = new URL("../fixtures/upgrade-v0.2.0/fixture.json", import.meta.url);

describe("upgrading a v0.2.0 database with open runs", () => {
  let fixture: UpgradeFixture;
  let database: IsolatedSchema;
  let pool: Pool;
  let oldMigrations: string;
  let engine: Engine | undefined;
  let service: RunService;
  const calls = new Map<string, number>();
  const resumedFrom: unknown[] = [];
  const errors: unknown[] = [];
  const definitions = createUpgradeDefinitions({ recording: false, calls, resumedFrom });

  beforeAll(async () => {
    fixture = JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as UpgradeFixture;
    database = await createIsolatedSchema();
    pool = database.pool;
    oldMigrations = await copyMigrations(fixture);
    const workflows = createWorkflowRegistry();
    for (const definition of definitions.workflows) {
      workflows.register(definition);
    }
    service = createRunService(pool, { queueName: "default", workflows });
  });

  afterAll(async () => {
    await engine?.stop();
    await database.close();
    await rm(oldMigrations, { recursive: true, force: true });
  });

  async function outcomeOf(runId: string): Promise<{ status: string; result: unknown }> {
    const found = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    return found.rows[0] ?? { status: "missing", result: null };
  }

  async function completes(runId: string): Promise<unknown> {
    await waitUntil(
      async () => (await outcomeOf(runId)).status === "COMPLETED",
      `run ${runId} of the v0.2.0 database to complete`,
    );
    return (await outcomeOf(runId)).result;
  }

  async function timerStates(runId: string): Promise<string[]> {
    const found = await pool.query<{ state: string }>(
      "select state from timers where run_id = $1 order by timer_id",
      [runId],
    );
    return found.rows.map((row) => row.state);
  }

  it("ships the v0.2.0 migrations unchanged, so the fixture schema is the released one", async () => {
    expect(fixture.recordedWith).toBe("0.2.0");
    expect(fixture.migrations).toHaveLength(39);
    expect(Object.keys(fixture.migrationChecksums)).toHaveLength(fixture.migrations.length * 2);
    for (const [file, digest] of Object.entries(fixture.migrationChecksums)) {
      const content = await readFile(path.join(defaultMigrationsDir, file));
      expect(createHash("sha256").update(content).digest("hex"), file).toBe(digest);
    }
  });

  it("applies every migration since v0.2.0 without losing a run or an event", async () => {
    expect(await migrateUp(pool, oldMigrations)).toEqual(fixture.migrations);
    await restoreRows(pool, fixture);
    expect(await timerStates(fixture.runs.terminated)).toEqual(["PENDING"]);
    const newer = (await loadMigrations(defaultMigrationsDir))
      .map((migration) => migration.id)
      .filter((id) => !fixture.migrations.includes(id));

    expect(await migrateUp(pool)).toEqual(newer);
    expect(await pendingMigrations(pool)).toEqual([]);
    const counts = await pool.query<{ runs: string; events: string }>(
      `select (select count(*) from workflow_runs) as runs,
              (select count(*) from run_events) as events`,
    );
    expect(Number(counts.rows[0]?.runs)).toBe(Object.keys(fixture.runs).length);
    expect(Number(counts.rows[0]?.events)).toBe(fixture.rows["run_events"]?.length);
  }, 120_000);

  it("cancels the timer v0.2.0 left pending on a run that was terminated", async () => {
    expect(await timerStates(fixture.runs.terminated)).toEqual(["CANCELLED"]);
    expect(await timerStates(fixture.runs.sleeping)).toEqual(["PENDING"]);
  });

  it("leaves v0.2.0 processes nothing to run on, which is why they stop before the migrations", async () => {
    const gone = await pool.query<{ lanes: string | null; merge: string | null }>(
      `select to_regprocedure('dequeue_lane_namespaces()')::text as lanes,
              to_regprocedure('tasks_merge_pending_workflow_task()')::text as merge`,
    );
    expect(gone.rows).toEqual([{ lanes: null, merge: null }]);
  });

  it("finds no invariant violation in the upgraded database before any worker runs", async () => {
    const report = await createInvariantChecker(pool, createPostgresEventStore(pool)).check();
    expect(report.violations).toEqual([]);
    expect(report.runsChecked).toBe(Object.keys(fixture.runs).length);
  });

  it("keeps the v0.2.0 api key working with its scope", async () => {
    const key = await createApiKeyStore(pool).authenticate(fixture.apiKey);
    expect(key?.namespaceId).toBe(fixture.namespaceId);
    expect(key?.scope).toBe("admin");
  });

  it("carries on the runs that wait for time, a retry, a queue or a debounce window", async () => {
    engine = startEngine({
      pool,
      ...definitions,
      pollIntervalMs: 5,
      loopIntervalMs: 20,
      concurrency: 4,
      shutdownTimeoutMs: 2_000,
      onError: (error) => {
        errors.push(error);
      },
    });
    const { runs } = fixture;
    expect(await completes(runs.sleeping)).toEqual({
      reserved: "reserved sleeping",
      captured: "captured sleeping for timer",
    });
    expect(await completes(runs.retrying)).toEqual({ booked: "booked retrying" });
    expect(await completes(runs.queued)).toEqual({ reserved: "reserved queued" });
    expect(await completes(fixture.debouncedRunId)).toEqual({ reserved: "reserved debounced" });
  }, 120_000);

  it("retries the step a dead v0.2.0 worker still leased, from its last heartbeat", async () => {
    expect(await completes(fixture.runs.exporting)).toEqual({ exported: "exported exporting" });
    expect(resumedFrom).toEqual([{ rows: EXPORTED_ROWS }]);
  }, 60_000);

  it("delivers signals, an event and an update to runs that waited under v0.2.0", async () => {
    const { runs, namespaceId } = fixture;
    await service.signalRun(namespaceId, runs.waiting, "approve", { approver: "grace" });
    await service.signalRun(namespaceId, runs.child, "approve", { approver: "linus" });
    await service.sendEvent(namespaceId, {
      eventName: PAYMENT_EVENT,
      key: "unpaid",
      payload: { by: "margaret" },
    });
    expect(fixture.firstUpdate).toMatchObject({ status: "completed", result: 1 });
    const update = await service.updateRun(
      namespaceId,
      runs.tallying,
      TALLY_UPDATE,
      TALLY_TARGET - 1,
    );

    expect(update).toMatchObject({ status: "completed", result: TALLY_TARGET });
    expect(await completes(runs.waiting)).toEqual({
      reserved: "reserved waiting",
      captured: "captured waiting for grace",
    });
    expect(await completes(runs.parent)).toEqual({
      reserved: "reserved parent",
      child: "captured parent-child for linus",
    });
    expect(await completes(runs.unpaid)).toEqual({
      reserved: "reserved unpaid",
      paidBy: "margaret",
    });
    expect(await completes(runs.tallying)).toEqual({ order: "tallying", total: TALLY_TARGET });
  }, 60_000);

  it("ran no step again that had finished under v0.2.0", () => {
    expect(Object.fromEntries(calls)).toEqual({
      "upgrade.reserve": 2,
      "upgrade.capture": 3,
      "upgrade.flaky": 1,
      "upgrade.export": 1,
    });
    expect(errors).toEqual([]);
  });

  it("leaves a database the invariant checker accepts, whose histories replay against the code", async () => {
    await engine?.stop();
    engine = undefined;
    const store = createPostgresEventStore(pool);
    const report = await createInvariantChecker(pool, store).check();
    expect(report.violations).toEqual([]);
    expect((await outcomeOf(fixture.runs.completed)).status).toBe("COMPLETED");
    expect((await outcomeOf(fixture.runs.terminated)).status).toBe("TERMINATED");

    const runIds = [...Object.values(fixture.runs), fixture.debouncedRunId];
    const histories = await Promise.all(
      runIds.map(async (runId) => ({
        source: runId,
        history: createHistoryExport({ runId, events: await store.read(runId) }),
      })),
    );
    const replayed = await replayHistories(definitions.workflows, histories);
    expect(replayed.results.filter((result) => !result.passed)).toEqual([]);
    expect(replayed.passed).toBe(runIds.length);
  });
});
