import { RunNotFoundError, type Pool, type SearchAttributes } from "@dee/core";
import type { RunSummary, RunDescription } from "./contract.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A `workflow_runs` row as the service reads it.
 */
export interface RunRow {
  id: string;
  workflow_type: string;
  status: string;
  input: unknown;
  result: unknown;
  error: { name: string; message: string } | null;
  started_at: Date;
  closed_at: Date | null;
  last_sequence_number: string;
  idempotency_key: string | null;
  search_attributes: SearchAttributes;
  memo: unknown;
}

/**
 * The columns of `RunRow`.
 */
export const RUN_COLUMNS = `id, workflow_type, status, input, result, error, started_at, closed_at,
  last_sequence_number, idempotency_key, search_attributes, memo`;

/**
 * Whether `value` has the form of a run, task or dead letter id.
 */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * The list entry of a run.
 */
export function toSummary(row: RunRow): RunSummary {
  return {
    runId: row.id,
    workflowType: row.workflow_type,
    status: row.status,
    startedAt: row.started_at.toISOString(),
    closedAt: row.closed_at === null ? null : row.closed_at.toISOString(),
    searchAttributes: row.search_attributes,
    memo: row.memo,
  };
}

/**
 * The description of a run, without its concurrency and pauses.
 */
export function toDescription(row: RunRow): RunDescription {
  return {
    ...toSummary(row),
    input: row.input,
    result: row.result,
    error: row.error,
    lastSequenceNumber: Number(row.last_sequence_number),
    idempotencyKey: row.idempotency_key,
  };
}

/**
 * Reads a run of the namespace, or undefined when it has none with this id.
 */
export async function findRun(
  db: Pool,
  namespaceId: string,
  runId: string,
): Promise<RunRow | undefined> {
  if (!isUuid(runId)) {
    return undefined;
  }
  const result = await db.query<RunRow>(
    `select ${RUN_COLUMNS} from workflow_runs where id = $1 and namespace_id = $2`,
    [runId, namespaceId],
  );
  return result.rows[0];
}

/**
 * The run that took over from `row`, or undefined when it did not continue as new.
 */
export async function findSuccessor(
  db: Pool,
  row: Pick<RunRow, "id" | "status">,
): Promise<string | undefined> {
  if (row.status !== "CONTINUED_AS_NEW") {
    return undefined;
  }
  const result = await db.query<{ id: string }>(
    `select next.id
     from workflow_runs run
     join workflow_runs next
       on next.first_run_id = run.first_run_id
      and next.chain_index = run.chain_index + 1
      and next.continued_from_run_id = run.id
     where run.id = $1`,
    [row.id],
  );
  return result.rows[0]?.id;
}

/**
 * Reads a run of the namespace; throws `RunNotFoundError` when it has none with this id.
 */
export async function readRun(pool: Pool, namespaceId: string, runId: string): Promise<RunRow> {
  const row = await findRun(pool, namespaceId, runId);
  if (row === undefined) {
    throw new RunNotFoundError(runId);
  }
  return row;
}

/**
 * Throws `RunNotFoundError` unless the run is one of the namespace.
 */
export async function assertOwned(pool: Pool, namespaceId: string, runId: string): Promise<void> {
  if (!isUuid(runId)) {
    throw new RunNotFoundError(runId);
  }
  const owned = await pool.query(
    "select 1 from workflow_runs where id = $1 and namespace_id = $2",
    [runId, namespaceId],
  );
  if (owned.rowCount !== 1) {
    throw new RunNotFoundError(runId);
  }
}
