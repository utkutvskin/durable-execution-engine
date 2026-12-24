import type { WorkflowEvent } from "../event-store/events.ts";
import type { UpdateDefinition } from "./define-update.ts";
import type { WorkflowCommand } from "./commands.ts";
import type { CompensationHandler, QueryHandler } from "./context.ts";
import { CancelledError } from "./errors.ts";
import { createCommandMatcher, recordedCommandOf, type CommandMatcher } from "./command-matcher.ts";
import { type HistoryFeed, createHistoryFeed } from "./history-feed.ts";
import type { DecisionLoopOptions } from "./decision-loop.ts";

/**
 * The handlers a workflow registered by the point its replay stopped,
 * keyed by name.
 */
export interface RegisteredHandlers {
  readonly queries: Map<string, QueryHandler>;
  readonly updates: Map<string, UpdateDefinition>;
}

/**
 * What one replay knows and collects: the history it serves, the commands the
 * workflow newly issues, the handlers it registers and how many commands of
 * each kind it has issued so far, which numbers their ids. The parts of the
 * replay context share it.
 */
export interface ReplayState {
  readonly history: readonly WorkflowEvent[];
  readonly options: DecisionLoopOptions;
  readonly cancelRequested: boolean;
  readonly commands: WorkflowCommand[];
  readonly handlers: RegisteredHandlers;
  readonly integrity: { error?: Error };
  readonly compensations: CompensationHandler[];
  readonly inFlightSteps: Set<string>;
  readonly continuation: { requested?: { readonly input: unknown } };
  readonly consultedPatches: Set<string>;
  readonly issued: { steps: number; timers: number; children: number; waits: number };
  readonly signalsAwaited: Map<string, number>;
  readonly cancelledPromises: WeakSet<Promise<unknown>>;
  readonly matcher: CommandMatcher;
  readonly feed: HistoryFeed;
}

/**
 * Creates the state a replay of `history` starts from.
 */
export function createReplayState(
  history: readonly WorkflowEvent[],
  options: DecisionLoopOptions,
): ReplayState {
  const matcher = createCommandMatcher();
  matcher.record(history.flatMap((event) => recordedCommandOf(event) ?? []));
  return {
    history,
    options,
    cancelRequested: history.some((event) => event.type === "cancel_requested"),
    commands: [],
    handlers: { queries: new Map(), updates: new Map() },
    integrity: {},
    compensations: [],
    inFlightSteps: new Set(),
    continuation: {},
    consultedPatches: new Set(),
    issued: { steps: 0, timers: 0, children: 0, waits: 0 },
    signalsAwaited: new Map(),
    cancelledPromises: new WeakSet(),
    matcher,
    feed: createHistoryFeed(),
  };
}

/**
 * A promise rejected with `CancelledError` that `ctx.all()` and its kin
 * recognise as cut short by the cancellation.
 */
export function rejectedByCancellation<TValue>(replay: ReplayState): Promise<TValue> {
  const rejected = Promise.reject<TValue>(new CancelledError());
  rejected.catch(() => undefined);
  replay.cancelledPromises.add(rejected);
  return rejected;
}
