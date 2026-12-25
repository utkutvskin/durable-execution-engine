import {
  type BatchOperation,
  type BatchResetPoint,
  type BatchOperationKind,
  type BatchTarget,
  type ResetPoint,
  type ResetPointCandidate,
  type ResetReceipt,
  type RunConcurrencyState,
  type UpdateCallOptions,
  type UpdateOutcome,
  type UpdateWaitOptions,
  type WorkflowEvent,
  type CreateEventTriggerInput,
  type EventTrigger,
  type SendEventInput,
  type SendEventReceipt,
  type SignalWithStartReceipt,
} from "@dee/core/internal";
import type {
  Tracing,
  WorkflowRegistry,
  Pool,
  SearchAttributes,
  SignalReceipt,
  ClockSource,
  DebounceStart,
  SingletonStart,
  PayloadCodec,
} from "@dee/core";
import type { Operations, PauseDescription } from "../operations.ts";

/**
 * What `RunService.signalWithStart` sends: the run to start when no run
 * holds `workflowKey` yet, and the signal.
 */
export interface SignalWithStartRequest {
  readonly workflowType: string;
  readonly workflowKey: string;
  readonly input?: unknown;
  readonly signalName: string;
  readonly payload?: unknown;
  readonly signalId?: string | undefined;
}

/**
 * Raised when a start request reuses an idempotency key with a different
 * workflow type or input than the run that key created.
 */
export class IdempotencyConflictError extends Error {
  readonly idempotencyKey: string;
  readonly runId: string;

  constructor(idempotencyKey: string, runId: string) {
    super(
      `idempotency key "${idempotencyKey}" already started run "${runId}" with a different workflow type or input`,
    );
    this.name = "IdempotencyConflictError";
    this.idempotencyKey = idempotencyKey;
    this.runId = runId;
  }
}

/**
 * Raised when a pagination cursor is not one this service issued.
 */
export class InvalidCursorError extends Error {
  constructor() {
    super("the pagination cursor is malformed; request the first page again");
    this.name = "InvalidCursorError";
  }
}

/**
 * Raised when a dead letter does not exist in the caller's namespace or was
 * requeued already.
 */
export class DeadLetterNotFoundError extends Error {
  constructor(id: string) {
    super(`dead letter "${id}" was not found`);
    this.name = "DeadLetterNotFoundError";
  }
}

/**
 * Raised when a run is started for a workflow type the service's registry
 * does not know.
 */
export class UnknownWorkflowTypeError extends Error {
  readonly workflowType: string;

  constructor(workflowType: string) {
    super(`workflow type "${workflowType}" is not registered`);
    this.name = "UnknownWorkflowTypeError";
    this.workflowType = workflowType;
  }
}

/**
 * A step task that ran out of attempts, as the api shows it.
 */
export interface DeadLetterSummary {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly attempts: number;
  readonly error: { readonly name: string; readonly message: string };
  readonly reason: string;
  readonly createdAt: string;
}

/**
 * The namespace a caller is authenticated for.
 */
export interface NamespaceDescription {
  readonly id: string;
  readonly name: string;
}

/**
 * The events of a run after a sequence number, with the run's status at the
 * time of the read. `closed` is true once the run has left `RUNNING`.
 */
export interface HistorySlice {
  readonly events: readonly HistoryEntry[];
  readonly status: string;
  readonly closed: boolean;
}

/**
 * The fields of a run that a list shows.
 */
export interface RunSummary {
  readonly runId: string;
  readonly workflowType: string;
  readonly status: string;
  readonly startedAt: string;
  readonly closedAt: string | null;
  readonly searchAttributes: SearchAttributes;
  readonly memo: unknown;
}

/**
 * Everything the projection of a run knows. `describeRun` adds
 * `concurrency` for a run whose workflow has a concurrency key: the key, its
 * limit, how many runs hold one of its slots, whether this run holds one and
 * whether it has work waiting for one.
 */
export interface RunDescription extends RunSummary {
  readonly input: unknown;
  readonly result: unknown;
  readonly error: { readonly name: string; readonly message: string } | null;
  readonly lastSequenceNumber: number;
  readonly idempotencyKey: string | null;
  readonly concurrency?: RunConcurrencyState;
  /** The pauses that hold back the run's tasks, its own first. Absent when none does. */
  readonly paused?: readonly PauseDescription[];
  /** The next run of the chain. Present only for a run that continued as new. */
  readonly continuedAsRunId?: string;
}

/**
 * Input of `startRun`.
 */
