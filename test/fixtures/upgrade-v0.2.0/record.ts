import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPool,
  createWorkflowRegistry,
  defaultMigrationsDir,
  migrateUp,
  type Pool,
} from "../../../packages/core/src/index.ts";
import { createApiKeyStore } from "../../../packages/api/src/index.ts";
import { createRunService } from "../../../packages/api/src/internal.ts";
import { createSeverablePool } from "../../../packages/worker/src/chaos/severable-pool.ts";
import { startEngine, type Engine } from "../../../packages/worker/src/index.ts";
import {
  createUpgradeDefinitions,
  TALLY_UPDATE,
  UPGRADE_WAIT_MS,
  UPGRADE_WORKFLOW_TYPES,
} from "./workflows.ts";

const SCHEMA = "upgrade_fixture_record";
const FIXTURE_KEY = "dee_upgradefixture0200000000000000";

async function waitFor(pool: Pool, what: string, sql: string, params: unknown[]): Promise<void> {
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    const result = await pool.query<{ ok: boolean }>(sql, params);
    if (result.rows[0]?.ok === true) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  const events = await pool.query<{ event_type: string }>(
    "select event_type from run_events where run_id = $1 order by sequence_number",
    [params[0]],
  );
  throw new Error(`timed out waiting for ${what}: events ${JSON.stringify(events.rows)}`);
}

async function hasEvent(pool: Pool, runId: string, eventType: string): Promise<void> {
  await waitFor(
    pool,
    `${eventType} on ${runId}`,
    "select exists (select 1 from run_events where run_id = $1 and event_type = $2) as ok",
    [runId, eventType],
  );
}

async function waitsIdle(pool: Pool, runId: string, eventType: string): Promise<void> {
  await waitFor(
    pool,
    `${runId} to wait after ${eventType}`,
    `select exists (
       select 1 from run_events where run_id = $1 and event_type = $2
     ) and not exists (
       select 1 from tasks where run_id = $1 and state in ('PENDING', 'LEASED')
     ) as ok`,
    [runId, eventType],
  );
}

async function migrationChecksums(): Promise<Record<string, string>> {
  const files = (await readdir(defaultMigrationsDir)).filter((file) => file.endsWith(".sql"));
  const sums: Record<string, string> = {};
  for (const file of files.sort()) {
    const content = await readFile(path.join(defaultMigrationsDir, file));
    sums[file] = createHash("sha256").update(content).digest("hex");
  }
  return sums;
}

async function dumpRows(pool: Pool): Promise<Record<string, unknown[]>> {
  const tables = await pool.query<{ table_name: string }>(
    `select relname as table_name from pg_class
     where relnamespace = current_schema()::regnamespace and relkind in ('r', 'p')
       and not relispartition
     order by relname`,
  );
  const rows: Record<string, unknown[]> = {};
  for (const { table_name: table } of tables.rows) {
    const dumped = await pool.query<{ rows: unknown[] }>(
      `select coalesce(json_agg(t), '[]'::json) as rows from "${table}" t`,
    );
    rows[table] = dumped.rows[0]?.rows ?? [];
  }
  return rows;
}

