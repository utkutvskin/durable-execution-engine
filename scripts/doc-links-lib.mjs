import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const TEXT_FILE = /\.(?:md|ts|mts|mjs|js|json|sql|sh|yml|yaml)$/;
const DOCS_PATH = /(?<![\w/.-])(?:\.{1,2}\/)*(docs\/[\w./-]*\.(?:md|json))\b/g;
const REPOSITORY_URL =
  /github\.com\/utkutvskin\/durable-execution-engine\/(?:blob|tree)\/main\/([\w./-]*\w)/g;
const MARKDOWN_LINK = /\]\(([^)\s]+)\)/g;

/**
 * Finds every path that `text`, the content of `file`, names in this
 * repository, with its line: a path under `docs/` anywhere in the text, the
 * path of a GitHub address of this repository, and in a Markdown file the
 * target of a relative link, resolved from the directory of the file. A path
 * is reported once per line.
 */
export function findPaths(file, text) {
  const found = [];
  for (const [index, line] of text.split("\n").entries()) {
    const targets = new Set();
    const rest = file.endsWith(".md")
      ? line.replace(MARKDOWN_LINK, (link, target) => {
          if (/^(?:[a-z][a-z+.-]*:|#)/i.test(target)) {
            return link;
          }
          const [relative] = target.split("#");
          targets.add(path.posix.join(path.posix.dirname(file), relative));
          return "]";
        })
      : line;
    for (const pattern of [DOCS_PATH, REPOSITORY_URL]) {
      for (const [, target] of rest.matchAll(pattern)) {
        targets.add(target);
      }
    }
    found.push(...[...targets].map((target) => ({ file, line: index + 1, target })));
  }
  return found;
}

/**
 * Lists the files of the repository that git tracks or would track.
 */
export function listRepositoryFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && existsSync(path.join(root, file)));
}

/**
 * Lists the text files of the repository that git tracks or would track.
 */
export function listTextFiles(root) {
  return listRepositoryFiles(root).filter((file) => TEXT_FILE.test(file));
}

/**
 * Finds every path in the text files of the repository at `root` and the
 * ones among them that lead to nothing.
 */
export function checkDocLinks(root) {
  const paths = listTextFiles(root).flatMap((file) =>
    findPaths(file, readFileSync(path.join(root, file), "utf8")),
  );
  return { paths, broken: paths.filter(({ target }) => !existsSync(path.join(root, target))) };
}
