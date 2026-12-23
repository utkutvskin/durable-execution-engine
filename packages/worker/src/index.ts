/**
 * The package name as declared in `package.json`, used by workspace
 * resolution tests to confirm this package is wired up correctly.
 */
export const packageName = "@dee/worker";

export { LeaseLostError, ShutdownTimeoutError, ZombieAttemptError } from "./errors.ts";
export type { NackBackoff, StopResult } from "./worker.ts";
export type {
  AnyStepDefinition,
  AnyWorkflowDefinition,
  DecisionReport,
} from "./engine/task-handler.ts";
export { DEFAULT_QUEUE_NAME, startEngine } from "./engine/runtime.ts";
export type {
  CompactionOptions,
  DecisionTotals,
  Engine,
  EngineLoopName,
  EngineOptions,
  EnginePartitionOptions,
  EngineRetentionOptions,
} from "./engine/runtime.ts";
export { startOpsServer } from "./ops-server.ts";
export type { OpsServer, OpsServerOptions } from "./ops-server.ts";
