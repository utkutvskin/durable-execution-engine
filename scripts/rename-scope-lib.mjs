import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { format, getFileInfo, resolveConfig } from "prettier";
import { reportFileName } from "./api-report-lib.mjs";
import { listRepositoryFiles } from "./doc-links-lib.mjs";
import { PACKAGE_DIRECTORIES } from "./package-directories.mjs";

const SCOPE = /^@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The files and directories a rename leaves alone, because they record what a
 * past day did or belong to the owner.
 */
export const RECORDS = ["STATE.md", "docs/BACKLOG.md", "docs/process/"];

/**
 * Whether `file`, a path from the root of the repository, is one of the records
 * a rename leaves alone.
 */
export function isRecord(file) {
  return RECORDS.some((record) =>
    record.endsWith("/") ? file.startsWith(record) : file === record,
  );
}

/**
 * Fails when `scope` is not an npm scope with its `@`, such as `@acme`.
 */
export function assertScope(scope) {
  if (!SCOPE.test(scope)) {
    throw new Error(
      `"${scope}" is not an npm scope (expected @name in lowercase letters, digits and inner hyphens)`,
    );
  }
}

/**
 * Replaces the scope `from` with `to` in `text`. A longer name that only starts
 * with `from`, and an address with `from` behind its `@`, stay.
 */
export function renameScopeInText(text, from, to) {
  return text.replace(new RegExp(`(?<![\\w.-])${from}(?![\\w-])`, "g"), () => to);
}

function packageNames(root) {
  return PACKAGE_DIRECTORIES.map(
    (directory) =>
      JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8")).name,
  );
}

/**
 * The one scope the published packages of the repository at `root` carry.
 */
export function currentScope(root) {
  const scopes = [...new Set(packageNames(root).map((name) => name.split("/")[0]))];
  if (scopes.length !== 1) {
    throw new Error(`the published packages carry more than one scope: ${scopes.join(", ")}`);
  }
  return scopes[0];
}

async function formatLikeRepository(root, file, text) {
  const target = path.join(root, file);
  const { ignored, inferredParser } = await getFileInfo(target, {
    ignorePath: path.join(root, ".prettierignore"),
  });
  if (ignored || inferredParser === null) {
    return text;
  }
  return format(text, { ...(await resolveConfig(target)), filepath: target });
}

function renameReports(root, from, to) {
  const renamed = [];
  for (const name of packageNames(root)) {
    const oldFile = `api-reports/${reportFileName(renameScopeInText(name, to, from))}`;
    const newFile = `api-reports/${reportFileName(name)}`;
    if (existsSync(path.join(root, oldFile))) {
      renameSync(path.join(root, oldFile), path.join(root, newFile));
      renamed.push({ from: oldFile, to: newFile });
    }
  }
  return renamed;
}

/**
 * Renames the scope of every package of the repository at `root` to `scope`:
 * the text of every file git tracks or would track except the records, formatted
 * again where Prettier formats it, and the file names of the API reports.
 */
export async function renameScope(root, scope) {
  assertScope(scope);
  const from = currentScope(root);
  if (from === scope) {
    throw new Error(`the packages already carry the scope ${scope}`);
  }
  const changed = [];
  for (const file of listRepositoryFiles(root).filter((name) => !isRecord(name))) {
    const target = path.join(root, file);
    const content = readFileSync(target);
    if (content.includes(0)) {
      continue;
    }
    const text = content.toString("utf8");
    const renamed = renameScopeInText(text, from, scope);
    if (renamed !== text) {
      writeFileSync(target, await formatLikeRepository(root, file, renamed));
      changed.push(file);
    }
  }
  return { from, to: scope, changed, reports: renameReports(root, from, scope) };
}
