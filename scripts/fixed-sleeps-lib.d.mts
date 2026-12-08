export interface FixedSleep {
  readonly line: number;
  readonly text: string;
}

export const ALLOW_LIST_HEADING: string;
export function isTestFile(file: string): boolean;
export function listTestFiles(root: string): string[];
export function findFixedSleeps(text: string, fileName: string): FixedSleep[];
export function parseAllowList(markdown: string): Map<string, number>;
export function checkFixedSleeps(
  found: Map<string, readonly FixedSleep[]>,
  allowed: Map<string, number>,
): string[];
export function scanFixedSleeps(root: string): {
  readonly found: Map<string, FixedSleep[]>;
  readonly problems: string[];
};
