import type { WorkflowEvent } from "../event-store/events.ts";
import { toRecordedError } from "./error-serialization.ts";
import { UnknownUpdateError } from "./define-update.ts";
import { NonDeterminismError } from "./errors.ts";
import { isDeepStrictEqual } from "node:util";
import {
  mergeSearchAttributes,
  validateSearchAttributeUpsert,
  type SearchAttributes,
  type SearchAttributeUpsert,
} from "../visibility/search-attributes.ts";
import { isIntegrityError } from "./replay-support.ts";
import type { ReplayState } from "./replay-state.ts";

/**
 * Runs the handler of every `update_accepted` event when the feed reaches the
 * event, and issues a `complete_update` for those without a recorded outcome.
 */
export function deliverUpdates(replay: ReplayState): void {
  const { history, commands, handlers, integrity, feed } = replay;
  const completedUpdates = new Set(
    history.flatMap((event) => (event.type === "update_completed" ? [event.updateId] : [])),
  );

  function applyUpdate(event: Extract<WorkflowEvent, { type: "update_accepted" }>): void {
    const definition = handlers.updates.get(event.updateName);
    const outcome = new Promise<unknown>((resolve) => {
      if (definition === undefined) {
        throw new UnknownUpdateError(event.updateName);
      }
      resolve(definition.handler(event.argument));
    });
    outcome.then(
      (result: unknown) => {
        if (!completedUpdates.has(event.updateId)) {
          commands.push({ type: "complete_update", updateId: event.updateId, result });
        }
      },
      (reason: unknown) => {
        if (isIntegrityError(reason)) {
          integrity.error ??= reason;
        } else if (!completedUpdates.has(event.updateId)) {
          commands.push({
            type: "complete_update",
            updateId: event.updateId,
            result: null,
            error: toRecordedError(reason),
          });
        }
      },
    );
  }

  for (const [historyIndex, event] of history.entries()) {
    if (event.type === "update_accepted") {
      feed.deliverAt(historyIndex, () => {
        applyUpdate(event);
      });
    }
  }
}

/**
 * Builds the function behind `ctx.patched()` and `ctx.deprecatePatch()`: whether
 * the run takes the new path of a patch. A replay that has not issued every
 * recorded command yet keeps the old path of a patch the history does not hold.
 */
export function createPatchDecider(replay: ReplayState): (patchId: string) => boolean {
  const { history, options, commands, consultedPatches, issued, matcher } = replay;
  const recordedPatchIds = new Set(
    history.flatMap((event) => (event.type === "patch_recorded" ? [event.patchId] : [])),
  );
  const recordedCommandCount = history.filter(
    (event) =>
      event.type === "step_scheduled" ||
      event.type === "timer_started" ||
      event.type === "child_started" ||
      event.type === "event_wait_started",
  ).length;
  const patchDecisions = new Map<string, boolean>();

  function decidePatch(patchId: string): boolean {
    consultedPatches.add(patchId);
    const decided = patchDecisions.get(patchId);
    if (decided !== undefined) {
      return decided;
    }
    let useNewPath: boolean;
    if (recordedPatchIds.has(patchId)) {
      matcher.issue({ kind: "patch", id: patchId });
      useNewPath = true;
    } else if (
      issued.steps + issued.timers + issued.children + issued.waits <
      recordedCommandCount
    ) {
      useNewPath = false;
    } else {
      matcher.issue({ kind: "patch", id: patchId });
      useNewPath = true;
      commands.push(
        options.buildId === undefined
          ? { type: "record_patch", patchId }
          : { type: "record_patch", patchId, buildId: options.buildId },
      );
    }
    patchDecisions.set(patchId, useNewPath);
    return useNewPath;
  }

  return decidePatch;
}

/**
 * Builds `ctx.upsertSearchAttributes()`: the nth call must equal the nth upsert
 * the history recorded, and is issued when there is none.
 */
export function createSearchAttributeUpserter(
  replay: ReplayState,
): (attributes: SearchAttributeUpsert) => void {
  const { history, commands, integrity } = replay;
  const recordedUpserts = history.flatMap((event) =>
    event.type === "search_attributes_upserted" ? [event.searchAttributes] : [],
  );
  let upsertCalls = 0;
  const started = history[0];
  let currentAttributes: SearchAttributes =
    started?.type === "run_started" ? (started.searchAttributes ?? {}) : {};

  function upsertSearchAttributes(attributes: SearchAttributeUpsert): void {
    const upsert = validateSearchAttributeUpsert(attributes);
    currentAttributes = mergeSearchAttributes(currentAttributes, upsert);
    const position = upsertCalls;
    upsertCalls += 1;
    const recorded = recordedUpserts[position];
    if (recorded === undefined) {
      commands.push({ type: "upsert_search_attributes", searchAttributes: { ...upsert } });
      return;
    }
    if (!isDeepStrictEqual({ ...recorded }, { ...upsert })) {
      const id = `upsert-${String(position)}`;
      const error = new NonDeterminismError(
        id,
        { stepType: "upsert_search_attributes", input: recorded },
        { stepType: "upsert_search_attributes", input: upsert },
        `non-deterministic replay at "${id}": history recorded the search attribute upsert ` +
          `${JSON.stringify(recorded)}, but the workflow code now upserts ${JSON.stringify(upsert)}`,
        id,
      );
      integrity.error ??= error;
      throw error;
    }
  }

  return upsertSearchAttributes;
}
