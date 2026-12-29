import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, resolveConfig } from "prettier";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reportFileName } from "../../scripts/api-report-lib.mjs";
import { listRepositoryFiles } from "../../scripts/doc-links-lib.mjs";
import { PACKAGE_DIRECTORIES } from "../../scripts/package-directories.mjs";
import {
  RECORDS,
  assertScope,
  currentScope,
  isRecord,
  renameScope,
  renameScopeInText,
  type ScopeRename,
} from "../../scripts/rename-scope-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");
const TARGET = "@renamed-by-a-test";

interface Manifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

function readManifest(directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as Manifest;
}

describe("the scope in a text", () => {
  it("is renamed in imports, escaped patterns, versions, globs and prose", () => {
    const rename = (text: string): string => renameScopeInText(text, "@old", "@new-name");
    expect(rename('import { a } from "@old/core/internal";')).toBe(
      'import { a } from "@new-name/core/internal";',
    );
    expect(rename("/@old\\/\\w+/")).toBe("/@new-name\\/\\w+/");
    expect(rename("node_modules/@old/cli, `@old/*` and @old/core@0.2.1")).toBe(
      "node_modules/@new-name/cli, `@new-name/*` and @new-name/core@0.2.1",
    );
    expect(rename("the scope is @old.")).toBe("the scope is @new-name.");
  });

  it("stays in longer names, in addresses and without its at sign", () => {
    const text = "@older/a @old-b/a postgres://old:old@old:5432/old me@old.example old.history";
    expect(renameScopeInText(text, "@old", "@new")).toBe(text);
  });
});

describe("the name of a scope", () => {
  it.each(["@acme", "@a", "@a-1", "@0x"])("accepts %s", (scope) => {
    expect(() => {
      assertScope(scope);
    }).not.toThrow();
  });

  it.each(["acme", "@", "@Acme", "@acme/core", "@-acme", "@acme-", "@a b", "@a.b", ""])(
    "refuses '%s'",
    (scope) => {
      expect(() => {
        assertScope(scope);
      }).toThrow("is not an npm scope");
    },
  );
});

describe("a renamed copy of the repository", () => {
  const before = currentScope(root);
  let copy: string;
  let result: ScopeRename;

  function read(file: string): string {
    return readFileSync(path.join(copy, file), "utf8");
  }

  function runScript(...args: readonly string[]): { status: number | null; stderr: string } {
    return spawnSync(process.execPath, ["scripts/rename-scope.mjs", ...args], {
      cwd: copy,
      encoding: "utf8",
    });
  }

  beforeAll(async () => {
    copy = mkdtempSync(path.join(tmpdir(), "rename-scope-"));
    for (const file of listRepositoryFiles(root)) {
      mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      cpSync(path.join(root, file), path.join(copy, file));
    }
    execFileSync("git", ["init", "--quiet"], { cwd: copy });
    symlinkSync(path.join(root, "node_modules"), path.join(copy, "node_modules"));
    result = await renameScope(copy, TARGET);
  }, 120_000);

  afterAll(() => {
    rmSync(copy, { recursive: true, force: true });
  });

  it("names the old scope in no file but the records", () => {
    const stale = listRepositoryFiles(copy).filter((file) => {
      const text = read(file);
      return !isRecord(file) && renameScopeInText(text, before, "") !== text;
    });
    expect(stale).toEqual([]);
    expect(result).toMatchObject({ from: before, to: TARGET });
    expect(result.changed.length).toBeGreaterThan(200);
  });

  it("leaves the records as they are", () => {
    const records = listRepositoryFiles(root).filter(isRecord);
    expect(records.length).toBeGreaterThan(RECORDS.length);
    expect(
      records.filter((file) => read(file) !== readFileSync(path.join(root, file), "utf8")),
    ).toEqual([]);
  });

  it("carries the new scope in every manifest, in the lockfile and in the version group", () => {
    const manifests = listRepositoryFiles(copy)
      .filter((file) => /^(?:packages|apps|examples)\/[^/]+\/package\.json$/.test(file))
      .map((file) => readManifest(path.join(copy, path.dirname(file))));
    const names = manifests.map((manifest) => manifest.name);
    expect(names.filter((name) => !name.startsWith(`${TARGET}/`))).toEqual([]);

    const linked = [...manifests, readManifest(copy)].flatMap((manifest) =>
      Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })
        .filter(([, version]) => version.startsWith("workspace:"))
        .map(([name]) => name),
    );
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.filter((name) => !names.includes(name))).toEqual([]);

    const lockfile = read("pnpm-lock.yaml");
    expect(linked.filter((name) => !lockfile.includes(`'${name}':`))).toEqual([]);
    const { fixed } = JSON.parse(read(".changeset/config.json")) as { fixed: string[][] };
    expect([...(fixed[0] ?? [])].sort()).toEqual(
      PACKAGE_DIRECTORIES.map((directory) => readManifest(path.join(copy, directory)).name).sort(),
    );
  });

  it("moves every api report to the name of its package", () => {
    expect(result.reports).toHaveLength(PACKAGE_DIRECTORIES.length);
    for (const { from } of result.reports) {
      expect(existsSync(path.join(copy, from))).toBe(false);
    }
    for (const directory of PACKAGE_DIRECTORIES) {
      const { name } = readManifest(path.join(copy, directory));
      expect(read(`api-reports/${reportFileName(name)}`)).toContain(
        `## API Report File for "${name}"`,
      );
    }
  });

  it("is formatted again where the longer names no longer fit", async () => {
    const reformatted = result.changed.filter(
      (file) =>
        existsSync(path.join(copy, file)) &&
        read(file) !==
          renameScopeInText(readFileSync(path.join(root, file), "utf8"), before, TARGET),
    );
    expect(reformatted.length).toBeGreaterThan(0);
    const unformatted: string[] = [];
    for (const file of reformatted) {
      const filepath = path.join(copy, file);
      const options = { ...(await resolveConfig(filepath)), filepath };
      if (!(await check(read(file), options))) {
        unformatted.push(file);
      }
    }
    expect(unformatted).toEqual([]);
  });

  it("is refused by the script for the scope it already has, a wrong scope and no scope", () => {
    const same = runScript(TARGET);
    expect(same.status).toBe(1);
    expect(same.stderr).toBe(`the packages already carry the scope ${TARGET}\n`);
    const wrong = runScript("Acme");
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('"Acme" is not an npm scope');
    expect(runScript().status).toBe(2);
    expect(currentScope(copy)).toBe(TARGET);
  });
});
