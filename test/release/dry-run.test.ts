import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PACKAGE_DIRECTORIES } from "../../scripts/package-directories.mjs";
import { tarballName } from "../../scripts/release-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");

interface Manifest {
  readonly name: string;
  readonly version: string;
}

interface ScriptResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function manifest(directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8")) as Manifest;
}

const version = manifest(".").version;
const candidate = `v${version}-rc.1`;
const tarballs = PACKAGE_DIRECTORIES.map((directory) => tarballName(manifest(directory)));

let workspace: string;
let packed: string;
let npmLog: string;

function run(
  script: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): ScriptResult {
  return spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${path.join(workspace, "bin")}${path.delimiter}${process.env["PATH"] ?? ""}`,
      NPM_LOG: npmLog,
      ...env,
    },
  });
}

function npmCalls(): string[] {
  return existsSync(npmLog) ? readFileSync(npmLog, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "dee-dry-run-"));
  packed = path.join(workspace, "packed");
  npmLog = path.join(workspace, "npm.log");
  mkdirSync(packed);
  mkdirSync(path.join(workspace, "bin"));
  const npm = path.join(workspace, "bin", "npm");
  writeFileSync(npm, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$NPM_LOG"\n');
  chmodSync(npm, 0o755);
  for (const tarball of tarballs) {
    writeFileSync(path.join(packed, tarball), "");
  }
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("the scripts of the release workflow in a dry run of the current version", () => {
  it("plans a manual run with a pre-release tag as a dry run", () => {
    const result = run("release-plan.mjs", [], {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF_NAME: "main",
      INPUT_TAG: candidate,
    });

    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split("\n")).toEqual([
      `tag=${candidate}`,
      `version=${version}-rc.1`,
      "npm_tag=next",
      "dry_run=true",
    ]);
  });

  it("prints no plan for a manual run with the release tag", () => {
    const result = run("release-plan.mjs", [], {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF_NAME: "main",
      INPUT_TAG: `v${version}`,
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("needs a pre-release tag");
  });

  it("hands every package to npm in dependency order with --dry-run and the next tag", () => {
    const result = run("publish-packages.mjs", [packed, candidate, "--dry-run"]);

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(npmCalls()).toEqual(
      tarballs.map(
        (tarball) =>
          `publish ${path.join(packed, tarball)} --access public --provenance --tag next --dry-run`,
      ),
    );
  });

  it("calls npm for no package when the last tarball is missing", () => {
    const last = tarballs.at(-1) ?? "";
    rmSync(path.join(packed, last));

    const result = run("publish-packages.mjs", [packed, candidate, "--dry-run"]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${last} is missing`);
    expect(npmCalls()).toEqual([]);
  });

  it("calls npm for no package when the tag names another version", () => {
    const result = run("publish-packages.mjs", [packed, "v99.0.0-rc.1", "--dry-run"]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`package version ${version} does not match tag v99.0.0-rc.1`);
    expect(npmCalls()).toEqual([]);
  });

  it("writes the same notes for the candidate and for the release", () => {
    const dryRun = run("release-notes.mjs", [candidate]);
    const release = run("release-notes.mjs", [`v${version}`]);

    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout.trim()).not.toBe("");
    expect(dryRun.stdout).toBe(release.stdout);
  });
});
