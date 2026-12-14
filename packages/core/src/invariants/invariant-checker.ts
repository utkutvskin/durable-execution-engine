import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { readSnapshotOnClient } from "../compaction/snapshot.ts";
import type { EventStore } from "../event-store/event-store.ts";
import { createInitialProjection, foldRunEvents, type RunProjection } from "../run/projection.ts";
import { isTerminalState } from "../run/state-machine.ts";

/**
 * The names of the invariants `createInvariantChecker` evaluates.
 */
export const INVARIANT_NAMES = [
  "run-terminal-or-advancing",
  "task-not-lost",
  "step-result-written-once",
  "step-result-scheduled",
  "projection-consistent",
  "timer-fired-once",
  "closed-run-timers-settled",
  "concurrency-limit-held",
  "child-result-delivered-once",
  "update-completed-once",
  "event-delivered-once",
  "chain-continued-once",
  "reset-cut-respected",
] as const;

/**
 * One of the values of `INVARIANT_NAMES`.
 */
export type InvariantName = (typeof INVARIANT_NAMES)[number];

/**
 * One broken invariant. `runId` and `taskId` name the offending rows when
 * there are any; `detail` says what is wrong in a sentence.
 */
export interface InvariantViolation {
  readonly invariant: InvariantName;
  readonly runId: string | null;
  readonly taskId: string | null;
  readonly detail: string;
}

/**
 * The outcome of one `InvariantChecker.check`: how many runs and tasks were
 * examined, how many open runs only wait for something outside the engine
 * (`waitingRuns`) and every violation found. An empty `violations` list means every
 * invariant held for the examined rows.
 */
export interface InvariantReport {
  readonly runsChecked: number;
  readonly tasksChecked: number;
  readonly waitingRuns: number;
  readonly violations: readonly InvariantViolation[];
}

/**
 * Narrows `InvariantChecker.check`. `runIds` limits it to those runs (default
 * every run in the database). `expectedTaskIds` are tasks the caller enqueued
 * and knows must still exist, which is how a task that vanished without a
 * trace is caught. `at` is the instant step leases are judged at (default
 * the database's time), for a workload that runs on a fake clock.
 */
export interface InvariantCheckOptions {
  readonly runIds?: readonly string[];
  readonly expectedTaskIds?: readonly string[];
  readonly at?: Date;
}

/**
 * Evaluates the engine's safety invariants against the database.
 *
 * - `run-terminal-or-advancing`: a `RUNNING` run has an open task, a pending
 *   timer, an open dead letter or a running child, or it carries the waiting
 *   marker of a decision (`waiting_on`), which is a run that waits for a
 *   signal or a child and is reported in `waitingRuns` instead of as a
 *   violation. A run with none of these can never move again.
 * - `task-not-lost`: a `LEASED` task carries a lease token, every expected
 *   task is still in `tasks` or was retired to `task_history`, and a
 *   `COMPLETED` step task, retired or not, left its step an outcome, a failed
 *   attempt or a dead letter.
 * - `step-result-written-once`: a step has at most one terminal event and one
 *   `step_results` row, and every row has its event.
 * - `step-result-scheduled`: every `step_completed`, `step_failed` and
 *   `step_attempt_failed` event follows a `step_scheduled` event of the same
 *   step in its run's history, so no step ran that the history never asked
 *   for.
 * - `projection-consistent`: the run row equals the fold of the event log up
 *   to the row's own sequence number, never runs ahead of the log, and is
 *   terminal whenever the log is.
 * - `timer-fired-once`: a timer has at most one `timer_fired` event, a fired
 *   timer has its event and no timer fired before it was due.
 * - `closed-run-timers-settled`: a run that is no longer `RUNNING` keeps no
 *   `PENDING` timer, since closing a run cancels its timers in the same
 *   transaction (ADR-0072).
 * - `concurrency-limit-held`: the slot history of a concurrency key never
 *   has more runs (or step executions) holding a slot at once than the
 *   limit of the one that acquired last, a leased task of a run with a
 *   workflow key belongs to a run holding a slot, and a live step lease with
 *   a step key holds a step slot.
 * - `child-result-delivered-once`: a parent records at most one outcome per
 *   child, only for a child it started, and a child that closed while its
 *   parent is still `RUNNING` left the parent its outcome.
 * - `update-completed-once`: an update is accepted at most once and
 *   completed at most once, and only after it was accepted.
 * - `event-delivered-once`: a wait receives at most one external event, an
 *   event reaches a run at most once, only a wait the run started receives
 *   one, and a wait marked as delivered has its `event_received` event for
 *   the event it names.
 * - `chain-continued-once`: a run is continued by at most one run, a
 *   `CONTINUED_AS_NEW` run has its successor, and a chain has at most one
 *   `RUNNING` run.
 * - `reset-cut-respected`: a run created by a reset or fork starts with the
 *   events of its source up to the cut, and a step that finished before the
 *   cut is neither scheduled again nor given a task.
 */
