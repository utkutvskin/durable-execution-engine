import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readVersionedEvent } from "../packages/core/src/event-store/event-version.ts";
import type { WorkflowEvent } from "../packages/core/src/event-store/events.ts";
import { parseHistoryExport } from "../packages/core/src/replay/history-export.ts";
import { createRunCache } from "../packages/core/src/sticky/run-cache.ts";
import { createStickyDecider } from "../packages/core/src/sticky/sticky-decider.ts";
import type { WorkflowHandler } from "../packages/core/src/workflow/context.ts";
import {
  runDecisionLoop,
  type DecisionLoopOptions,
  type DecisionResult,
} from "../packages/core/src/workflow/decision-loop.ts";
import { toRecordedError } from "../packages/core/src/workflow/error-serialization.ts";
import { createLiveSession, type LiveSession } from "../packages/core/src/workflow/live-session.ts";
import { workflows as gateWorkflows } from "./fixtures/history-gate/workflows.ts";
import { createUpgradeDefinitions as createV011Definitions } from "./fixtures/upgrade-v0.1.1/workflows.ts";
import { createUpgradeDefinitions as createV020Definitions } from "./fixtures/upgrade-v0.2.0/workflows.ts";
import { shipOrderV2Workflow } from "./fixtures/workflows/ship-order-v2.ts";
import { shipOrderWorkflow } from "./fixtures/workflows/ship-order.ts";

/**
 * One recorded history and the workflow code that decides it. `times` holds
 * when each event was written, which is what `ctx.now()` answers with.
 */
export interface DifferentialCase {
  readonly source: string;
  readonly runId: string;
  readonly handler: WorkflowHandler;
  readonly input: unknown;
  readonly history: readonly WorkflowEvent[];
  readonly times: readonly Date[];
}

/**
 * How the live side is fed the history. `fresh` creates a session for every
 * prefix, as a cache miss does. `each_event` keeps one session and decides
 * after every event. `each_decision` keeps one session and decides only where
 * the worker decided: before the commands a decision recorded, and at the end.
 */
export type Schedule = "fresh" | "each_event" | "each_decision";

/**
 * Every `Schedule`.
 */
export const SCHEDULES: readonly Schedule[] = ["fresh", "each_event", "each_decision"];

/**
 * A prefix of a history the live session and the replay decided differently.
 */
export interface Divergence {
  readonly source: string;
  readonly schedule: Schedule;
  readonly eventCount: number;
  readonly live: unknown;
  readonly replay: unknown;
}

/**
 * What `compareLiveWithReplay` found. `liveDecisions` counts the prefixes a
 * live session decided, `resumedDecisions` those of them decided by a session
 * that had already decided a shorter prefix, and `fallbacks` the prefixes a
 * live session handed over to the replay.
 */
export interface DifferentialReport {
  readonly divergences: readonly Divergence[];
  readonly liveDecisions: number;
  readonly resumedDecisions: number;
  readonly fallbacks: number;
}

/**
 * Creates the live session under test. A test hands in a broken one to show
 * that the comparison notices it.
 */
export type SessionFactory = typeof createLiveSession;

const EVENTS_WITHOUT_DECISION: ReadonlySet<WorkflowEvent["type"]> = new Set<WorkflowEvent["type"]>([
  "step_scheduled",
  "timer_started",
  "child_started",
  "patch_recorded",
  "time_recorded",
  "event_wait_started",
  "search_attributes_upserted",
  "compensation_failed",
  "update_completed",
  "run_completed",
  "run_failed",
  "run_cancelled",
  "run_continued_as_new",
  "run_timed_out",
  "run_terminated",
]);

const EPOCH = new Date("2026-01-01T00:00:00.000Z");
const HISTORY_WARNING_THRESHOLD = 3;

function decisionPrefixes(history: readonly WorkflowEvent[], schedule: Schedule): number[] {
  const all = Array.from({ length: history.length + 1 }, (_, count) => count);
  if (schedule !== "each_decision") {
    return all;
  }
  return all.filter((count) => {
    const next = history[count];
    const previous = history[count - 1];
    return (
      next === undefined ||
      (previous !== undefined &&
        !EVENTS_WITHOUT_DECISION.has(previous.type) &&
        EVENTS_WITHOUT_DECISION.has(next.type))
    );
  });
}

