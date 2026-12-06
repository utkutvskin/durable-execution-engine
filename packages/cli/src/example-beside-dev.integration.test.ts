import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedSchema, type IsolatedSchema } from "../../core/src/db/test-harness.ts";
import { urlForSchema } from "./test-support.ts";

const WF = fileURLToPath(new URL("../bin/wf.js", import.meta.url));
const HELLO = fileURLToPath(new URL("../../../examples/hello/src/index.ts", import.meta.url));

interface Spawned {
  readonly child: ChildProcessWithoutNullStreams;
  readonly lines: string[];
  readonly exited: Promise<number>;
}

function spawnWf(args: readonly string[], cwd: string, env: Record<string, string>): Spawned {
  const child = spawn(process.execPath, [WF, ...args], {
    cwd,
    env: { ...process.env, ...env },
  });
  const lines: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
  createInterface({ input: child.stderr }).on("line", (line) => lines.push(`stderr: ${line}`));
  const exited = new Promise<number>((resolve) => {
    child.on("close", (code) => {
      resolve(code ?? -1);
    });
  });
  return { child, lines, exited };
}

async function printed(process: Spawned, prefix: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const line = process.lines.find((entry) => entry.startsWith(prefix));
    if (line !== undefined) {
      return line;
    }
    if (Date.now() > deadline) {
      throw new Error(`"${prefix}" was not printed; output: ${process.lines.join(" | ")}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

describe("wf example beside a running wf dev", () => {
  let schema: IsolatedSchema;
  let env: Record<string, string>;
  let directory: string;
  let dev: Spawned;

  beforeAll(async () => {
    schema = await createIsolatedSchema();
    env = { DATABASE_URL: urlForSchema(schema.schema) };
    directory = await mkdtemp(path.join(tmpdir(), "wf-example-beside-dev-"));
    dev = spawnWf(
      ["dev", "--port", "0", "--module", HELLO, "--example", "payment-saga"],
      directory,
      env,
    );
    await printed(dev, "api and ui listening on ");
  }, 60_000);

  afterAll(async () => {
    dev.child.kill("SIGTERM");
    await dev.exited;
    await rm(directory, { recursive: true, force: true });
    await schema.close();
  });

  it("passes wf example all while wf dev runs in another process on the same database", async () => {
    const example = spawnWf(["example", "all"], directory, env);
    const code = await example.exited;
    expect(code, example.lines.join("\n")).toBe(0);
    expect(example.lines).toContain("ok: payment-saga");
    expect(example.lines).toContain("ok: etl-pipeline");
    expect(example.lines.filter((line) => line.includes("ExperimentalWarning"))).toEqual([]);
  }, 120_000);

  it("prints no experimental warning from wf dev once the ui has been served", async () => {
    const listening = await printed(dev, "api and ui listening on ");
    const url = listening.slice("api and ui listening on ".length).split(" ")[0] ?? "";
    const page = await fetch(`${url}/ui/`);
    expect(page.status).toBe(200);
    expect(dev.lines.filter((line) => line.includes("Warning"))).toEqual([]);
  });
});
