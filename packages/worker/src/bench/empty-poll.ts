import { performance } from "node:perf_hooks";
import type { Pool } from "@dee/core";
import { createTaskQueue } from "@dee/core/internal";
import { summarizeLatencies } from "./stats.ts";

/**
 * Configuration of `measureEmptyPolls`. The queue gets `activeNamespaces`
 * namespaces whose only task becomes visible in an hour, so every poll comes
 * back empty, and idle namespaces are added until each of `namespaceCounts`
 * is reached. An idle namespace has a run and a completed step task in the
 * queue, as a namespace that used the queue once and went quiet would. Each count is measured over `polls` dequeues after `warmup` more.
 */
export interface EmptyPollOptions {
  readonly pool: Pool;
  readonly queueName: string;
  readonly namespaceCounts: readonly number[];
  readonly activeNamespaces?: number;
  readonly polls?: number;
  readonly warmup?: number;
}

/**
 * The cost of one empty poll at one namespace count: the wall time of a
 * whole `dequeue` call (its pause read and the dequeue statement), and the
 * shared buffers the dequeue statement touches under `EXPLAIN (ANALYZE,
 * BUFFERS)`, read on the second of two runs on one connection, so a plan the
 * session caches on its first run is not counted.
 */
export interface EmptyPollRow {
  readonly namespaces: number;
  readonly polls: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly buffers: number;
}

interface Statement {
  readonly text: string;
  readonly values: unknown[];
}

interface PlanRoot {
  readonly "Shared Hit Blocks": number;
  readonly "Shared Read Blocks": number;
}

function recordingPool(pool: Pool, statements: Statement[]): Pool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "query") {
        return Reflect.get(target, property, receiver) as unknown;
      }
      return (text: string, values: unknown[]) => {
        statements.push({ text, values });
        return target.query(text, values);
      };
    },
  });
}

async function addNamespaces(
  pool: Pool,
  queueName: string,
  prefix: string,
  count: number,
  active: boolean,
): Promise<void> {
  if (count <= 0) {
    return;
  }
  const tasks = active
    ? `insert into tasks (namespace_id, run_id, queue_name, task_type, visible_at)
       select namespace_id, id, $3, 'STEP_TASK', now() + interval '1 hour' from runs`
    : `insert into tasks (namespace_id, run_id, queue_name, task_type, state, lease_seq)
       select namespace_id, id, $3, 'STEP_TASK', 'COMPLETED', nextval('task_lease_seq')
       from runs`;
  await pool.query(
    `with created as (
       insert into namespaces (name)
       select $1 || '-' || gen_random_uuid() from generate_series(1, $2::int)
       returning id
     ),
     runs as (
       insert into workflow_runs (namespace_id, workflow_type)
       select id, 'empty-poll' from created
       returning id, namespace_id
     )
     ${tasks}`,
    [prefix, count, queueName],
  );
}

async function explainBuffers(pool: Pool, statement: Statement): Promise<number> {
  const client = await pool.connect();
  try {
    let buffers = 0;
    for (let pass = 0; pass < 2; pass += 1) {
      const plan = await client.query<{ "QUERY PLAN": [{ Plan: PlanRoot }] }>(
        `explain (analyze, buffers, format json) ${statement.text}`,
        statement.values,
      );
      const root = plan.rows[0]?.["QUERY PLAN"][0].Plan;
      buffers = (root?.["Shared Hit Blocks"] ?? 0) + (root?.["Shared Read Blocks"] ?? 0);
    }
    return buffers;
  } finally {
    client.release();
  }
}

/**
 * Vacuums `tasks` until the visibility map marks every page of it
 * all-visible, at most `attempts` times (default 100) with `pauseMs`
 * (default 100) between them, and resolves whether it got there. The lane
 * walk of the dequeue reads `tasks` through index-only scans, which visit
 * the heap for every page the map does not cover, and a vacuum cannot mark
 * a page while another session holds a snapshot older than its rows.
 */
export async function vacuumUntilAllVisible(
  pool: Pool,
  options: { readonly attempts?: number; readonly pauseMs?: number } = {},
): Promise<boolean> {
  const attempts = options.attempts ?? 100;
  const pauseMs = options.pauseMs ?? 100;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await pool.query("vacuum analyze tasks");
    const visibility = await pool.query<{ relpages: number; relallvisible: number }>(
      "select relpages, relallvisible from pg_class where oid = 'tasks'::regclass",
    );
    const row = visibility.rows[0];
    if (row !== undefined && row.relallvisible >= row.relpages) {
      return true;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
  }
  return false;
}

async function countNamespaces(pool: Pool): Promise<number> {
  const result = await pool.query<{ count: string }>("select count(*) from namespaces");
  return Number(result.rows[0]?.count ?? "0");
}

/**
 * Measures an empty poll of `queueName` at each of `namespaceCounts`, in
 * ascending order, growing one set of namespaces between them. Counts below
 * the namespaces already present are measured as they stand. The table is
 * vacuumed and analyzed before each count until every page is all-visible
 * (see `vacuumUntilAllVisible`), so every count starts from fresh
 * statistics and visibility.
 */
export async function measureEmptyPolls(options: EmptyPollOptions): Promise<EmptyPollRow[]> {
  const polls = options.polls ?? 200;
  const warmup = options.warmup ?? 20;
  const statements: Statement[] = [];
  const queue = createTaskQueue(recordingPool(options.pool, statements));
  await addNamespaces(
    options.pool,
    options.queueName,
    "empty-poll-active",
    options.activeNamespaces ?? 5,
    true,
  );
  const rows: EmptyPollRow[] = [];
  for (const target of [...options.namespaceCounts].sort((a, b) => a - b)) {
    const present = await countNamespaces(options.pool);
    await addNamespaces(
      options.pool,
      options.queueName,
      "empty-poll-idle",
      target - present,
      false,
    );
    await vacuumUntilAllVisible(options.pool);
    const samples: number[] = [];
    for (let index = 0; index < warmup + polls; index += 1) {
      statements.length = 0;
      const started = performance.now();
      const leased = await queue.dequeue({
        queueName: options.queueName,
        visibilityTimeoutMs: 1_000,
      });
      const elapsed = performance.now() - started;
      if (leased.length > 0) {
        throw new Error(`an empty poll leased ${String(leased.length)} tasks`);
      }
      if (index >= warmup) {
        samples.push(elapsed);
      }
    }
    const dequeue = statements.find((statement) => statement.text.startsWith("with lanes"));
    if (dequeue === undefined) {
      throw new Error("the dequeue statement was not recorded");
    }
    const root = await explainBuffers(options.pool, dequeue);
    const summary = summarizeLatencies(samples);
    rows.push({
      namespaces: await countNamespaces(options.pool),
      polls: summary.count,
      p50Ms: summary.p50Ms,
      p95Ms: summary.p95Ms,
      buffers: root,
    });
  }
  return rows;
}

/**
 * Renders `rows` as the Markdown table `docs/BENCHMARKS.md` uses.
 */
export function formatEmptyPollMarkdown(rows: readonly EmptyPollRow[]): string {
  const lines = [
    "| Namespaces | Polls | p50 (ms) | p95 (ms) | Buffers per dequeue |",
    "| ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `| ${String(row.namespaces)} | ${String(row.polls)} | ${row.p50Ms.toFixed(2)} | ${row.p95Ms.toFixed(2)} | ${String(row.buffers)} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}
