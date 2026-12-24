import { beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "@dee/core";
import { createReadRouter, runKey, type Reader, type ReadRouter } from "./read-router.ts";

const primary = { name: "primary" } as unknown as Pool;
const replica = { name: "replica" } as unknown as Pool;
const missing = (): Error => new Error("missing");

describe("createReadRouter", () => {
  let now: number;
  let asked: Pool[];
  let router: ReadRouter;

  beforeEach(() => {
    now = 0;
    asked = [];
    router = createReadRouter(primary, {
      clock: { now: () => new Date(now) },
      readPool: replica,
      readYourWritesMs: 100,
    });
  });

  function readingFrom(
    ...holders: readonly Pool[]
  ): (reader: Reader) => Promise<string | undefined> {
    return ({ db }) => {
      asked.push(db);
      return Promise.resolve(holders.includes(db) ? "row" : undefined);
    };
  }

  it("asks the replica only, when it has the row", async () => {
    await router.readThrough("run:1", readingFrom(primary, replica), missing);
    expect(asked).toEqual([replica]);
  });

  it("asks the primary for a row the replica lacks, and fails when neither has it", async () => {
    expect(await router.readThrough("run:1", readingFrom(primary), missing)).toBe("row");
    expect(asked).toEqual([replica, primary]);
    await expect(router.readThrough("run:1", readingFrom(), missing)).rejects.toThrow("missing");
  });

  it("reads what was written from the primary until the time is up", () => {
    router.remember(runKey("1"));
    now = 99;
    expect(router.poolFor(runKey("1"))).toBe(primary);
    expect(router.poolFor(runKey("2"))).toBe(replica);
    now = 100;
    expect(router.poolFor(runKey("1"))).toBe(replica);
  });

  it("forgets the oldest writes first when it holds too many", () => {
    router.remember("oldest", "second");
    router.remember("oldest");
    router.remember(...Array.from({ length: 9_999 }, (_, index) => `run:${String(index)}`));
    expect(router.poolFor("second")).toBe(replica);
    expect(router.poolFor("oldest")).toBe(primary);
  });

  it("uses the primary for everything without a replica", async () => {
    const single = createReadRouter(primary, { clock: { now: () => new Date(now) } });
    await single.readThrough("run:1", readingFrom(primary), missing);
    expect(asked).toEqual([primary]);
    expect(single.poolFor("run:1")).toBe(primary);
  });
});