export interface StartRunInput {
  readonly workflowType: string;
  readonly input?: unknown;
  readonly idempotencyKey?: string;
  readonly traceparent?: string;
  readonly runTimeoutMs?: number;
  readonly executionTimeoutMs?: number;
  readonly searchAttributes?: SearchAttributes;
  readonly memo?: unknown;
  /**
   * The priority of the run, inherited by its tasks and children.
   *
   * @experimental
   */
  readonly priority?: number;
  /** How long `idempotencyKey` keeps mapping to the run it started. */
  readonly idempotencyTtlMs?: number;
  /**
   * Folds the starts of one key in a window into one run (see `DebounceStart`).
   *
   * @experimental
   */
  readonly debounce?: DebounceStart;
  /**
   * Allows one open run per key (see `SingletonStart`).
   *
   * @experimental
   */
  readonly singleton?: SingletonStart;
}

/**
 * What `startRun` returns. `created` is false when the idempotency key had
 * already started the run.
 */
export interface StartRunResult {
  readonly created: boolean;
  readonly run: RunDescription;
}

/**
 * A start that was recorded but has not created its run yet: a debounced
 * start (`fireAt` is when its window closes) or a queued singleton start
 * (`fireAt` is null). `runId` is the id the run will get.
 */
export interface PendingStartDescription {
  readonly runId: string;
  readonly kind: "debounce" | "singleton";
  readonly key: string;
  readonly workflowType: string;
  readonly fireAt: string | null;
  readonly startCount: number;
}

/**
 * What `requestStart` returns for a start that creates its run later.
 */
export interface PendingStartResult {
  readonly created: false;
  readonly pending: PendingStartDescription;
}

/**
 * Filters and paging of `listRuns`.
 */
export interface ListRunsInput {
  readonly status?: string | undefined;
  readonly workflowType?: string | undefined;
  readonly startedAfter?: string | undefined;
  readonly startedBefore?: string | undefined;
  /** A visibility query (see `compileVisibilityQuery`), combined with the other filters. */
  readonly query?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/**
 * One page of runs, newest first. `nextCursor` is absent on the last page.
 */
export interface RunPage {
  readonly runs: readonly RunSummary[];
  readonly nextCursor?: string;
}

/**
 * Paging of `getHistory` and `listDeadLetters`. `limit` defaults to
 * `DEFAULT_PAGE_LIMIT` and is capped at `MAX_PAGE_LIMIT`.
 */
export interface PageInput {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

/**
 * One page of a run's history. `nextCursor` is absent on the last page.
 */
export interface HistoryPage {
  readonly events: readonly HistoryEntry[];
  readonly nextCursor?: string;
}

/**
 * One page of dead letters, oldest first. `nextCursor` is absent on the
 * last page.
 */
export interface DeadLetterPage {
  readonly deadLetters: readonly DeadLetterSummary[];
  readonly nextCursor?: string;
}

/**
 * The page size used when a request gives no `limit`.
 */
export const DEFAULT_PAGE_LIMIT = 500;

/**
 * The largest page a request can ask for.
 */
export const MAX_PAGE_LIMIT = 1000;

/**
 * One event of a run's history. `version` is the event format version it
 * was written with.
 */
export interface HistoryEntry {
  readonly sequenceNumber: number;
  readonly createdAt: string;
  readonly version: number;
  readonly event: WorkflowEvent;
}

/**
 * The operations behind the endpoints. Every method takes the caller's
 * namespace id first and filters on it: a run of another namespace is
 * reported exactly like a run that does not exist.
 */
export interface RunService extends Operations {
  /**
   * Decodes stored payloads with the service's codec, in order: what the
   * codec endpoint answers, so the UI and CLI can show runs whose payloads
   * are stored encrypted. A payload that is not encoded comes back as it is.
   * Rejects with `PayloadDecodeError` for an envelope the codec cannot read.
   */
  decodePayloads(payloads: readonly unknown[]): Promise<unknown[]>;

  /** Encodes payloads with the service's codec, in order. */
  encodePayloads(payloads: readonly unknown[]): Promise<unknown[]>;

  /**
   * Starts a run, or returns the run the same idempotency key started
   * before. Rejects with `IdempotencyConflictError` when the key was used
   * for a different request.
   */
  startRun(namespaceId: string, input: StartRunInput): Promise<StartRunResult>;

  /**
   * Like `startRun`, and also accepts the policies that create the run
   * later: a debounced start and a queued singleton start resolve a
   * `PendingStartResult`. Rejects with `SingletonRunOpenError` when a
   * refusing singleton start finds its key open, and with
   * `InvalidStartPolicyError` for malformed policies.
   */
  requestStart(
    namespaceId: string,
    input: StartRunInput,
  ): Promise<StartRunResult | PendingStartResult>;

