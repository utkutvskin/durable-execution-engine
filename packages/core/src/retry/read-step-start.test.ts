import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";

interface StartRow {
  recorded: boolean;
  last_attempt: number;
  heartbeat_attempt: number | null;
  heartbeat_details: unknown;
  heartbeat_recorded_at: Date | null;
  traceparent: string | null;
}

describe("read_step_start", () => {
  let database: IsolatedSchema;
  let runId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("truncate namespaces cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    const run = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, traceparent)
       values ($1, 'flow', '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01') returning id`,
      [namespace.rows[0]?.id],
    );
    runId = run.rows[0]?.id ?? "";
  });

  async function readStart(stepId: string, forRun: string = runId): Promise<StartRow[]> {
    const result = await database.pool.query<StartRow>("select * from read_step_start($1, $2)", [
      forRun,
      stepId,
    ]);
    return result.rows;
  }

  it("returns one row with no result, no attempt and no heartbeat for a fresh step", async () => {
    expect(await readStart("charge")).toEqual([
      {
        recorded: false,
        last_attempt: 0,
        heartbeat_attempt: null,
        heartbeat_details: null,
        heartbeat_recorded_at: null,
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      },
    ]);
  });

  it("sees a recorded result of the step and not one of another step", async () => {
    await database.pool.query(
      "insert into step_results (run_id, step_id, attempt_key, result) values ($1, 'charge', 'attempt-1', '1')",
      [runId],
    );

    expect((await readStart("charge"))[0]?.recorded).toBe(true);
    expect((await readStart("ship"))[0]?.recorded).toBe(false);
  });

  it("returns the highest attempt the attempt log holds for the step", async () => {
    for (const attempt of [1, 3, 2]) {
      await database.pool.query(
        "insert into step_attempts (run_id, step_id, attempt, error) values ($1, 'charge', $2, '{}')",
        [runId, attempt],
      );
    }
    await database.pool.query(
      "insert into step_attempts (run_id, step_id, attempt, error) values ($1, 'ship', 7, '{}')",
      [runId],
    );

    expect((await readStart("charge"))[0]?.last_attempt).toBe(3);
  });

  it("returns the last heartbeat of the step with its details", async () => {
    const at = new Date("2026-12-16T09:00:00.000Z");
    await database.pool.query(
      `insert into step_heartbeats (run_id, step_id, attempt, details, recorded_at)
       values ($1, 'charge', 2, '{"offset":40}', $2)`,
      [runId, at],
    );

    const [row] = await readStart("charge");

    expect(row?.heartbeat_attempt).toBe(2);
    expect(row?.heartbeat_details).toEqual({ offset: 40 });
    expect(row?.heartbeat_recorded_at?.toISOString()).toBe(at.toISOString());
  });

  it("returns one empty row for a run that does not exist", async () => {
    expect(await readStart("charge", "00000000-0000-0000-0000-000000000000")).toEqual([
      {
        recorded: false,
        last_attempt: 0,
        heartbeat_attempt: null,
        heartbeat_details: null,
        heartbeat_recorded_at: null,
        traceparent: null,
      },
    ]);
  });
});
