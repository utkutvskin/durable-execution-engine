export interface RepositoryPath {
  readonly file: string;
  readonly line: number;
  readonly target: string;
}

export function findPaths(file: string, text: string): RepositoryPath[];
export function listRepositoryFiles(root: string): string[];
export function listTextFiles(root: string): string[];
export function checkDocLinks(root: string): {
  readonly paths: RepositoryPath[];
  readonly broken: RepositoryPath[];
};