  /**
   * Reads one run. Rejects with `RunNotFoundError`.
   */
  describeRun(namespaceId: string, runId: string): Promise<RunDescription>;

  /**
   * Lists the namespace's runs, newest first. Rejects with
   * `InvalidCursorError`, or `VisibilityQueryError` for a query that does not
   * parse.
   */
  listRuns(namespaceId: string, input: ListRunsInput): Promise<RunPage>;

  /**
   * Reads one page of a run's event history in sequence order. Follow
   * `nextCursor` for the rest. Rejects with `RunNotFoundError` or
   * `InvalidCursorError`.
   */
  getHistory(namespaceId: string, runId: string, page?: PageInput): Promise<HistoryPage>;

  /**
   * Reads the events of a run with a sequence number above `afterSequence`
   * together with the run's status. Rejects with `RunNotFoundError`.
   */
  readHistorySince(
    namespaceId: string,
    runId: string,
    afterSequence: number,
  ): Promise<HistorySlice>;

  /**
   * Reads the namespace the caller is authenticated for.
   */
  describeNamespace(namespaceId: string): Promise<NamespaceDescription>;

  /**
   * Lists one page of the namespace's dead letters that wait for an
   * operator, oldest first. Rejects with `InvalidCursorError`.
   */
  listDeadLetters(namespaceId: string, page?: PageInput): Promise<DeadLetterPage>;

  /**
   * Puts a dead letter's step task back on its queue with a fresh retry
   * budget and returns the new task id. Rejects with
   * `DeadLetterNotFoundError`.
   */
  requeueDeadLetter(
    namespaceId: string,
    deadLetterId: string,
  ): Promise<{ readonly taskId: string }>;

  /**
   * Sends a signal. Rejects with `RunNotFoundError` or `RunNotOpenError`.
   */
  signalRun: (
    namespaceId: string,
    runId: string,
    signalName: string,
    payload?: unknown,
    signalId?: string,
  ) => Promise<SignalReceipt>;

  /**
   * Signals the open run that holds `request.workflowKey`, starting it first
   * when no run holds the key. Rejects with `UnknownWorkflowTypeError`,
   * `RunNotOpenError` or `WorkflowKeyConflictError`.
   */
  signalWithStart: (
    namespaceId: string,
    request: SignalWithStartRequest,
  ) => Promise<SignalWithStartReceipt>;

  /**
   * Sends an external event to the runs waiting for its name and key and
   * starts the runs of its matching triggers.
   */
  sendEvent: (namespaceId: string, input: SendEventInput) => Promise<SendEventReceipt>;

  /**
   * Registers an event trigger. Rejects with `UnknownWorkflowTypeError`.
   */
  createEventTrigger: (
    namespaceId: string,
    input: CreateEventTriggerInput,
  ) => Promise<EventTrigger>;

  /**
   * Lists the namespace's event triggers, oldest first.
   */
  listEventTriggers: (namespaceId: string) => Promise<EventTrigger[]>;

  /**
   * Validates the update `updateName` against the run's current state,
   * records it and waits for its outcome. A rejected update writes nothing.
   * Rejects with `RunNotFoundError`, `RunNotOpenError`,
   * `RunHistoryCompactedError`, `WorkflowNotLoadedError`,
   * `UnknownUpdateError` or `UpdateRejectedError`.
   */
  updateRun: (
    namespaceId: string,
    runId: string,
    updateName: string,
    argument: unknown,
    options?: UpdateCallOptions,
  ) => Promise<UpdateOutcome>;

  /**
   * Answers the query `queryName` from the run's current state without
   * writing anything. Rejects with `RunNotFoundError`,
   * `RunHistoryCompactedError`, `WorkflowNotLoadedError` or
   * `UnknownQueryError`.
   */
  queryRun: (
    namespaceId: string,
    runId: string,
    queryName: string,
    argument?: unknown,
  ) => Promise<unknown>;

  /**
   * Requests graceful cancellation. Rejects with `RunNotFoundError` or
   * `RunAlreadyClosedError`.
   */
  cancelRun: (
    namespaceId: string,
    runId: string,
    reason?: string,
  ) => Promise<{ readonly requested: boolean; readonly sequenceNumber: number }>;

  /**
   * Terminates a run at once. Rejects with `RunNotFoundError` or
   * `RunAlreadyClosedError`.
   */
  terminateRun: (
    namespaceId: string,
    runId: string,
    reason?: string,
  ) => Promise<{ readonly sequenceNumber: number }>;

