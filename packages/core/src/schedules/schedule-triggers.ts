import type { PoolClient } from "pg";
import type { Codec } from "../event-store/codec.ts";
import { appendEventsOnClient } from "../event-store/event-store.ts";
import type { TraceSpan, Tracing } from "../observability/tracing.ts";
import { cancelRunOnClient } from "../cancellation/run-control.ts";
import type {
  OverlapPolicy,
  TriggerOutcome,
  CatchUpPolicy,
  ScheduleTrigger,
} from "./schedule-manager.ts";

/**
 * A `schedules` row.
 */
export interface ScheduleRow {
  id: string;
  namespace_id: string;
  name: string;
  cron_expression: string;
  time_zone: string;
  workflow_type: string;
  input: unknown;
  overlap_policy: OverlapPolicy;
  state: "ACTIVE" | "PAUSED" | "ERRORED";
  queue_name: string;
  catch_up_policy: CatchUpPolicy;
  catch_up_window_ms: string | null;
  error: string | null;
  next_fire_at: Date | null;
  last_fired_at: Date | null;
  buffered_for: Date | null;
}

/**
 * What handling a trigger needs besides the transaction: how events are encoded
 * and where spans go.
 */
export interface TriggerContext {
  readonly codec: Codec;
  readonly tracing: Tracing;
}

/**
 * Starts the run of a trigger, with its first event and workflow task, and
 * adds its span to `spans`; the caller ends them after the commit.
 */
export async function startScheduledRun(
  context: TriggerContext,
  client: PoolClient,
  schedule: ScheduleRow,
  scheduledFor: Date,
  spans: TraceSpan[],
): Promise<string> {
  const span = context.tracing.startSpan("workflow.schedule", {
    attributes: {
      "dee.schedule.id": schedule.id,
      "dee.workflow.type": schedule.workflow_type,
      "dee.schedule.scheduled_for": scheduledFor.toISOString(),
    },
  });
  const run = await client.query<{ id: string }>(
    `insert into workflow_runs
       (namespace_id, workflow_type, input, schedule_id, traceparent, queue_name)
     values ($1, $2, $3::jsonb, $4, $5, $6)
     returning id`,
    [
      schedule.namespace_id,
      schedule.workflow_type,
      JSON.stringify(schedule.input),
      schedule.id,
      span.traceparent ?? null,
      schedule.queue_name,
    ],
  );
  spans.push(span);
  span.setAttributes({ "dee.run.id": run.rows[0]?.id ?? "" });
  const runId = run.rows[0]?.id ?? "";
  await appendEventsOnClient(client, context.codec, runId, 0, [
    { type: "run_started", workflowType: schedule.workflow_type, input: schedule.input },
  ]);
  await client.query(
    `insert into tasks (namespace_id, run_id, queue_name, task_type, payload)
     values ($1, $2, $3, 'WORKFLOW_TASK', $4::jsonb)`,
    [
      schedule.namespace_id,
      runId,
      schedule.queue_name,
      JSON.stringify({
        reason: "schedule",
        scheduleId: schedule.id,
        scheduledFor: scheduledFor.toISOString(),
      }),
    ],
  );
  return runId;
}

async function openRuns(client: PoolClient, scheduleId: string): Promise<string[]> {
  const open = await client.query<{ id: string }>(
    "select id from workflow_runs where schedule_id = $1 and status = 'RUNNING' order by started_at, id",
    [scheduleId],
  );
  return open.rows.map((row) => row.id);
}

async function cancelOpenRuns(
  context: TriggerContext,
  client: PoolClient,
  schedule: ScheduleRow,
  runIds: readonly string[],
  scheduledFor: Date,
): Promise<void> {
  for (const runId of runIds) {
    await cancelRunOnClient(
      client,
      context.codec,
      runId,
      `schedule "${schedule.name}" triggered for ${scheduledFor.toISOString()}`,
    );
  }
}

async function recordTrigger(
  client: PoolClient,
  scheduleId: string,
  scheduledFor: Date,
  outcome: TriggerOutcome,
  runId: string | undefined,
): Promise<boolean> {
  const inserted = await client.query(
    `insert into schedule_triggers (schedule_id, scheduled_for, outcome, run_id)
     values ($1, $2, $3, $4)
     on conflict (schedule_id, scheduled_for) do nothing`,
    [scheduleId, scheduledFor, outcome, runId ?? null],
  );
  return inserted.rowCount === 1;
}

async function bufferTrigger(
  client: PoolClient,
  schedule: ScheduleRow,
  scheduledFor: Date,
): Promise<void> {
  const replaced = schedule.buffered_for;
  await client.query("update schedules set buffered_for = $2, updated_at = now() where id = $1", [
    schedule.id,
    scheduledFor,
  ]);
  schedule.buffered_for = scheduledFor;
  if (replaced !== null) {
    await client.query(
      "update schedule_triggers set outcome = 'SKIPPED' where schedule_id = $1 and scheduled_for = $2",
      [schedule.id, replaced],
    );
  }
}

/**
 * Handles one trigger of a locked schedule by its overlap policy and records
 * what became of it. Answers undefined for a trigger handled before.
 */
export async function handleTrigger(
  context: TriggerContext,
  client: PoolClient,
  schedule: ScheduleRow,
  scheduledFor: Date,
  spans: TraceSpan[],
  overlapPolicy: OverlapPolicy = schedule.overlap_policy,
): Promise<ScheduleTrigger | undefined> {
  const known = await client.query(
    "select 1 from schedule_triggers where schedule_id = $1 and scheduled_for = $2",
    [schedule.id, scheduledFor],
  );
  if (known.rowCount === 1) {
    return undefined;
  }
  const open = overlapPolicy === "allow_all" ? [] : await openRuns(client, schedule.id);
  if (open.length === 0) {
    const runId = await startScheduledRun(context, client, schedule, scheduledFor, spans);
    await recordTrigger(client, schedule.id, scheduledFor, "STARTED", runId);
    return { scheduleId: schedule.id, scheduledFor, outcome: "STARTED", runId };
  }
  if (overlapPolicy === "cancel_other") {
    await cancelOpenRuns(context, client, schedule, open, scheduledFor);
  }
  if (overlapPolicy === "buffer_one" || overlapPolicy === "cancel_other") {
    await bufferTrigger(client, schedule, scheduledFor);
    await recordTrigger(client, schedule.id, scheduledFor, "BUFFERED", undefined);
    return {
      scheduleId: schedule.id,
      scheduledFor,
      outcome: "BUFFERED",
      ...(overlapPolicy === "cancel_other" ? { cancelledRunIds: open } : {}),
    };
  }
  await recordTrigger(client, schedule.id, scheduledFor, "SKIPPED", undefined);
  return { scheduleId: schedule.id, scheduledFor, outcome: "SKIPPED" };
}