describe("recording the v0.2.0 upgrade fixture", () => {
  it("leaves open runs behind and dumps every table", async () => {
    const out = process.env["UPGRADE_FIXTURE_OUT"];
    if (out === undefined) {
      throw new Error("set UPGRADE_FIXTURE_OUT to the path of the fixture to write");
    }
    const admin = createPool(process.env);
    await admin.query(`drop schema if exists ${SCHEMA} cascade`);
    await admin.query(`create schema ${SCHEMA}`);
    const pool = createPool(process.env, { schema: SCHEMA });
    const applied = await migrateUp(pool);

    const keys = createApiKeyStore(pool);
    await keys.ensureNamespace("default");
    const { namespaceId } = await keys.adopt("default", FIXTURE_KEY);
    const calls = new Map<string, number>();
    const definitions = createUpgradeDefinitions({ recording: true, calls });
    const workflows = createWorkflowRegistry();
    for (const definition of definitions.workflows) {
      workflows.register(definition);
    }
    const service = createRunService(pool, { queueName: "default", workflows });
    const errors: unknown[] = [];
    const boot = (enginePool: Pool, onError: (error: unknown) => void): Engine =>
      startEngine({
        pool: enginePool,
        ...definitions,
        pollIntervalMs: 5,
        loopIntervalMs: 20,
        concurrency: 4,
        shutdownTimeoutMs: 2_000,
        onError,
      });
    const start = async (workflowType: string, order: string): Promise<string> => {
      const started = await service.startRun(namespaceId, { workflowType, input: { order } });
      return started.run.runId;
    };

    const engine = boot(pool, (error) => {
      errors.push(error);
    });
    const completed = await start(UPGRADE_WORKFLOW_TYPES.approval, "completed");
    const waiting = await start(UPGRADE_WORKFLOW_TYPES.approval, "waiting");
    const sleeping = await start(UPGRADE_WORKFLOW_TYPES.sleeper, "sleeping");
    const terminated = await start(UPGRADE_WORKFLOW_TYPES.sleeper, "terminated");
    const parent = await start(UPGRADE_WORKFLOW_TYPES.parent, "parent");
    const retrying = await start(UPGRADE_WORKFLOW_TYPES.retrying, "retrying");
    const unpaid = await start(UPGRADE_WORKFLOW_TYPES.payment, "unpaid");
    const tallying = await start(UPGRADE_WORKFLOW_TYPES.tally, "tallying");

    await waitsIdle(pool, completed, "step_completed");
    await service.signalRun(namespaceId, completed, "approve", { approver: "ada" });
    await hasEvent(pool, completed, "run_completed");
    await waitsIdle(pool, waiting, "step_completed");
    await waitsIdle(pool, sleeping, "timer_started");
    await waitsIdle(pool, terminated, "timer_started");
    await service.terminateRun(namespaceId, terminated, "the order was withdrawn");
    await waitsIdle(pool, parent, "child_started");
    const children = await pool.query<{ id: string }>(
      "select id from workflow_runs where parent_run_id = $1",
      [parent],
    );
    const child = children.rows[0]?.id ?? "";
    await waitsIdle(pool, child, "step_completed");
    await hasEvent(pool, retrying, "step_attempt_failed");
    await waitsIdle(pool, unpaid, "step_completed");
    const added = await service.updateRun(namespaceId, tallying, TALLY_UPDATE, 1);
    await waitsIdle(pool, tallying, "update_completed");
    await engine.stop();
    expect(errors).toEqual([]);

    const crashing = createSeverablePool(pool);
    const crashed = boot(crashing.pool, () => undefined);
    const exporting = await start(UPGRADE_WORKFLOW_TYPES.exporter, "exporting");
    await waitFor(
      pool,
      "the export to report its progress",
      "select exists (select 1 from step_heartbeats where run_id = $1) as ok",
      [exporting],
    );
    crashing.sever();
    await crashed.stop();

    const queued = await start(UPGRADE_WORKFLOW_TYPES.simple, "queued");
    const debounced = await service.requestStart(namespaceId, {
      workflowType: UPGRADE_WORKFLOW_TYPES.simple,
      input: { order: "debounced" },
      debounce: { key: "debounced", windowMs: UPGRADE_WAIT_MS },
    });
    if (!("pending" in debounced)) {
      throw new Error("the debounced start did not stay pending");
    }

    const sequences = await pool.query<{ sequencename: string; last_value: string | null }>(
      `select sequencename, last_value from pg_sequences
       where schemaname = current_schema() order by sequencename`,
    );
    const fixture = {
      recordedWith: "0.2.0",
      recordedAt: new Date().toISOString(),
      migrations: applied,
      migrationChecksums: await migrationChecksums(),
      apiKey: FIXTURE_KEY,
      namespaceId,
      runs: {
        completed,
        terminated,
        waiting,
        sleeping,
        parent,
        child,
        retrying,
        unpaid,
        tallying,
        exporting,
        queued,
      },
      debouncedRunId: debounced.pending.runId,
      firstUpdate: added,
      stepCalls: Object.fromEntries(calls),
      sequences: sequences.rows,
      rows: await dumpRows(pool),
    };
    await writeFile(out, `${JSON.stringify(fixture, null, 2)}\n`);
    expect(applied.length).toBeGreaterThan(0);

    await pool.end();
    await admin.query(`drop schema if exists ${SCHEMA} cascade`);
    await admin.end();
  }, 120_000);
});
