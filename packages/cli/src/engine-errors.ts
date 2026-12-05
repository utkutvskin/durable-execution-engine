import type { Logger } from "@dee/core";
import { ZombieAttemptError } from "@dee/worker";

/**
 * Writes an error the engine survived to `logger`. A `ZombieAttemptError`
 * gets its own `zombie attempt` line carrying the task id, so an operator
 * can find the step that may have run twice; every other error is a
 * `worker error` line with its message.
 */
export function logEngineError(logger: Logger, error: unknown): void {
  if (error instanceof ZombieAttemptError) {
    logger.error("zombie attempt", { taskId: error.taskId, error: error.message });
    return;
  }
  logger.error("worker error", {
    error: error instanceof Error ? error.message : String(error),
  });
}
