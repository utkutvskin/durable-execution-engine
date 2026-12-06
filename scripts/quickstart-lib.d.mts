export interface QuickStartStep {
  readonly step: number;
  readonly title: string;
  readonly commands: string[];
}

export interface QuickStartPlan {
  readonly clone: readonly string[];
  readonly directory: string;
  readonly dev: string;
  readonly run: string;
  readonly crash: { readonly start: string; readonly afterRestart: readonly string[] };
  readonly examples: string;
}

export const QUICK_START_HEADING: string;
export const README_CLONE_URL: string;
export const RUN_ID_PLACEHOLDER: string;
export function extractQuickStart(readme: string): QuickStartStep[];
export function planQuickStart(
  steps: readonly QuickStartStep[],
  options: { readonly source: string },
): QuickStartPlan;
export function fillRunId(command: string, runId: string): string;
export function parseRunId(output: string): string;
export function parseStatus(output: string): string | undefined;
