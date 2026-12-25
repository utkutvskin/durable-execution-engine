import { RunNotFoundError, type Pool } from "@dee/core";
import { compileVisibilityQuery, readRunConcurrency, type StoredEvent } from "@dee/core/internal";
import type { Operations } from "../operations.ts";
import type {
  RunDescription,
  ListRunsInput,
  RunPage,
  HistoryEntry,
  RunService,
} from "./contract.ts";
import {
  type RunRow,
  RUN_COLUMNS,
  toSummary,
  toDescription,
  findRun,
  findSuccessor,
} from "./run-rows.ts";
import { pageSize, parseSequenceCursor, encodeCursor, decodeCursor } from "./paging.ts";
import { runKey, namespaceKey, type ReadRouter } from "./read-router.ts";

interface CursorRow extends RunRow {
  started_cursor: string;
}

function toHistoryEntry(stored: StoredEvent): HistoryEntry {
  return {
    sequenceNumber: stored.sequenceNumber,
    createdAt: stored.createdAt.toISOString(),
    version: stored.version,
    event: stored.event,
  };
}

function listFilter(
  namespaceId: string,
  input: ListRunsInput,
): { readonly conditions: string[]; readonly values: unknown[] } {
  const conditions = ["namespace_id = $1"];
  const values: unknown[] = [namespaceId];
  if (input.status !== undefined) {
    values.push(input.status);
    conditions.push(`status = $${String(values.length)}`);
  }
  if (input.workflowType !== undefined) {
    values.push(input.workflowType);
    conditions.push(`workflow_type = $${String(values.length)}`);
  }
  if (input.startedAfter !== undefined) {
    values.push(input.startedAfter);
    conditions.push(`started_at >= $${String(values.length)}::timestamptz`);
  }
  if (input.startedBefore !== undefined) {
    values.push(input.startedBefore);
    conditions.push(`started_at < $${String(values.length)}::timestamptz`);
  }
  if (input.query !== undefined && input.query.trim().length > 0) {
    const compiled = compileVisibilityQuery(input.query, values.length + 1);
    values.push(...compiled.values);
    conditions.push(compiled.sql);
  }
  if (input.cursor !== undefined) {
    const { startedCursor, runId } = decodeCursor(input.cursor);
    values.push(startedCursor, runId);
    conditions.push(
      `(started_at, id) < ($${String(values.length - 1)}::timestamptz, $${String(values.length)}::uuid)`,
    );
  }
  return { conditions, values };
}

/**
 * Reading runs, their histories and the namespace. `pauses` gives the
 * pauses that hold back a run.
 */
export function createRunReads(
  pool: Pool,
  router: ReadRouter,
  pauses: Pick<Operations, "pausesOfRun">,
): Pick<
  RunService,
  "describeRun" | "listRuns" | "getHistory" | "readHistorySince" | "describeNamespace"
> {
  return {
    async describeRun(namespaceId: string, runId: string): Promise<RunDescription> {
      const { description, concurrency, continuedAsRunId } = await router.readThrough(
        runKey(runId),
        async ({ db }) => {
          const row = await findRun(db, namespaceId, runId);
          return row === undefined
            ? undefined
            : {
                description: toDescription(row),
                concurrency: await readRunConcurrency(db, runId),
                continuedAsRunId: await findSuccessor(db, row),
              };
        },
        () => new RunNotFoundError(runId),
      );
      const paused = await pauses.pausesOfRun(namespaceId, runId);
      return {
        ...description,
        ...(concurrency === undefined ? {} : { concurrency }),
        ...(paused.length === 0 ? {} : { paused }),
        ...(continuedAsRunId === undefined ? {} : { continuedAsRunId }),
      };
    },

    async listRuns(namespaceId: string, input: ListRunsInput): Promise<RunPage> {
      const { conditions, values } = listFilter(namespaceId, input);
      values.push(input.limit + 1);
      const lister = router.poolFor(namespaceKey(namespaceId));
      const result = await lister.query<CursorRow>(
        `select ${RUN_COLUMNS},
           to_char(started_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as started_cursor
         from workflow_runs
         where ${conditions.join(" and ")}
         order by started_at desc, id desc
         limit $${String(values.length)}`,
        values,
      );
      const page = result.rows.slice(0, input.limit);
      const last = page.at(-1);
      const hasMore = result.rows.length > input.limit;
      return {
        runs: page.map(toSummary),
        ...(hasMore && last !== undefined
          ? { nextCursor: encodeCursor(last.started_cursor, last.id) }
          : {}),
      };
    },

    async getHistory(namespaceId, runId, page) {
      const after = parseSequenceCursor(page?.cursor);
      const limit = pageSize(page);
      const events = await router.readThrough(
        runKey(runId),
        async ({ db, events: reader }) =>
          (await findRun(db, namespaceId, runId)) === undefined
            ? undefined
            : reader.read(runId, after, limit + 1),
        () => new RunNotFoundError(runId),
      );
      const shown = events.slice(0, limit);
      const last = shown.at(-1);
      return {
        events: shown.map(toHistoryEntry),
        ...(events.length > limit && last !== undefined
          ? { nextCursor: String(last.sequenceNumber) }
          : {}),
      };
    },

    async readHistorySince(namespaceId, runId, afterSequence) {
      const { run, events } = await router.readThrough(
        runKey(runId),
        async ({ db, events: reader }) => {
          const found = await findRun(db, namespaceId, runId);
          return found === undefined
            ? undefined
            : { run: found, events: await reader.read(runId, afterSequence) };
        },
        () => new RunNotFoundError(runId),
      );
      return {
        events: events.map(toHistoryEntry),
        status: run.status,
        closed: run.status !== "RUNNING",
      };
    },

    async describeNamespace(namespaceId) {
      const result = await pool.query<{ id: string; name: string }>(
        "select id, name from namespaces where id = $1",
        [namespaceId],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error(`namespace "${namespaceId}" does not exist`);
      }
      return { id: row.id, name: row.name };
    },
  };
}
