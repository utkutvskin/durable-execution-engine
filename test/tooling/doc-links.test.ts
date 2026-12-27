import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDocLinks, findPaths } from "../../scripts/doc-links-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");
const DOCS = "docs";

function targets(file: string, text: string): string[] {
  return findPaths(file, text).map((found) => found.target);
}

describe("the paths this repository names", () => {
  it("all lead to a file, and the moved reviews are named at their new place", () => {
    const { paths, broken } = checkDocLinks(root);
    expect(broken).toEqual([]);
    const named = new Set(paths.map((found) => found.target));
    expect(named).toContain(`${DOCS}/process/REVIEW.md`);
    expect(named).toContain(`${DOCS}/process/REVIEW-0.2.md`);
    expect(named).not.toContain(`${DOCS}/REVIEW.md`);
    expect(named).not.toContain(`${DOCS}/REVIEW-0.2.md`);
  });
});

describe("the search for paths", () => {
  it("finds a path in prose, in code and in a GitHub address of this repository", () => {
    const address = "https://github.com/utkutvskin/durable-execution-engine/blob/main";
    expect(targets("a.ts", `see \`${DOCS}/A.md\`, then ${DOCS}/B.md.`)).toEqual([
      `${DOCS}/A.md`,
      `${DOCS}/B.md`,
    ]);
    expect(targets("a.ts", `read("../../${DOCS}/A.md")`)).toEqual([`${DOCS}/A.md`]);
    expect(targets("a.md", `${address}/${DOCS}/A.md`)).toEqual([`${DOCS}/A.md`]);
  });

  it("resolves a relative Markdown link from the directory of its file", () => {
    const text = "one\n[a](../A.md#part) and [b](B.md)";
    expect(findPaths(`${DOCS}/process/C.md`, text)).toEqual([
      { file: `${DOCS}/process/C.md`, line: 2, target: `${DOCS}/A.md` },
      { file: `${DOCS}/process/C.md`, line: 2, target: `${DOCS}/process/B.md` },
    ]);
  });

  it("leaves out addresses of other sites, anchors and docs folders of other directories", () => {
    const text = `[a](https://example.com/${DOCS}/A.md) [b](#part) \`packages/x/${DOCS}/A.md\``;
    expect(targets("a.md", text)).toEqual([]);
  });
});

describe("scripts/doc-links.mjs", () => {
  let directory: string | undefined;

  afterEach(() => {
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
    directory = undefined;
  });

  it("exits with an error and names the line that still points at a moved file", () => {
    directory = mkdtempSync(path.join(tmpdir(), "dee-doc-links-"));
    mkdirSync(path.join(directory, "scripts"));
    mkdirSync(path.join(directory, DOCS, "process"), { recursive: true });
    for (const script of ["doc-links.mjs", "doc-links-lib.mjs"]) {
      copyFileSync(path.join(root, "scripts", script), path.join(directory, "scripts", script));
    }
    writeFileSync(path.join(directory, DOCS, "process", "OLD.md"), "moved\n");
    writeFileSync(path.join(directory, "README.md"), `title\n\n\`${DOCS}/OLD.md\`\n`);
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    const run = (): { status: number | null; stderr: string } =>
      spawnSync(process.execPath, ["scripts/doc-links.mjs"], {
        cwd: directory,
        encoding: "utf8",
      });

    const stale = run();
    writeFileSync(path.join(directory, "README.md"), `\`${DOCS}/process/OLD.md\`\n`);
    const fixed = run();

    expect(stale.status).toBe(1);
    expect(stale.stderr).toBe(`README.md:3 ${DOCS}/OLD.md\n`);
    expect(fixed.status).toBe(0);
  });
});