function comparable(decision: DecisionResult): unknown {
  return decision.outcome === "failed"
    ? { ...decision, error: toRecordedError(decision.error) }
    : { ...decision };
}

function thrown(error: unknown): unknown {
  return error instanceof Error
    ? { threw: error.name, message: error.message }
    : { threw: String(error) };
}

function optionsAt(subject: DifferentialCase, eventCount: number): DecisionLoopOptions {
  const triggeredAt = subject.times[eventCount - 1] ?? EPOCH;
  return {
    clock: { now: () => triggeredAt },
    runId: subject.runId,
    triggeredAt,
    buildId: "differential",
    historyWarningThreshold: HISTORY_WARNING_THRESHOLD,
  };
}

async function replayAt(subject: DifferentialCase, eventCount: number): Promise<unknown> {
  try {
    return comparable(
      await runDecisionLoop(
        subject.handler,
        subject.input,
        subject.history.slice(0, eventCount),
        optionsAt(subject, eventCount),
      ),
    );
  } catch (error: unknown) {
    return thrown(error);
  }
}

/**
 * Decides the prefixes of the history of `subject` that `schedule` names,
 * once with a live session and once with a full replay, and reports every
 * prefix where the two disagree on the outcome, the result, the error, the
 * commands, their order, the history warning or the error the decision threw.
 * As in the sticky decider, a session that reports `diverged` or closes the
 * run is dropped and a fresh one decides the prefix; a workflow a session
 * cannot resume is left to the replay and counted in `fallbacks`.
 */
export async function compareLiveWithReplay(
  subject: DifferentialCase,
  schedule: Schedule,
  createSession: SessionFactory = createLiveSession,
): Promise<DifferentialReport> {
  const divergences: Divergence[] = [];
  let liveDecisions = 0;
  let resumedDecisions = 0;
  let fallbacks = 0;
  let clockTime = EPOCH;
  let session: LiveSession | undefined;

  function newSession(eventCount: number): LiveSession {
    return createSession(subject.handler, subject.input, {
      ...optionsAt(subject, eventCount),
      clock: { now: () => clockTime },
    });
  }

  for (const eventCount of decisionPrefixes(subject.history, schedule)) {
    const history = subject.history.slice(0, eventCount);
    const triggeredAt = subject.times[eventCount - 1] ?? EPOCH;
    clockTime = triggeredAt;
    let live: unknown;
    let resumed = schedule !== "fresh" && session !== undefined;
    try {
      let current = resumed && session !== undefined ? session : newSession(eventCount);
      let advanced = await current.advance(history, triggeredAt);
      if (advanced.status === "diverged" && resumed) {
        resumed = false;
        current = newSession(eventCount);
        advanced = await current.advance(history, triggeredAt);
      }
      if (advanced.status !== "decided") {
        session = undefined;
        fallbacks += 1;
        continue;
      }
      live = comparable(advanced.decision);
      session = advanced.decision.outcome === "suspended" ? current : undefined;
    } catch (error: unknown) {
      live = thrown(error);
      session = undefined;
    }
    liveDecisions += 1;
    resumedDecisions += resumed ? 1 : 0;
    const replay = await replayAt(subject, eventCount);
    if (!isDeepStrictEqual(live, replay)) {
      divergences.push({ source: subject.source, schedule, eventCount, live, replay });
    }
  }
  return { divergences, liveDecisions, resumedDecisions, fallbacks };
}

/**
 * Decides every prefix of the history of `subject` with one sticky decider,
 * the path a worker takes, and with a full replay, and reports every prefix
 * where the two disagree. No prefix is left out: a workflow a live session
 * cannot resume is decided by the replay the sticky decider falls back to.
 */
export async function compareStickyWithReplay(
  subject: DifferentialCase,
): Promise<readonly Divergence[]> {
  let clockTime = EPOCH;
  const decider = createStickyDecider({
    cache: createRunCache<LiveSession>({ maxRuns: 1, stickyTimeoutMs: 60_000 }),
    decisionOptions: { ...optionsAt(subject, 0), clock: { now: () => clockTime } },
  });
  const divergences: Divergence[] = [];
  for (const eventCount of decisionPrefixes(subject.history, "each_event")) {
    const triggeredAt = subject.times[eventCount - 1] ?? EPOCH;
    clockTime = triggeredAt;
    const live = await decider
      .decide(
        subject.runId,
        subject.handler,
        subject.input,
        subject.history.slice(0, eventCount),
        triggeredAt,
      )
      .then(({ decision }) => comparable(decision), thrown);
    const replay = await replayAt(subject, eventCount);
    if (!isDeepStrictEqual(live, replay)) {
      divergences.push({
        source: subject.source,
        schedule: "each_event",
        eventCount,
        live,
        replay,
      });
    }
  }
  return divergences;
}

