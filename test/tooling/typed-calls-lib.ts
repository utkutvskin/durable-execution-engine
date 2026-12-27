import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..", "..");

/**
 * The context methods that take a definition where they also take a name.
 */
export const DEFINITION_METHODS: ReadonlySet<string> = new Set([
  "step",
  "startChild",
  "executeChild",
  "waitForSignal",
  "setQueryHandler",
]);

/**
 * A piece of TypeScript and where it came from. `file` is relative to the
 * repository and `line` is the line of the file its text starts on.
 */
export interface Snippet {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/**
 * How the first argument of a call names what it calls: by a string, by a
 * definition, or by something whose type the compiler could not find.
 */
export type Naming = "string" | "definition" | "unresolved";

/**
 * One call of a method in `DEFINITION_METHODS`.
 */
export interface NamedCall {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly naming: Naming;
}

function compilerOptions(): ts.CompilerOptions {
  const config: unknown = ts.readConfigFile(path.join(root, "tsconfig.base.json"), (file) =>
    readFileSync(file, "utf8"),
  ).config;
  return {
    ...ts.convertCompilerOptionsFromJson(
      (config as { compilerOptions: unknown }).compilerOptions,
      root,
    ).options,
    composite: false,
    incremental: false,
    declaration: false,
    declarationMap: false,
    noEmit: true,
  };
}

function namingOf(type: ts.Type): Naming {
  if (type.isUnion()) {
    const parts = type.types.map(namingOf);
    return parts.find((part) => part !== "definition") ?? "definition";
  }
  if ((type.flags & ts.TypeFlags.StringLike) !== 0) {
    return "string";
  }
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
    ? "unresolved"
    : "definition";
}

function callsIn(source: ts.SourceFile, checker: ts.TypeChecker, snippet: Snippet): NamedCall[] {
  const calls: NamedCall[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
      return;
    }
    const [name] = node.arguments;
    if (name === undefined || !DEFINITION_METHODS.has(node.expression.name.text)) {
      return;
    }
    const offset = source.getLineAndCharacterOfPosition(node.expression.name.getStart(source)).line;
    calls.push({
      file: snippet.file,
      line: snippet.line + offset,
      text: node.getText(source).split("\n")[0] ?? "",
      naming: namingOf(checker.getTypeAtLocation(name)),
    });
  };
  visit(source);
  return calls;
}

interface SnippetProgram {
  readonly program: ts.Program;
  readonly files: ReadonlyMap<string, Snippet>;
}

function programOf(snippets: readonly Snippet[]): SnippetProgram {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const files = new Map(
    snippets.map((snippet, index): [string, Snippet] => {
      const own = path.join(root, snippet.file);
      return snippet.file.endsWith(".ts") && existsSync(own)
        ? [own, snippet]
        : [path.join(root, "examples", "hello", "src", `snippet-${String(index)}.ts`), snippet];
    }),
  );
  const onDisk = {
    fileExists: host.fileExists.bind(host),
    getSourceFile: host.getSourceFile.bind(host),
    readFile: host.readFile.bind(host),
  };
  host.fileExists = (file) => files.has(file) || onDisk.fileExists(file);
  host.readFile = (file) => files.get(file)?.text ?? onDisk.readFile(file);
  host.getSourceFile = (file, languageVersion, ...rest) => {
    const snippet = files.get(file);
    return snippet === undefined
      ? onDisk.getSourceFile(file, languageVersion, ...rest)
      : ts.createSourceFile(file, snippet.text, languageVersion, true);
  };
  const program = ts.createProgram([...files.keys()], options, host);
  return { program, files };
}

/**
 * Finds every call in `snippets` that names a step, child, signal or query,
 * in the order of the snippets. The compiler decides what a string is, so a
 * constant that holds a name counts as one, also when another file exports
 * it. A snippet that is a whole TypeScript file is read at its own path, so
 * its imports resolve; any other is read as a file beside the hello example.
 */
export function namedCalls(snippets: readonly Snippet[]): NamedCall[] {
  const { program, files } = programOf(snippets);
  const checker = program.getTypeChecker();
  return [...files].flatMap(([file, snippet]) => {
    const source = program.getSourceFile(file);
    return source === undefined ? [] : callsIn(source, checker, snippet);
  });
}

/**
 * What the compiler reports about `snippet` with the options of the
 * repository, one message per error.
 */
export function compileErrors(snippet: Snippet): string[] {
  const { program, files } = programOf([snippet]);
  return [...files.keys()].flatMap((file) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(file))
      .map((found) => ts.flattenDiagnosticMessageText(found.messageText, " ")),
  );
}

function filesUnder(directory: string, extension: string): string[] {
  return readdirSync(path.join(root, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter((file) => !/(^|\/)(node_modules|dist)\//.test(file))
    .sort();
}

/**
 * Every TypeScript file of every example, tests included.
 */
export function exampleSnippets(): Snippet[] {
  return filesUnder("examples", ".ts").map((file) => ({
    file,
    line: 1,
    text: readFileSync(path.join(root, file), "utf8"),
  }));
}

/**
 * The TypeScript in one Markdown text: every `ts` block, and every inline
 * code span that calls one of `DEFINITION_METHODS`.
 */
export function markdownSnippets(file: string, markdown: string): Snippet[] {
  const snippets: Snippet[] = [];
  const call = new RegExp(`\\.(?:${[...DEFINITION_METHODS].join("|")})\\b.*\\(`);
  let block: { readonly language: string; readonly line: number; readonly lines: string[] } | null =
    null;
  for (const [index, text] of markdown.split("\n").entries()) {
    const fence = /^\s*```\s*(\w*)/.exec(text);
    if (block !== null && fence !== null) {
      if (/^(?:ts|typescript)$/.test(block.language)) {
        snippets.push({ file, line: block.line, text: block.lines.join("\n") });
      }
      block = null;
    } else if (block !== null) {
      block.lines.push(text);
    } else if (fence !== null) {
      block = { language: fence[1] ?? "", line: index + 2, lines: [] };
    } else {
      for (const [, code = ""] of text.matchAll(/`([^`]+)`/g)) {
        if (call.test(code)) {
          snippets.push({ file, line: index + 1, text: code });
        }
      }
    }
  }
  return snippets;
}

/**
 * The Markdown files a reader learns from: the README, the README of the
 * examples and the pages of `docs/`, without `docs/process/`, whose files
 * record what the code looked like on their date.
 */
export function guideFiles(): string[] {
  return ["README.md", "examples/README.md", ...filesUnder("docs", ".md")].filter(
    (file) => !file.startsWith("docs/process/"),
  );
}

/**
 * The TypeScript in every file of `guideFiles()`.
 */
export function guideSnippets(): Snippet[] {
  return guideFiles().flatMap((file) =>
    markdownSnippets(file, readFileSync(path.join(root, file), "utf8")),
  );
}
