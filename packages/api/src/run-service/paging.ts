import {
  InvalidCursorError,
  type PageInput,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
} from "./contract.ts";
import { isUuid } from "./run-rows.ts";

/**
 * How many entries a page holds, within the limits.
 */
export function pageSize(page: PageInput | undefined): number {
  return Math.min(Math.max(page?.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
}

/**
 * The sequence number a history page continues after.
 */
export function parseSequenceCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  if (!/^\d{1,15}$/.test(cursor)) {
    throw new InvalidCursorError();
  }
  return Number(cursor);
}

/**
 * The id a list page continues after.
 */
export function parseIdCursor(cursor: string | undefined): string | undefined {
  if (cursor !== undefined && !isUuid(cursor)) {
    throw new InvalidCursorError();
  }
  return cursor;
}

/**
 * The cursor of the run list after a run.
 */
export function encodeCursor(startedCursor: string, runId: string): string {
  return Buffer.from(`${startedCursor}|${runId}`).toString("base64url");
}

/**
 * Reads a cursor written by `encodeCursor`; throws `InvalidCursorError` on any other text.
 */
export function decodeCursor(cursor: string): { startedCursor: string; runId: string } {
  const [startedCursor, runId, ...rest] = Buffer.from(cursor, "base64url").toString().split("|");
  if (
    startedCursor === undefined ||
    runId === undefined ||
    rest.length > 0 ||
    !isUuid(runId) ||
    Number.isNaN(Date.parse(startedCursor))
  ) {
    throw new InvalidCursorError();
  }
  return { startedCursor, runId };
}