const fixturesDirectory = path.join(import.meta.dirname, "fixtures");

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

function jsonFilesIn(directory: string): string[] {
  return readdirSync(directory)
    .filter((file) => file.endsWith(".json"))
    .sort();
}

function handlerOf(
  workflows: readonly { readonly workflowType: string; readonly handler: unknown }[],
  workflowType: string,
): WorkflowHandler {
  const found = workflows.find((workflow) => workflow.workflowType === workflowType);
  if (found === undefined) {
    throw new Error(`no workflow of type "${workflowType}" is registered for the fixtures`);
  }
  return found.handler as WorkflowHandler;
}

function inputOf(history: readonly WorkflowEvent[]): unknown {
  const started = history[0];
  return started?.type === "run_started" ? started.input : undefined;
}

function gateCases(): DifferentialCase[] {
  const directory = path.join(fixturesDirectory, "history-gate", "histories");
  return jsonFilesIn(directory).map((file) => {
    const parsed = parseHistoryExport(readJson(path.join(directory, file)), file);
    const history = parsed.events.map((entry) => entry.event);
    return {
      source: file,
      runId: parsed.runId,
      handler: handlerOf(gateWorkflows, parsed.workflowType),
      input: inputOf(history),
      history,
      times: parsed.events.map((entry) => entry.createdAt),
    };
  });
}

function shipOrderCases(): DifferentialCase[] {
  const directory = path.join(fixturesDirectory, "histories");
  return jsonFilesIn(directory).map((file) => {
    const raw = readJson(path.join(directory, file)) as {
      readonly workflowType: string;
      readonly input: unknown;
      readonly history: readonly unknown[];
    };
    const history = raw.history.map((event) => readVersionedEvent(event, 1));
    const definition =
      raw.workflowType === "ship-order-v2" ? shipOrderV2Workflow() : shipOrderWorkflow();
    return {
      source: file,
      runId: file,
      handler: definition.handler as WorkflowHandler,
      input: raw.input,
      history,
      times: history.map((_, index) => new Date(EPOCH.getTime() + index * 1_000)),
    };
  });
}

interface UpgradeRows {
  readonly rows: {
    readonly workflow_runs: readonly { readonly id: string; readonly workflow_type: string }[];
    readonly run_events: readonly {
      readonly run_id: string;
      readonly sequence_number: number;
      readonly payload: unknown;
      readonly created_at: string;
    }[];
  };
}

function upgradeCases(
  fixture: string,
  workflows: Parameters<typeof handlerOf>[0],
): DifferentialCase[] {
  const { rows } = readJson(path.join(fixturesDirectory, fixture, "fixture.json")) as UpgradeRows;
  return rows.workflow_runs.map((run) => {
    const events = rows.run_events
      .filter((event) => event.run_id === run.id)
      .sort((left, right) => left.sequence_number - right.sequence_number);
    const history = events.map((event) => readVersionedEvent(event.payload, 1));
    return {
      source: `${fixture}/${run.workflow_type}/${run.id}`,
      runId: run.id,
      handler: handlerOf(workflows, run.workflow_type),
      input: inputOf(history),
      history,
      times: events.map((event) => new Date(event.created_at)),
    };
  });
}

/**
 * Every recorded history under `test/fixtures` as a `DifferentialCase`: the
 * exported histories of the history gate, the raw ship-order histories and
 * the runs of the v0.1.1 and v0.2.0 upgrade fixtures.
 */
export function loadFixtureCases(): readonly DifferentialCase[] {
  const calls = new Map<string, number>();
  return [
    ...gateCases(),
    ...shipOrderCases(),
    ...upgradeCases(
      "upgrade-v0.1.1",
      createV011Definitions({ flakyFails: false, calls }).workflows,
    ),
    ...upgradeCases("upgrade-v0.2.0", createV020Definitions({ recording: false, calls }).workflows),
  ];
}
