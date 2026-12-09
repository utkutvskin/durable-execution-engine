export interface VerifyCopyPlan {
  readonly copy: number;
  readonly database: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: { readonly DATABASE_URL: string };
  readonly log: string;
}

export interface VerifyCopySummary {
  readonly copy: number;
  readonly exitCode: number | null;
  readonly ranTests: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly failedNames: readonly string[];
}

export interface LoadVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

export const DEFAULT_COPIES: number;
export const DEFAULT_CPUS: number;
export const POSTGRES_SETTINGS: Readonly<Record<string, string>>;
export function postgresArguments(): string[];
export function cpuList(cpus: number): string;
export function databaseName(copy: number): string;
export function databaseUrlFor(base: string, copy: number): string;
export function planVerifyCopies(options: {
  readonly copies: number;
  readonly cpus: number;
  readonly baseDatabaseUrl: string;
  readonly outputDirectory: string;
}): VerifyCopyPlan[];
export function summarizeVerifyCopy(
  copy: number,
  exitCode: number | null,
  log: string,
): VerifyCopySummary;
export function loadVerdict(copies: readonly VerifyCopySummary[]): LoadVerdict;
export function formatLoadReport(options: {
  readonly cpus: number;
  readonly copies: readonly VerifyCopySummary[];
  readonly verdict: LoadVerdict;
  readonly durationMs: number;
}): string;
