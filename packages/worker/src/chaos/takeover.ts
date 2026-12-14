import type { ChaosWorld } from "./world.ts";

/**
 * How `waitForTakeover` ended: `none-held` when there was no lease to take
 * over, `taken-over` once another worker leased one of the tasks, `deadline`
 * when neither happened in time.
 */
export type TakeoverOutcome = "none-held" | "taken-over" | "deadline";

/**
 * The tasks `workerId` holds leased right now.
 */
export async function heldLeases(world: ChaosWorld, workerId: string): Promise<string[]> {
  const held = await world.database.pool.query<{ id: string }>(
    "select id from tasks where state = 'LEASED' and leased_by = $1",
    [workerId],
  );
  return held.rows.map((row) => row.id);
}

/**
 * Waits until a worker other than `workerId` holds a lease on one of
 * `taskIds`, the tasks `workerId` held: the moment a stale ack from
 * `workerId` would land on a live lease. Gives up after `deadlineMs`.
 */
export async function waitForTakeover(
  world: ChaosWorld,
  workerId: string,
  taskIds: readonly string[],
  deadlineMs: number,
): Promise<TakeoverOutcome> {
  if (taskIds.length === 0) {
    return "none-held";
  }
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const taken = await world.database.pool.query<{ taken: boolean }>(
      `select exists (
         select 1 from tasks
         where id = any($1::uuid[]) and state = 'LEASED' and leased_by is distinct from $2
       ) as taken`,
      [[...taskIds], workerId],
    );
    if (taken.rows[0]?.taken === true) {
      return "taken-over";
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return "deadline";
}