export interface InvariantChecker {
  check(options?: InvariantCheckOptions): Promise<InvariantReport>;
}

interface RunRow {
  id: string;
  status: string;
  input: unknown;
  result: unknown;
  error: { name: string; message: string } | null;
  closed_at: Date | null;
  last_sequence_number: string;
}

function violation(
  invariant: InvariantName,
  detail: string,
  runId: string | null = null,
  taskId: string | null = null,
): InvariantViolation {
  return { invariant, runId, taskId, detail };
}

function describeProjectionDifference(
  row: RunRow,
  expected: RunProjection,
  rowSequence: number,
): string | undefined {
  if (row.status !== expected.state) {
    return `row status ${row.status} but the log up to ${String(rowSequence)} gives ${expected.state}`;
  }
  if (!isDeepStrictEqual(row.result, expected.result)) {
    return `row result differs from the log up to ${String(rowSequence)}`;
  }
  if (!isDeepStrictEqual(row.error, expected.error)) {
    return `row error differs from the log up to ${String(rowSequence)}`;
  }
  if (rowSequence > 0 && !isDeepStrictEqual(row.input, expected.input)) {
    return `row input differs from the log up to ${String(rowSequence)}`;
  }
  if ((row.closed_at === null) !== (expected.closedAt === null)) {
    return `row closed_at is ${row.closed_at === null ? "empty" : "set"} but the log says ${expected.closedAt === null ? "open" : "closed"}`;
  }
  return undefined;
}

/**
 * Creates an `InvariantChecker` over `pool` that reads run histories through
 * `store`. Checking only reads: it takes no locks and changes no row, so it
 * can run against a live system, but a run that is mid-write may then show a
 * transient violation. Run it once the workload has settled.
 */
