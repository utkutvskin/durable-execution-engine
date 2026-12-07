import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDatabaseUrl } from "./env.ts";
import { createIsolatedSchema, type IsolatedSchema } from "./test-harness.ts";

const run = promisify(execFile);
const CLI = path.join(import.meta.dirname, "cli.ts");

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function urlFor(schema: string): string {
  const url = new URL(resolveDatabaseUrl(process.env));
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

async function migrate(schema: string, ...args: string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      env: { ...process.env, DATABASE_URL: urlFor(schema), NODE_NO_WARNINGS: "1" },
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("the migrate command", () => {
  let isolated: IsolatedSchema;

  beforeEach(async () => {
    isolated = await createIsolatedSchema();
  });

  afterEach(async () => {
    await isolated.close();
  });

  it("prints the applied migrations on stdout and nothing on stderr", async () => {
    const result = await migrate(isolated.schema, "up");

    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toMatch(/^up: 0001_\w+, 0002_\w+, .*\n$/);
    const tables = await isolated.pool.query<{ count: string }>(
      "select count(*) from information_schema.tables where table_schema = $1 and table_name = 'workflow_runs'",
      [isolated.schema],
    );
    expect(tables.rows[0]?.count).toBe("1");
  });

  it("prints nothing to do when every migration is applied", async () => {
    await migrate(isolated.schema, "up");

    const again = await migrate(isolated.schema, "up");

    expect(again).toEqual({ code: 0, stdout: "up: nothing to do\n", stderr: "" });
  });

  it("exits with 1 and prints the usage on stderr for an unknown direction", async () => {
    const result = await migrate(isolated.schema, "sideways");

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('usage: migrate <up|down>, received "sideways"');
  });
});
