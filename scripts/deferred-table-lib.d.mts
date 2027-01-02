export interface ArchiveEntry {
  readonly number: number;
  readonly title: string;
  readonly day: number | undefined;
}

export interface DeferredRow {
  readonly line: number;
  readonly cells: number;
  readonly id: string;
  readonly area: string;
  readonly kind: string;
  readonly day: string;
  readonly edge: string;
  readonly plan: string;
  readonly status: string;
}

export const DEFERRED_FILE: string;
export const ARCHIVE_FILE: string;
export const BACKLOG_FILE: string;
export const STATE_FILE: string;
export const TABLE_HEADER: readonly string[];
export const KINDS: readonly string[];
export const AREAS: readonly string[];
export function parseArchiveEntries(markdown: string): ArchiveEntry[];
export function parseTable(markdown: string): DeferredRow[];
export function checkDeferredTable(
  entries: readonly ArchiveEntry[],
  rows: readonly DeferredRow[],
): string[];
export function parseBacklogDays(markdown: string): Map<number, Set<string>>;
export function lastCompletedDay(markdown: string): number;
export function checkPlans(
  rows: readonly DeferredRow[],
  backlogDays: ReadonlyMap<number, ReadonlySet<string>>,
  completedDay: number,
): string[];
export function closingCommits(rows: readonly { readonly status: string }[]): string[];
export function countDeferred(root: string): {
  readonly entries: number;
  readonly rows: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly openByKind: Readonly<Record<string, number>>;
  readonly problems: string[];
};
