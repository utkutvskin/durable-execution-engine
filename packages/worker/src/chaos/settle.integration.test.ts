import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChaosWorld, settleOver, type ChaosWorld } from "./world.ts";

describe("settleOver", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  async function insertRun(): Promise<string> {
    const run = await world.database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'chain') returning id",
      [world.namespaceId],
    );
    return run.rows[0]?.id ?? "";
  }

  async function statusOf(runId: string): Promise<string | undefined> {
    const row = await world.database.pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return row.rows[0]?.status;
  }

  it.fails(
    "does not settle while a run hands over to a successor it has not read yet",
    async () => {
      const head = await insertRun();
      let successor: string | undefined;
      const chain = async (): Promise<readonly string[]> => {
        const rows = await world.database.pool.query<{ id: string }>(
          "select id from workflow_runs where first_run_id = $1 order by chain_index",
          [head],
        );
        if (successor === undefined) {
          successor = await insertRun();
          await world.database.pool.query(
            `update workflow_runs set first_run_id = $1, continued_from_run_id = $1, chain_index = 1
           where id = $2`,
            [head, successor],
          );
          await world.database.pool.query(
            "update workflow_runs set status = 'CONTINUED_AS_NEW', closed_at = now() where id = $1",
            [head],
          );
        }
        return rows.rows.map((row) => row.id);
      };
      let stuckCalls = 0;
      const settled = await settleOver(world, chain, async () => {
        stuckCalls += 1;
        await world.database.pool.query(
          "update workflow_runs set status = 'COMPLETED', closed_at = now() where id = $1",
          [successor],
        );
      });
      expect(settled).toBe(true);
      expect(stuckCalls).toBeGreaterThan(0);
      expect(await statusOf(successor ?? "")).toBe("COMPLETED");
    },
  );
});
