import type { Pool } from "pg";
import type { StepHeartbeat } from "./heartbeats.ts";

/**
 * What a step task needs to know before it runs an attempt: whether the
 * step already has a recorded result, the number of the attempt to run (one
 * past the last one the attempt log holds), the step's last heartbeat and
 * the run's stored `traceparent`.
 */
export interface StepStart {
  readonly recorded: boolean;
  readonly attempt: number;
  readonly heartbeat: StepHeartbeat | undefined;
  readonly traceparent: string | null;
}

interface StepStartRow {
  recorded: boolean;
  last_attempt: number;
  heartbeat_attempt: number | null;
  heartbeat_details: unknown;
  heartbeat_recorded_at: Date | null;
  traceparent: string | null;
}

/**
 * Reads everything a step task needs before an attempt in one statement,
 * through `read_step_start` (migration 0047): the four reads a delivery made
 * one by one before (the result check, the attempt log, the last heartbeat
 * and the run's trace context) are folded into it.
 */
export async function readStepStart(pool: Pool, runId: string, stepId: string): Promise<StepStart> {
  const result = await pool.query<StepStartRow>(
    `select recorded, last_attempt, heartbeat_attempt, heartbeat_details, heartbeat_recorded_at,
            traceparent
     from read_step_start($1, $2)`,
    [runId, stepId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`read_step_start returned no row for step ${stepId} of run ${runId}`);
  }
  return {
    recorded: row.recorded,
    attempt: row.last_attempt + 1,
    heartbeat:
      row.heartbeat_attempt === null || row.heartbeat_recorded_at === null
        ? undefined
        : {
            attempt: row.heartbeat_attempt,
            details: row.heartbeat_details,
            recordedAt: row.heartbeat_recorded_at,
          },
    traceparent: row.traceparent,
  };
}
