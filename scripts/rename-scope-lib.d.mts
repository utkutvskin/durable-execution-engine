export interface ScopeRename {
  readonly from: string;
  readonly to: string;
  readonly changed: readonly string[];
  readonly reports: readonly { readonly from: string; readonly to: string }[];
}

export const RECORDS: readonly string[];
export function isRecord(file: string): boolean;
export function assertScope(scope: string): void;
export function renameScopeInText(text: string, from: string, to: string): string;
export function currentScope(root: string): string;
export function renameScope(root: string, scope: string): Promise<ScopeRename>;
