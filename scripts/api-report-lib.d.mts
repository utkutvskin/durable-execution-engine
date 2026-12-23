export interface ApiReportOptions {
  readonly reportFolder: string;
  readonly tempFolder: string;
  readonly update?: boolean;
}

export interface DeclarationCounts {
  readonly stable: number;
  readonly experimental: number;
}

export interface ApiReportResult {
  readonly name: string;
  readonly reportFile: string;
  readonly changed: boolean;
  readonly ok: boolean;
  readonly errorCount: number;
  readonly declarations: DeclarationCounts;
}

export function reportFileName(packageName: string): string;
export function countDeclarations(report: string): DeclarationCounts;
export function checkApiReport(projectFolder: string, options: ApiReportOptions): ApiReportResult;
