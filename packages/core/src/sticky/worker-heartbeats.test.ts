import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createJanitor } from "../recovery/janitor.ts";
import { createStickyRouter } from "./sticky-router.ts";
import { createWorkerHeartbeats } from "./worker-heartbeats.ts";

describe("worker heartbeats", () => {
  let database: IsolatedSchema;
  let namespaceId: string;
  let now: Date;
  const clock = { now: () => now };

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    now = new Date("2026-12-04T10:00:00.000Z");
    await database.pool.query("truncate namespaces, worker_heartbeats cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  function advance(ms: number): void {
    now = new Date(now.getTime() + ms);
  }

  async function claimNewRun(workerId: string): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'approve') returning id",
      [namespaceId],
    );
    const runId = run.rows[0]?.id ?? "";
    await createStickyRouter(database.pool, { clock }).claim(runId, workerId, 60_000);
    return runId;
  }

  async function claimedBy(): Promise<string[]> {
    const result = await database.pool.query<{ worker_id: string }>(
      "select worker_id from run_stickiness order by worker_id",
    );
    return result.rows.map((row) => row.worker_id);
  }

  it("releases every claim of a worker whose heartbeat expired, and only those", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });
    await heartbeats.beat("worker-dead", 3_000);
    await heartbeats.beat("worker-live", 3_000);
    await claimNewRun("worker-dead");
    await claimNewRun("worker-dead");
    await claimNewRun("worker-live");
    advance(2_000);
    await heartbeats.beat("worker-live", 3_000);
    advance(1_000);

    expect(await heartbeats.releaseExpired()).toEqual([
      { workerId: "worker-dead", releasedClaims: 2 },
    ]);
    expect(await claimedBy()).toEqual(["worker-live"]);
  });

  it("keeps the claims of a worker until its heartbeat's time to live has passed", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });
    await heartbeats.beat("worker-a", 3_000);
    await claimNewRun("worker-a");
    advance(2_999);

    expect(await heartbeats.releaseExpired()).toEqual([]);
    expect(await claimedBy()).toEqual(["worker-a"]);
  });

  it("leaves the claims of a worker that never beat to their own sticky timeout", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });
    await claimNewRun("worker-silent");
    advance(30_000);

    expect(await heartbeats.releaseExpired()).toEqual([]);
    expect(await claimedBy()).toEqual(["worker-silent"]);
  });

  it("stops tracking a worker that forgets its heartbeat on a clean stop", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });
    await heartbeats.beat("worker-a", 3_000);
    await heartbeats.forget("worker-a");
    advance(10_000);

    expect(await heartbeats.releaseExpired()).toEqual([]);
    const rows = await database.pool.query("select 1 from worker_heartbeats");
    expect(rows.rowCount).toBe(0);
  });

  it("rejects a time to live that is not a positive whole number of milliseconds", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });

    await expect(heartbeats.beat("worker-a", 0)).rejects.toBeInstanceOf(RangeError);
    await expect(heartbeats.beat("worker-a", 1.5)).rejects.toBeInstanceOf(RangeError);
  });

  it("releases the claims of dead workers in every janitor sweep", async () => {
    const heartbeats = createWorkerHeartbeats(database.pool, { clock });
    await heartbeats.beat("worker-dead", 1_000);
    await claimNewRun("worker-dead");
    advance(1_000);

    const report = await createJanitor(database.pool, { clock }).sweep();

    expect(report.releasedClaims).toEqual([{ workerId: "worker-dead", releasedClaims: 1 }]);
    expect(await claimedBy()).toEqual([]);
  });
});