export function createInvariantChecker(pool: Pool, store: EventStore): InvariantChecker {
  function scope(options: InvariantCheckOptions): string[] | null {
    return options.runIds === undefined ? null : [...options.runIds];
  }

  async function stalledRuns(runIds: string[] | null): Promise<InvariantViolation[]> {
    const result = await pool.query<{ id: string }>(
      `select r.id from workflow_runs r
       where r.status = 'RUNNING' and ($1::uuid[] is null or r.id = any($1::uuid[]))
         and r.waiting_on is null
         and not exists (
           select 1 from tasks t
           where t.run_id = r.id and t.state in ('PENDING', 'LEASED', 'QUARANTINED'))
         and not exists (select 1 from timers m where m.run_id = r.id and m.state = 'PENDING')
         and not exists (
           select 1 from dead_letters d where d.run_id = r.id and d.requeued_at is null)
         and not exists (
           select 1 from workflow_runs c where c.parent_run_id = r.id and c.status = 'RUNNING')
       order by r.id`,
      [runIds],
    );
    return result.rows.map((row) =>
      violation(
        "run-terminal-or-advancing",
        "run is RUNNING but has no open task, pending timer, open dead letter or running child",
        row.id,
      ),
    );
  }

  async function waitingRuns(runIds: string[] | null): Promise<number> {
    const result = await pool.query<{ waiting: string }>(
      `select count(*) as waiting from workflow_runs r
       where r.status = 'RUNNING' and r.waiting_on is not null
         and ($1::uuid[] is null or r.id = any($1::uuid[]))
         and not exists (
           select 1 from tasks t
           where t.run_id = r.id and t.state in ('PENDING', 'LEASED', 'QUARANTINED'))
         and not exists (select 1 from timers m where m.run_id = r.id and m.state = 'PENDING')
         and not exists (
           select 1 from dead_letters d where d.run_id = r.id and d.requeued_at is null)`,
      [runIds],
    );
    return Number(result.rows[0]?.waiting);
  }

  async function lostTasks(
    runIds: string[] | null,
    expectedTaskIds: readonly string[],
  ): Promise<{ violations: InvariantViolation[]; tasksChecked: number }> {
    const violations: InvariantViolation[] = [];
    const unleased = await pool.query<{ id: string; run_id: string }>(
      `select id, run_id from tasks
       where state = 'LEASED' and lease_token is null
         and ($1::uuid[] is null or run_id = any($1::uuid[]))`,
      [runIds],
    );
    for (const row of unleased.rows) {
      violations.push(
        violation("task-not-lost", "task is LEASED without a lease token", row.run_id, row.id),
      );
    }
    const unrecorded = await pool.query<{ id: string; run_id: string; step_id: string }>(
      `select t.id, t.run_id, t.payload->>'stepId' as step_id
       from all_tasks t join workflow_runs r on r.id = t.run_id
       where t.task_type = 'STEP_TASK' and t.state = 'COMPLETED' and t.payload ? 'stepId'
         and r.status in ('RUNNING', 'COMPLETED')
         and ($1::uuid[] is null or t.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots s where s.run_id = t.run_id)
         and not exists (
           select 1 from run_events e
           where e.run_id = t.run_id and e.payload->>'stepId' = t.payload->>'stepId'
             and e.event_type in ('step_completed', 'step_failed', 'step_attempt_failed'))
         and not exists (
           select 1 from dead_letters d
           where d.run_id = t.run_id and d.step_id = t.payload->>'stepId')`,
      [runIds],
    );
    for (const row of unrecorded.rows) {
      violations.push(
        violation(
          "task-not-lost",
          `step task for "${row.step_id}" was acked but the step has no outcome, failed attempt or dead letter`,
          row.run_id,
          row.id,
        ),
      );
    }
    let tasksChecked = 0;
    if (expectedTaskIds.length > 0) {
      const present = await pool.query<{ id: string }>(
        "select id from all_tasks where id = any($1::uuid[])",
        [[...expectedTaskIds]],
      );
      const found = new Set(present.rows.map((row) => row.id));
      tasksChecked = found.size;
      for (const taskId of expectedTaskIds) {
        if (!found.has(taskId)) {
          violations.push(violation("task-not-lost", "task no longer exists", null, taskId));
        }
      }
    }
    return { violations, tasksChecked };
  }

  async function duplicateSteps(runIds: string[] | null): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const events = await pool.query<{ run_id: string; step_id: string; copies: string }>(
      `select run_id, payload->>'stepId' as step_id, count(*) as copies
       from run_events
       where event_type in ('step_completed', 'step_failed')
         and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'stepId' having count(*) > 1`,
      [runIds],
    );
    for (const row of events.rows) {
      violations.push(
        violation(
          "step-result-written-once",
          `step "${row.step_id}" has ${row.copies} terminal events`,
          row.run_id,
        ),
      );
    }
    const results = await pool.query<{ run_id: string; step_id: string; copies: string }>(
      `select run_id, step_id, count(*) as copies from step_results
       where $1::uuid[] is null or run_id = any($1::uuid[])
       group by run_id, step_id having count(*) > 1`,
      [runIds],
    );
    for (const row of results.rows) {
      violations.push(
        violation(
          "step-result-written-once",
          `step "${row.step_id}" has ${row.copies} stored results`,
          row.run_id,
        ),
      );
    }
    const orphaned = await pool.query<{ run_id: string; step_id: string }>(
      `select distinct s.run_id, s.step_id from step_results s
       where ($1::uuid[] is null or s.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = s.run_id)
         and not exists (
           select 1 from run_events e
           where e.run_id = s.run_id and e.payload->>'stepId' = s.step_id
             and e.event_type in ('step_completed', 'step_failed'))`,
      [runIds],
    );
    for (const row of orphaned.rows) {
      violations.push(
        violation(
          "step-result-written-once",
          `step "${row.step_id}" has a stored result but no terminal event`,
          row.run_id,
        ),
      );
    }
    return violations;
  }

  async function unscheduledSteps(runIds: string[] | null): Promise<InvariantViolation[]> {
    const result = await pool.query<{ run_id: string; step_id: string; event_type: string }>(
      `select distinct e.run_id, e.payload->>'stepId' as step_id, e.event_type
       from run_events e
       where e.event_type in ('step_completed', 'step_failed', 'step_attempt_failed')
         and ($1::uuid[] is null or e.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = e.run_id)
         and not exists (
           select 1 from run_events s
           where s.run_id = e.run_id and s.event_type = 'step_scheduled'
             and s.payload->>'stepId' = e.payload->>'stepId'
             and s.sequence_number < e.sequence_number)
       order by e.run_id, step_id, e.event_type`,
      [runIds],
    );
    return result.rows.map((row) =>
      violation(
        "step-result-scheduled",
        `step "${row.step_id}" has a ${row.event_type} event without an earlier step_scheduled`,
        row.run_id,
      ),
    );
  }

  async function timerViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const duplicated = await pool.query<{ run_id: string; timer_id: string; copies: string }>(
      `select run_id, payload->>'timerId' as timer_id, count(*) as copies
       from run_events
       where event_type = 'timer_fired' and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'timerId' having count(*) > 1`,
      [runIds],
    );
    for (const row of duplicated.rows) {
      violations.push(
        violation(
          "timer-fired-once",
          `timer "${row.timer_id}" has ${row.copies} timer_fired events`,
          row.run_id,
        ),
      );
    }
    const unannounced = await pool.query<{ run_id: string; timer_id: string }>(
      `select t.run_id, t.timer_id from timers t
       where t.state = 'FIRED' and ($1::uuid[] is null or t.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = t.run_id)
         and not exists (
           select 1 from run_events e
           where e.run_id = t.run_id and e.event_type = 'timer_fired'
             and e.payload->>'timerId' = t.timer_id)`,
      [runIds],
    );
    for (const row of unannounced.rows) {
      violations.push(
        violation(
          "timer-fired-once",
          `timer "${row.timer_id}" is marked fired but has no timer_fired event`,
          row.run_id,
        ),
      );
    }
    const early = await pool.query<{ run_id: string; timer_id: string }>(
      `select run_id, timer_id from timers
       where state = 'FIRED' and fired_at < fire_at
         and ($1::uuid[] is null or run_id = any($1::uuid[]))`,
      [runIds],
    );
    for (const row of early.rows) {
      violations.push(
        violation(
          "timer-fired-once",
          `timer "${row.timer_id}" fired before it was due`,
          row.run_id,
        ),
      );
    }
    const pendingAfterClose = await pool.query<{
      run_id: string;
      timer_id: string;
      status: string;
    }>(
      `select t.run_id, t.timer_id, r.status from timers t
       join workflow_runs r on r.id = t.run_id
       where t.state = 'PENDING' and r.status <> 'RUNNING'
         and ($1::uuid[] is null or t.run_id = any($1::uuid[]))
       order by t.run_id, t.timer_id`,
      [runIds],
    );
    for (const row of pendingAfterClose.rows) {
      violations.push(
        violation(
          "closed-run-timers-settled",
          `timer "${row.timer_id}" is still pending on a ${row.status} run`,
          row.run_id,
        ),
      );
    }
    return violations;
  }

  async function inconsistentProjections(
    runIds: string[] | null,
  ): Promise<{ violations: InvariantViolation[]; runsChecked: number }> {
    const runs = await pool.query<RunRow>(
      `select id, status, input, result, error, closed_at, last_sequence_number
       from workflow_runs where $1::uuid[] is null or id = any($1::uuid[]) order by id`,
      [runIds],
    );
    const violations: InvariantViolation[] = [];
    const client = await pool.connect();
    let broken = false;
    try {
      for (const row of runs.rows) {
        const snapshot = await readSnapshotOnClient(client, row.id);
        const base = snapshot?.projection ?? createInitialProjection();
        const rowSequence = Number(row.last_sequence_number);
        const events = await store.read(row.id, base.lastSequenceNumber);
        const logEnd = events.at(-1)?.sequenceNumber ?? base.lastSequenceNumber;
        if (rowSequence > logEnd) {
          violations.push(
            violation(
              "projection-consistent",
              `row is at sequence ${String(rowSequence)} but the log ends at ${String(logEnd)}`,
              row.id,
            ),
          );
          continue;
        }
        if (rowSequence < base.lastSequenceNumber) {
          violations.push(
            violation(
              "projection-consistent",
              `row is at sequence ${String(rowSequence)}, before its snapshot at ${String(base.lastSequenceNumber)}`,
              row.id,
            ),
          );
          continue;
        }
        try {
          const upToRow = foldRunEvents(
            events.filter((stored) => stored.sequenceNumber <= rowSequence),
            base,
          );
          const difference = describeProjectionDifference(row, upToRow, rowSequence);
          if (difference !== undefined) {
            violations.push(violation("projection-consistent", difference, row.id));
          }
          const full = foldRunEvents(events, base);
          if (isTerminalState(full.state) && !isTerminalState(upToRow.state)) {
            violations.push(
              violation(
                "projection-consistent",
                `the log closed the run as ${full.state} but the row is still ${upToRow.state}`,
                row.id,
              ),
            );
          }
        } catch (error) {
          violations.push(
            violation(
              "projection-consistent",
              `the log is not a valid history: ${error instanceof Error ? error.message : String(error)}`,
              row.id,
            ),
          );
        }
      }
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      client.release(broken);
    }
    return { violations, runsChecked: runs.rows.length };
  }

  async function concurrencyViolations(
    runIds: string[] | null,
    at: Date | null,
  ): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const crowded = await pool.query<{
      run_id: string;
      task_id: string | null;
      scope: string;
      concurrency_key: string;
      slot_limit: number;
      holders: string;
    }>(
      `select h.run_id, h.task_id, h.scope, h.concurrency_key, h.slot_limit,
              count(distinct case when h.scope = 'run' then o.run_id::text
                                  else o.task_id::text end) as holders
       from concurrency_slot_history h
       join concurrency_slot_history o on o.namespace_id = h.namespace_id
         and o.scope = h.scope and o.concurrency_key = h.concurrency_key
         and o.acquired_seq <= h.acquired_seq
         and (o.released_seq is null or o.released_seq > h.acquired_seq)
       where $1::uuid[] is null or h.run_id = any($1::uuid[])
       group by h.id, h.run_id, h.task_id, h.scope, h.concurrency_key, h.slot_limit
       having count(distinct case when h.scope = 'run' then o.run_id::text
                                  else o.task_id::text end) > h.slot_limit
       order by h.id`,
      [runIds],
    );
    for (const row of crowded.rows) {
      violations.push(
        violation(
          "concurrency-limit-held",
          `${row.holders} ${row.scope === "run" ? "runs" : "steps"} held a slot of key "${row.concurrency_key}" at once, over its limit of ${String(row.slot_limit)}`,
          row.run_id,
          row.task_id,
        ),
      );
    }
    const unslotted = await pool.query<{ id: string; run_id: string; scope: string; key: string }>(
      `select tasks.id, tasks.run_id, 'run' as scope, tasks.concurrency_key as key from tasks
       where tasks.state = 'LEASED' and tasks.concurrency_key is not null
         and ($1::uuid[] is null or tasks.run_id = any($1::uuid[]))
         and not exists (
           select 1 from concurrency_slots held
           where held.scope = 'run' and held.run_id = tasks.run_id
         )
       union all
       select tasks.id, tasks.run_id, 'step', tasks.step_concurrency_key from tasks
       where tasks.state = 'LEASED' and tasks.step_concurrency_key is not null
         and greatest(tasks.visible_at, coalesce(tasks.lease_extended_until, tasks.visible_at))
             > coalesce($2::timestamptz, now())
         and ($1::uuid[] is null or tasks.run_id = any($1::uuid[]))
         and not exists (
           select 1 from concurrency_slots held
           where held.scope = 'step' and held.lease_token = tasks.lease_token
         )
       order by id`,
      [runIds, at],
    );
    for (const row of unslotted.rows) {
      violations.push(
        violation(
          "concurrency-limit-held",
          `a leased task of ${row.scope === "run" ? "workflow" : "step"} key "${row.key}" holds no slot`,
          row.run_id,
          row.id,
        ),
      );
    }
    return violations;
  }

  async function childViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const duplicated = await pool.query<{ run_id: string; child_id: string; copies: string }>(
      `select run_id, payload->>'childId' as child_id, count(*) as copies
       from run_events
       where event_type in ('child_completed', 'child_failed')
         and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'childId' having count(*) > 1
       order by run_id, child_id`,
      [runIds],
    );
    for (const row of duplicated.rows) {
      violations.push(
        violation(
          "child-result-delivered-once",
          `child "${row.child_id}" reached its parent ${row.copies} times`,
          row.run_id,
        ),
      );
    }
    const unstarted = await pool.query<{ run_id: string; child_id: string }>(
      `select e.run_id, e.payload->>'childId' as child_id from run_events e
       where e.event_type in ('child_completed', 'child_failed')
         and ($1::uuid[] is null or e.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = e.run_id)
         and not exists (
           select 1 from run_events s
           where s.run_id = e.run_id and s.event_type = 'child_started'
             and s.payload->>'childId' = e.payload->>'childId'
             and s.sequence_number < e.sequence_number)
       order by e.run_id, child_id`,
      [runIds],
    );
    for (const row of unstarted.rows) {
      violations.push(
        violation(
          "child-result-delivered-once",
          `the parent recorded an outcome for child "${row.child_id}" it never started`,
          row.run_id,
        ),
      );
    }
    const undelivered = await pool.query<{
      parent_id: string;
      child_run_id: string;
      child_id: string;
      status: string;
    }>(
      `select parent.id as parent_id, child.id as child_run_id, child.status,
              coalesce(child.parent_child_id, head.parent_child_id) as child_id
       from workflow_runs child
       join workflow_runs head on head.id = child.first_run_id
       join workflow_runs parent on parent.id = child.parent_run_id
       where child.status not in ('RUNNING', 'CONTINUED_AS_NEW')
         and coalesce(child.parent_child_id, head.parent_child_id) is not null
         and parent.status = 'RUNNING'
         and ($1::uuid[] is null or parent.id = any($1::uuid[]) or child.id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = parent.id)
         and not exists (
           select 1 from run_events e
           where e.run_id = parent.id and e.event_type in ('child_completed', 'child_failed')
             and e.payload->>'childId' = coalesce(child.parent_child_id, head.parent_child_id))
       order by parent.id, child.id`,
      [runIds],
    );
    for (const row of undelivered.rows) {
      violations.push(
        violation(
          "child-result-delivered-once",
          `child "${row.child_id}" (run ${row.child_run_id}) closed as ${row.status} but its running parent never received its outcome`,
          row.parent_id,
        ),
      );
    }
    return violations;
  }

  async function updateViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const duplicated = await pool.query<{
      run_id: string;
      update_id: string;
      event_type: string;
      copies: string;
    }>(
      `select run_id, payload->>'updateId' as update_id, event_type, count(*) as copies
       from run_events
       where event_type in ('update_accepted', 'update_completed')
         and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'updateId', event_type having count(*) > 1
       order by run_id, update_id, event_type`,
      [runIds],
    );
    for (const row of duplicated.rows) {
      violations.push(
        violation(
          "update-completed-once",
          `update "${row.update_id}" has ${row.copies} ${row.event_type} events`,
          row.run_id,
        ),
      );
    }
    const unaccepted = await pool.query<{ run_id: string; update_id: string }>(
      `select e.run_id, e.payload->>'updateId' as update_id from run_events e
       where e.event_type = 'update_completed'
         and ($1::uuid[] is null or e.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = e.run_id)
         and not exists (
           select 1 from run_events a
           where a.run_id = e.run_id and a.event_type = 'update_accepted'
             and a.payload->>'updateId' = e.payload->>'updateId'
             and a.sequence_number < e.sequence_number)
       order by e.run_id, update_id`,
      [runIds],
    );
    for (const row of unaccepted.rows) {
      violations.push(
        violation(
          "update-completed-once",
          `update "${row.update_id}" completed without being accepted first`,
          row.run_id,
        ),
      );
    }
    return violations;
  }

  async function eventViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const violations: InvariantViolation[] = [];
    const duplicated = await pool.query<{ run_id: string; detail: string }>(
      `select run_id, format('wait "%s" received %s events', payload->>'waitId', count(*)) as detail
       from run_events
       where event_type = 'event_received' and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'waitId' having count(*) > 1
       union all
       select run_id, format('event "%s" reached the run %s times', payload->>'eventId', count(*))
       from run_events
       where event_type = 'event_received' and ($1::uuid[] is null or run_id = any($1::uuid[]))
       group by run_id, payload->>'eventId' having count(*) > 1
       order by run_id, detail`,
      [runIds],
    );
    for (const row of duplicated.rows) {
      violations.push(violation("event-delivered-once", row.detail, row.run_id));
    }
    const unwaited = await pool.query<{ run_id: string; wait_id: string }>(
      `select e.run_id, e.payload->>'waitId' as wait_id from run_events e
       where e.event_type = 'event_received'
         and ($1::uuid[] is null or e.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = e.run_id)
         and not exists (
           select 1 from run_events s
           where s.run_id = e.run_id and s.event_type = 'event_wait_started'
             and s.payload->>'waitId' = e.payload->>'waitId'
             and s.sequence_number < e.sequence_number)
       order by e.run_id, wait_id`,
      [runIds],
    );
    for (const row of unwaited.rows) {
      violations.push(
        violation(
          "event-delivered-once",
          `wait "${row.wait_id}" received an event the run never waited for`,
          row.run_id,
        ),
      );
    }
    const unrecorded = await pool.query<{ run_id: string; wait_id: string }>(
      `select w.run_id, w.wait_id from event_waits w
       where w.delivered_at is not null
         and ($1::uuid[] is null or w.run_id = any($1::uuid[]))
         and not exists (select 1 from run_snapshots p where p.run_id = w.run_id)
         and not exists (
           select 1 from run_events e
           where e.run_id = w.run_id and e.event_type = 'event_received'
             and e.payload->>'waitId' = w.wait_id
             and (w.delivered_event_id is null
                  or e.payload->>'eventId' = w.delivered_event_id::text))
       order by w.run_id, w.wait_id`,
      [runIds],
    );
    for (const row of unrecorded.rows) {
      violations.push(
        violation(
          "event-delivered-once",
          `wait "${row.wait_id}" is marked delivered but has no event_received event for its event`,
          row.run_id,
        ),
      );
    }
    return violations;
  }

  async function chainViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const result = await pool.query<{ run_id: string; detail: string }>(
      `with scoped as (
         select id, first_run_id, status from workflow_runs
         where $1::uuid[] is null
            or first_run_id in (select first_run_id from workflow_runs where id = any($1::uuid[]))
       )
       select r.id as run_id, format('run was continued by %s runs', count(*)) as detail
       from scoped r join workflow_runs next on next.continued_from_run_id = r.id
       group by r.id having count(*) > 1
       union all
       select r.id, 'run is CONTINUED_AS_NEW but no run continues it'
       from scoped r
       where r.status = 'CONTINUED_AS_NEW'
         and not exists (select 1 from workflow_runs next where next.continued_from_run_id = r.id)
       union all
       select r.first_run_id, format('chain has %s RUNNING runs', count(*))
       from scoped r where r.status = 'RUNNING'
       group by r.first_run_id having count(*) > 1
       order by run_id, detail`,
      [runIds],
    );
    return result.rows.map((row) => violation("chain-continued-once", row.detail, row.run_id));
  }

  async function resetViolations(runIds: string[] | null): Promise<InvariantViolation[]> {
    const result = await pool.query<{ run_id: string; detail: string }>(
      `with resets as (
         select id, reset_from_run_id, reset_event_sequence from workflow_runs
         where reset_event_sequence is not null and ($1::uuid[] is null or id = any($1::uuid[]))
       ),
       finished as (
         select distinct r.id as run_id, e.payload->>'stepId' as step_id, r.reset_event_sequence
         from resets r join run_events e on e.run_id = r.id
         where e.sequence_number <= r.reset_event_sequence
           and e.event_type in ('step_completed', 'step_failed')
       )
       select r.id as run_id,
              format('copied event %s differs from the same event of the run it was copied from',
                     copy.sequence_number) as detail
       from resets r
       join run_events copy on copy.run_id = r.id
         and copy.sequence_number <= r.reset_event_sequence
       join run_events source on source.run_id = r.reset_from_run_id
         and source.sequence_number = copy.sequence_number
       where copy.sequence_number > 1
         and (copy.event_type <> source.event_type or copy.payload <> source.payload)
       union all
       select distinct f.run_id,
              format('step "%s" finished before the cut at %s and has a %s event after it',
                     f.step_id, f.reset_event_sequence, e.event_type)
       from finished f join run_events e on e.run_id = f.run_id
       where e.sequence_number > f.reset_event_sequence
         and e.event_type in ('step_scheduled', 'step_completed', 'step_failed',
                              'step_attempt_failed')
         and e.payload->>'stepId' = f.step_id
       union all
       select distinct f.run_id,
              format('step "%s" finished before the cut at %s and was given a task',
                     f.step_id, f.reset_event_sequence)
       from finished f join all_tasks t on t.run_id = f.run_id
       where t.task_type = 'STEP_TASK' and t.payload->>'stepId' = f.step_id
       order by run_id, detail`,
      [runIds],
    );
    return result.rows.map((row) => violation("reset-cut-respected", row.detail, row.run_id));
  }

  return {
    async check(options: InvariantCheckOptions = {}): Promise<InvariantReport> {
      const runIds = scope(options);
      const stalled = await stalledRuns(runIds);
      const tasks = await lostTasks(runIds, options.expectedTaskIds ?? []);
      const steps = await duplicateSteps(runIds);
      const unscheduled = await unscheduledSteps(runIds);
      const timers = await timerViolations(runIds);
      const projections = await inconsistentProjections(runIds);
      const waiting = await waitingRuns(runIds);
      const concurrency = await concurrencyViolations(runIds, options.at ?? null);
      const children = await childViolations(runIds);
      const updates = await updateViolations(runIds);
      const events = await eventViolations(runIds);
      const chains = await chainViolations(runIds);
      const resets = await resetViolations(runIds);
      return {
        runsChecked: projections.runsChecked,
        tasksChecked: tasks.tasksChecked,
        waitingRuns: waiting,
        violations: [
          ...stalled,
          ...tasks.violations,
          ...steps,
          ...unscheduled,
          ...projections.violations,
          ...timers,
          ...concurrency,
          ...children,
          ...updates,
          ...events,
          ...chains,
          ...resets,
        ],
      };
    },
  };
}
