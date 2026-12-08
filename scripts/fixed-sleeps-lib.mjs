import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * The heading in `docs/DEFERRED.md` under which every fixed sleep that may
 * stay in a test file is listed, one file per line with its count.
 */
export const ALLOW_LIST_HEADING = "## Fixed sleeps that stay in tests (day 68)";

const SCANNED_ROOTS = ["packages", "apps", "examples", "test"];
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", ".packed"]);
const TEST_FILE = /(\.test\.(ts|mts|js|mjs)|[/\\]test-(support|harness)\.ts)$/;
const TIMER_PROMISE_MODULES = new Set(["node:timers/promises", "timers/promises"]);

/**
 * Whether `file` is a test file or a test helper the guard reads.
 *
 * @param {string} file
 * @returns {boolean}
 */
export function isTestFile(file) {
  return TEST_FILE.test(file);
}

/**
 * Every test file under the scanned roots of `root`, relative to it with
 * forward slashes, sorted.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listTestFiles(root) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          walk(relative);
        }
      } else if (isTestFile(relative)) {
        found.push(relative);
      }
    }
  };
  for (const directory of SCANNED_ROOTS) {
    walk(directory);
  }
  return found.sort();
}

function isLoop(node) {
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

function isFunction(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function canLeaveEarly(body) {
  let found = false;
  const visit = (node) => {
    if (found || isFunction(node)) {
      return;
    }
    if (ts.isBreakStatement(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

function isCountOperand(node) {
  return ts.isIdentifier(node) || ts.isNumericLiteral(node) || ts.isPropertyAccessExpression(node);
}

function isCounterCondition(condition) {
  return (
    ts.isBinaryExpression(condition) &&
    [
      ts.SyntaxKind.LessThanToken,
      ts.SyntaxKind.LessThanEqualsToken,
      ts.SyntaxKind.GreaterThanToken,
      ts.SyntaxKind.GreaterThanEqualsToken,
    ].includes(condition.operatorToken.kind) &&
    isCountOperand(condition.left) &&
    isCountOperand(condition.right)
  );
}

function isPollingLoop(loop) {
  if (canLeaveEarly(loop.statement)) {
    return true;
  }
  if (ts.isForStatement(loop)) {
    return loop.condition !== undefined && !isCounterCondition(loop.condition);
  }
  if (ts.isWhileStatement(loop) || ts.isDoStatement(loop)) {
    return (
      !ts.isLiteralExpression(loop.expression) && loop.expression.kind !== ts.SyntaxKind.TrueKeyword
    );
  }
  return false;
}

function insidePollingLoop(node) {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (isLoop(parent) && isPollingLoop(parent)) {
      return true;
    }
  }
  return false;
}

function insidePromiseExecutor(node) {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (
      ts.isNewExpression(parent) &&
      ts.isIdentifier(parent.expression) &&
      parent.expression.text === "Promise"
    ) {
      return true;
    }
  }
  return false;
}

function calleeName(call) {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return `${callee.expression.getText()}.${callee.name.text}`;
  }
  return undefined;
}

function timerPromiseNames(source) {
  const names = new Set();
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      TIMER_PROMISE_MODULES.has(statement.moduleSpecifier.text)
    ) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          names.add(element.name.text);
        }
      }
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        names.add(`${bindings.name.text}.setTimeout`);
        names.add(`${bindings.name.text}.scheduler`);
      }
    }
  }
  return names;
}

/**
 * The fixed sleeps in one source file: a `setTimeout` that resolves a
 * `new Promise`, or a call to a function imported from
 * `node:timers/promises`, that is not inside a polling loop. A polling loop
 * can end on a condition: its body breaks, returns or throws, or its
 * condition is more than a counter compared with a bound. A sleep in such a
 * loop paces a poll and is not reported; a sleep in a loop that only counts
 * rounds is a fixed sleep.
 *
 * @param {string} text
 * @param {string} fileName
 * @returns {{ line: number; text: string }[]}
 */
export function findFixedSleeps(text, fileName) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const timerPromises = timerPromiseNames(source);
  const sleeps = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const isSleep =
        name !== undefined &&
        (timerPromises.has(name) ||
          ((name === "setTimeout" || name === "globalThis.setTimeout") &&
            node.arguments.length >= 2 &&
            insidePromiseExecutor(node)));
      if (isSleep && !insidePollingLoop(node)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        sleeps.push({ line: line + 1, text: node.getText(source) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sleeps;
}

/**
 * The allowed number of fixed sleeps per file, read from the list under
 * `ALLOW_LIST_HEADING` in `docs/DEFERRED.md`. Each entry is a line of the
 * form `` - `path` (count): reason ``.
 *
 * @param {string} markdown
 * @returns {Map<string, number>}
 */
export function parseAllowList(markdown) {
  const start = markdown.indexOf(ALLOW_LIST_HEADING);
  if (start === -1) {
    throw new Error(`docs/DEFERRED.md has no section "${ALLOW_LIST_HEADING}"`);
  }
  const rest = markdown.slice(start + ALLOW_LIST_HEADING.length);
  const end = rest.search(/\n## /);
  const section = end === -1 ? rest : rest.slice(0, end);
  const allowed = new Map();
  for (const match of section.matchAll(/^- `([^`]+)` \((\d+)\): \S/gm)) {
    allowed.set(match[1], Number(match[2]));
  }
  return allowed;
}

/**
 * Compares the sleeps found per file with the allowed counts. A file with
 * more sleeps than listed is a violation, and so is a listed file that has
 * fewer, so the list never keeps a stale allowance.
 *
 * @param {Map<string, { line: number; text: string }[]>} found
 * @param {Map<string, number>} allowed
 * @returns {string[]}
 */
export function checkFixedSleeps(found, allowed) {
  const problems = [];
  for (const [file, sleeps] of [...found.entries()].sort()) {
    const limit = allowed.get(file) ?? 0;
    if (sleeps.length > limit) {
      const where = sleeps.map((sleep) => `${file}:${String(sleep.line)} ${sleep.text}`);
      problems.push(
        `${file} has ${String(sleeps.length)} fixed sleeps outside a polling loop, ${String(limit)} allowed in docs/DEFERRED.md:\n  ${where.join("\n  ")}`,
      );
    }
  }
  for (const [file, limit] of [...allowed.entries()].sort()) {
    const count = found.get(file)?.length ?? 0;
    if (count < limit) {
      problems.push(
        `${file} is allowed ${String(limit)} fixed sleeps in docs/DEFERRED.md but has ${String(count)}; lower the count`,
      );
    }
  }
  return problems;
}

/**
 * Scans every test file under `root` and checks it against the allow list
 * in `root/docs/DEFERRED.md`.
 *
 * @param {string} root
 * @returns {{ found: Map<string, { line: number; text: string }[]>; problems: string[] }}
 */
export function scanFixedSleeps(root) {
  const found = new Map();
  for (const file of listTestFiles(root)) {
    const sleeps = findFixedSleeps(readFileSync(path.join(root, file), "utf8"), file);
    if (sleeps.length > 0) {
      found.set(file, sleeps);
    }
  }
  const allowed = parseAllowList(readFileSync(path.join(root, "docs", "DEFERRED.md"), "utf8"));
  return { found, problems: checkFixedSleeps(found, allowed) };
}
