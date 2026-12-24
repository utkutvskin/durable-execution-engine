import type { Rule } from "eslint";

/**
 * The length above which a function is reported as a warning.
 */
export const WARN_ABOVE_LINES = 150;

/**
 * The length above which a function fails the lint.
 */
export const FAIL_ABOVE_LINES = 300;

interface AstNode {
  readonly type: string;
  readonly parent?: AstNode | null;
  readonly callee?: AstNode;
  readonly object?: AstNode;
  readonly name?: unknown;
}

function isSuiteCallback(node: AstNode): boolean {
  let called = node.parent?.type === "CallExpression" ? node.parent.callee : undefined;
  while (called?.type === "CallExpression" || called?.type === "MemberExpression") {
    called = called.type === "CallExpression" ? called.callee : called.object;
  }
  return called?.type === "Identifier" && called.name === "describe";
}

function functionLengthRule(max: number): Rule.RuleModule {
  return {
    meta: {
      type: "suggestion",
      schema: [],
      messages: { tooLong: "this function has {{lines}} lines, more than {{max}}; split it" },
    },
    create(context) {
      const check = (node: Rule.Node): void => {
        const lines = node.loc == null ? 0 : node.loc.end.line - node.loc.start.line + 1;
        if (lines > max && !isSuiteCallback(node)) {
          context.report({
            node,
            messageId: "tooLong",
            data: { lines: String(lines), max: String(max) },
          });
        }
      };
      return {
        FunctionDeclaration: check,
        FunctionExpression: check,
        ArrowFunctionExpression: check,
      };
    },
  };
}

/**
 * The function length limits, blank lines and comments included. They are two
 * rules because ESLint gives a rule one severity: `long-function` warns above
 * `WARN_ABOVE_LINES` and `oversized-function` fails above `FAIL_ABOVE_LINES`.
 * The callback of a `describe` block is left out: it groups tests, and each
 * test and helper in it is measured on its own.
 */
export default {
  rules: {
    "long-function": functionLengthRule(WARN_ABOVE_LINES),
    "oversized-function": functionLengthRule(FAIL_ABOVE_LINES),
  },
};