  /**
   * Replaces a run with a new one whose history is copied up to `point`
   * (see `resetRunOnClient`); an open run is terminated. Rejects with
   * `RunNotFoundError` or `InvalidResetPointError`.
   */
  resetRun: (namespaceId: string, runId: string, input: ResetRequest) => Promise<ResetReceipt>;

  /**
   * Starts a new run whose history is copied from `runId` up to `point`,
   * optionally under another workflow type, and leaves `runId` as it is.
   * Rejects with `RunNotFoundError` or `InvalidResetPointError`.
   */
  forkRun: (
    namespaceId: string,
    runId: string,
    input: ResetRequest & { readonly workflowType?: string | undefined },
  ) => Promise<ResetReceipt>;

  /** Lists the places a run's history can be cut at by a reset or fork. */
  listResetPoints: (namespaceId: string, runId: string) => Promise<ResetPointCandidate[]>;

  /**
   * Starts a batch operation over the runs a visibility query matches. A
   * signal payload goes through the payload codec. Rejects with
   * `InvalidBatchOperationError` or `VisibilityQueryError`.
   */
  startBatch: (namespaceId: string, input: StartBatchRequest) => Promise<BatchOperation>;

  /** Lists the namespace's batch operations, newest first. */
  listBatches: (namespaceId: string, limit?: number) => Promise<BatchOperation[]>;

  /** Reads one batch operation. Rejects with `BatchOperationNotFoundError`. */
  getBatch: (namespaceId: string, batchId: string) => Promise<BatchOperation>;

  /**
   * Lists a batch's targets in position order. Rejects with
   * `BatchOperationNotFoundError`.
   */
  listBatchTargets: (
    namespaceId: string,
    batchId: string,
    page: { readonly afterPosition?: number; readonly limit?: number },
  ) => Promise<BatchTarget[]>;
}

/**
 * What a reset or fork request names: the cut and, for a reset of an open
 * run, the reason recorded on its `run_terminated` event.
 *
 * @experimental
 */
export interface ResetRequest {
  readonly point: ResetPoint;
  readonly reason?: string | undefined;
}

/**
 * What `RunService.startBatch` takes. See `StartBatchInput`.
 *
 * @experimental
 */
export interface StartBatchRequest {
  readonly operation: BatchOperationKind;
  readonly query: string;
  readonly reason?: string | undefined;
  readonly signal?: { readonly name: string; readonly payload?: unknown } | undefined;
  readonly resetPoint?: BatchResetPoint | undefined;
  readonly runsPerSecond?: number | undefined;
  readonly pageSize?: number | undefined;
}

/**
 * Options for `createRunService`. `queueName` is the queue every workflow
 * task created by the service goes to. With `workflows`, `startRun` rejects
 * a workflow type the registry does not know with `UnknownWorkflowTypeError`;
 * without it any type is accepted, because the process that serves the api
 * need not be the one that runs the workflows. Updates and queries replay
 * the workflow, so they need `workflows` and answer `WorkflowNotLoadedError`
 * without it. `updateWait` replaces the clock and timer an update waits
 * for its outcome with.
 */
export interface RunServiceOptions {
  readonly queueName: string;
  readonly tracing?: Tracing;
  readonly workflows?: WorkflowRegistry;
  readonly updateWait?: UpdateWaitOptions;
  /** "Now" for idempotency key expiry, debounce windows and read-your-writes (default the system clock). */
  readonly clock?: ClockSource;
  /**
   * A pool on a read replica. Run lists, run descriptions and histories are
   * read from it, except for a run this service started, signalled or
   * changed in the last `readYourWritesMs` (and the run list of its
   * namespace after a start), which are read from the primary. A run the
   * replica does not know yet is read from the primary.
   */
  readonly readPool?: Pool;
  /** How long after a write its run is read from the primary (default `DEFAULT_READ_YOUR_WRITES_MS`). */
  readonly readYourWritesMs?: number;
  /**
   * Encodes every user payload this service stores: run inputs, signal
   * payloads, update arguments, event payloads and schedule inputs. Reads
   * return payloads as stored; a client decodes them through the codec
   * endpoint. Defaults to `identityPayloadCodec`.
   */
  readonly payloadCodec?: PayloadCodec;
  /**
   * Object keys whose values `decodePayloads` replaces with `"[masked]"`, at
   * any depth, so the UI and CLI never show them. Stored payloads keep the
   * real values, which replays need.
   */
  readonly maskFields?: readonly string[];
}

/**
 * How long after a start, signal or other write a run (and, after a start,
 * the run list of its namespace) is read from the primary instead of the
 * read replica.
 */
export const DEFAULT_READ_YOUR_WRITES_MS = 10_000;
