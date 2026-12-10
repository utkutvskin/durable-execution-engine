import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, type Pool } from "@dee/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findPostgresBinaries,
  startScratchPostgres,
  type ScratchPostgres,
} from "./scratch-postgres.ts";

describe("scratch postgres server", () => {
  let server: ScratchPostgres;

  beforeAll(async () => {
    server = await startScratchPostgres();
  }, 60_000);

  afterAll(async () => {
    await server.close();
  });

  function connect(errors: Error[] = []): Pool {
    return createPool(
      { DATABASE_URL: server.url },
      { max: 1, onError: (error) => errors.push(error) },
    );
  }

  async function count(): Promise<number> {
    const pool = connect();
    try {
      const result = await pool.query<{ n: string }>("select count(*) as n from kept");
      return Number(result.rows[0]?.n);
    } finally {
      await pool.end();
    }
  }

  it("keeps committed rows across a fast and an immediate shutdown", async () => {
    const pool = connect();
    await pool.query("create table kept (n integer)");
    await pool.query("insert into kept values (1), (2)");
    await pool.end();
    await server.stop("fast");
    expect(server.running).toBe(false);
    await server.start();
    await expect(count()).resolves.toBe(2);
    await server.stop("immediate");
    await server.start();
    expect(server.running).toBe(true);
    await expect(count()).resolves.toBe(2);
  }, 60_000);

  it("breaks the connections that were open and accepts new ones once it is back", async () => {
    const errors: Error[] = [];
    const pool = connect(errors);
    const client = await pool.connect();
    await server.stop("immediate");
    await expect(client.query("select 1")).rejects.toThrow();
    client.release(true);
    await server.start();
    await expect(pool.query<{ one: number }>("select 1 as one")).resolves.toMatchObject({
      rows: [{ one: 1 }],
    });
    await pool.end();
  }, 60_000);

  it("rolls back a transaction that was open when the server stopped", async () => {
    const pool = connect();
    const client = await pool.connect();
    const before = await count();
    await client.query("begin");
    await client.query("insert into kept values (3)");
    await server.stop("fast");
    client.release(true);
    await server.start();
    await expect(count()).resolves.toBe(before);
    await pool.end();
  }, 60_000);

  it("takes its binaries from DEE_PG_BINDIR and refuses a directory without initdb", async () => {
    const found = findPostgresBinaries({});
    expect(findPostgresBinaries({ DEE_PG_BINDIR: found })).toBe(found);
    const empty = await mkdtemp(join(tmpdir(), "dee-no-initdb-"));
    try {
      expect(() => findPostgresBinaries({ DEE_PG_BINDIR: empty })).toThrow("holds no initdb");
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
