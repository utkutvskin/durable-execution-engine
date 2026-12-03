export interface Deadlock {
  readonly line: string;
  readonly details: readonly string[];
}

export interface CopyPlan {
  readonly copy: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: { readonly DATABASE_URL: string };
  readonly log: string;
  readonly report: string;
}

export interface CopySummary {
  readonly copy: number;
  readonly exitCode: number | null;
  readonly total: number;
  readonly failed: number;
  readonly failedNames: readonly string[];
}

export interface GateVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

export const GATE_SUITES: readonly string[];
export const DEFAULT_COPIES: number;
export const POSTGRES_SETTINGS: Readonly<Record<string, string>>;
export function postgresArguments(): string[];
export function findDeadlocks(log: string): Deadlock[];
export function countLockWaits(log: string): number;
export function planCopies(options: {
  readonly copies: number;
  readonly databaseUrl: string;
  readonly outputDirectory: string;
  readonly suites?: readonly string[];
}): CopyPlan[];
export function summarizeCopy(
  copy: number,
  exitCode: number | null,
  reportJson: string | undefined,
): CopySummary;
export function gateVerdict(options: {
  readonly deadlocks: readonly Deadlock[];
  readonly copies: readonly CopySummary[];
}): GateVerdict;
export function formatReport(options: {
  readonly deadlocks: readonly Deadlock[];
  readonly lockWaits: number;
  readonly copies: readonly CopySummary[];
  readonly verdict: GateVerdict;
}): string;
