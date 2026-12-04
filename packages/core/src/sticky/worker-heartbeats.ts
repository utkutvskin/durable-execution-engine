import type { Pool } from "pg";
import type { ClockSource } from "../workflow/sources.ts";

/**
 * A worker whose heartbeat expired, and how many sticky claims it held that
 * were released with it.
 */
export interface ReleasedWorkerClaims {
  readonly workerId: string;
  readonly releasedClaims: number;
}

/**
 * The liveness record of the workers that claim runs. A worker that beats
 * keeps its sticky claims; once its heartbeat is older than the time to live
 * of its last beat, `releaseExpired` drops the heartbeat and every claim of
 * that worker, so a crashed worker does not hold its runs until each claim's
 * own sticky timeout passes. A worker that never beat is not tracked, and its
 * claims expire on their own.
 */
export interface WorkerHeartbeats {
  /** Records that `workerId` is alive for the next `ttlMs` milliseconds. */
  beat(workerId: string, ttlMs: number): Promise<void>;
  /** Removes the heartbeat of `workerId`, for a worker that stops on purpose. */
  forget(workerId: string): Promise<void>;
  /**
   * Drops every expired heartbeat and the sticky claims of its worker, in one
   * statement. Resolves with one entry per worker, in worker id order.
   */
  releaseExpired(): Promise<ReleasedWorkerClaims[]>;
}

/**
 * Options for `createWorkerHeartbeats`. Without `clock`, beats and expiry
 * use the database's time; a `clock` replaces it in both, so it must be the
 * same clock for every caller on the same tables.
 */
export interface WorkerHeartbeatsOptions {
  readonly clock?: ClockSource;
}

const DB_NOW = "coalesce($1::timestamptz, now())";

/**
 * Creates the `WorkerHeartbeats` over `pool`.
 */
export function createWorkerHeartbeats(
  pool: Pool,
  options: WorkerHeartbeatsOptions = {},
): WorkerHeartbeats {
  const instant = (): Date | null => options.clock?.now() ?? null;

  return {
    async beat(workerId: string, ttlMs: number): Promise<void> {
      if (!Number.isInteger(ttlMs) || ttlMs < 1) {
        throw new RangeError(`ttlMs must be a positive integer, got ${String(ttlMs)}`);
      }
      await pool.query(
        `insert into worker_heartbeats (worker_id, beat_at, expires_at)
         values ($2, ${DB_NOW}, ${DB_NOW} + $3::integer * interval '1 millisecond')
         on conflict (worker_id) do update
           set beat_at = excluded.beat_at, expires_at = excluded.expires_at`,
        [instant(), workerId, ttlMs],
      );
    },

    async forget(workerId: string): Promise<void> {
      await pool.query("delete from worker_heartbeats where worker_id = $1", [workerId]);
    },

    async releaseExpired(): Promise<ReleasedWorkerClaims[]> {
      const result = await pool.query<{ worker_id: string; released: string }>(
        `with dead as (
           delete from worker_heartbeats where expires_at <= ${DB_NOW}
           returning worker_id
         ),
         released as (
           delete from run_stickiness sticky using dead
           where sticky.worker_id = dead.worker_id
           returning sticky.worker_id
         )
         select dead.worker_id,
                (select count(*) from released where released.worker_id = dead.worker_id) as released
         from dead
         order by dead.worker_id`,
        [instant()],
      );
      return result.rows.map((row) => ({
        workerId: row.worker_id,
        releasedClaims: Number(row.released),
      }));
    },
  };
}
