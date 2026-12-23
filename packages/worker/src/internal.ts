/**
 * The parts of `@dee/worker` the other engine packages are built from. They are
 * not covered by `docs/STABILITY.md` and can change in any release.
 *
 * @packageDocumentation
 */

export { ParkTaskError, TaskReleasedError } from "./errors.ts";
export { installShutdownHandlers } from "./shutdown.ts";
export type { ProcessLike } from "./shutdown.ts";
export { systemTimers } from "./timers.ts";
export type { Timers } from "./timers.ts";
export { createWorker, nackDelayFor } from "./worker.ts";
export type { SettledTask, TaskContext, TaskHandler, Worker, WorkerOptions } from "./worker.ts";
export { createWorkerIdentity } from "./identity.ts";
export type { WorkerIdentity, WorkerIdentityOptions } from "./identity.ts";
export { DEFAULT_WAITING_RUN_SWEEP_EVERY, startJanitorLoop } from "./janitor-loop.ts";
export type { JanitorLoop, JanitorLoopOptions, WaitingRunSweepOptions } from "./janitor-loop.ts";
export {
  DEFAULT_WORKER_HEARTBEAT_MS,
  startWorkerHeartbeatLoop,
  WORKER_HEARTBEAT_TTL_FACTOR,
} from "./heartbeat-loop.ts";
export type { WorkerHeartbeatLoop, WorkerHeartbeatLoopOptions } from "./heartbeat-loop.ts";
export { startTimerLoop } from "./timer-loop.ts";
export type { TimerLoop, TimerLoopOptions } from "./timer-loop.ts";
export { startScheduleLoop } from "./schedule-loop.ts";
export type { ScheduleLoop, ScheduleLoopOptions } from "./schedule-loop.ts";
export { createDepthBackpressure, pollBudgetForDepth } from "./backpressure.ts";
export type { DepthBackpressureOptions } from "./backpressure.ts";
export { UnknownWorkflowError, createEngineTaskHandler } from "./engine/task-handler.ts";
export type { EngineTaskHandlerOptions } from "./engine/task-handler.ts";
export { startCompactorLoop } from "./compactor-loop.ts";
export type { CompactorLoop, CompactorLoopOptions } from "./compactor-loop.ts";
export { startRetentionLoop } from "./retention-loop.ts";
export type { RetentionLoop, RetentionLoopOptions } from "./retention-loop.ts";
export { DEFAULT_PARTITION_INTERVAL_MS, startPartitionLoop } from "./partition-loop.ts";
export type { PartitionLoop, PartitionLoopOptions } from "./partition-loop.ts";
export { WAKEUP_CHANNEL, startWakeupListener } from "./wakeup-listener.ts";
export type { WakeupListener, WakeupListenerOptions } from "./wakeup-listener.ts";
export { DEFAULT_LEADER_LEASE_MS, startLeaderElection } from "./leader-election.ts";
export type { LeaderElection, LeaderElectionOptions } from "./leader-election.ts";
