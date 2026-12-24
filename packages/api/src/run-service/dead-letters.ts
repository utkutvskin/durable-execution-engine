import type { Pool } from "@dee/core";
import { createDeadLetterQueue } from "@dee/core/internal";
import { DeadLetterNotFoundError, type RunService } from "./contract.ts";
import { isUuid } from "./run-rows.ts";
import { pageSize, parseIdCursor } from "./paging.ts";

/**
 * Listing and requeueing the dead letters of a namespace.
 */
export function createDeadLetterCommands(
  pool: Pool,
): Pick<RunService, "listDeadLetters" | "requeueDeadLetter"> {
  const deadLetters = createDeadLetterQueue(pool);

  return {
    async listDeadLetters(namespaceId, page) {
      const afterId = parseIdCursor(page?.cursor);
      const limit = pageSize(page);
      const letters = await deadLetters.list({
        namespaceId,
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
      });
      const shown = letters.slice(0, limit);
      const last = shown.at(-1);
      return {
        deadLetters: shown.map((letter) => ({
          id: letter.id,
          runId: letter.runId,
          stepId: letter.stepId,
          attempts: letter.attempts,
          error: { name: letter.error.name, message: letter.error.message },
          reason: letter.reason,
          createdAt: letter.createdAt.toISOString(),
        })),
        ...(letters.length > limit && last !== undefined ? { nextCursor: last.id } : {}),
      };
    },

    async requeueDeadLetter(namespaceId, deadLetterId) {
      if (!isUuid(deadLetterId)) {
        throw new DeadLetterNotFoundError(deadLetterId);
      }
      const letter = await deadLetters.get(deadLetterId);
      if (letter?.namespaceId !== namespaceId || letter.requeuedAt !== null) {
        throw new DeadLetterNotFoundError(deadLetterId);
      }
      const taskId = await deadLetters.requeue(deadLetterId);
      if (taskId === undefined) {
        throw new DeadLetterNotFoundError(deadLetterId);
      }
      return { taskId };
    },
  };
}
