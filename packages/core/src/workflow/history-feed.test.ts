import { describe, expect, it } from "vitest";
import { createHistoryFeed, type HistoryFeed } from "./history-feed.ts";

function logging(feed: HistoryFeed, log: string[], index: number, name: string): Promise<void> {
  return feed.completedAt(index, { fulfilled: true, value: name }).then((value) => {
    log.push(value);
  });
}

describe("createHistoryFeed", () => {
  it("settles results in history order, whatever order they were asked for in", async () => {
    const feed = createHistoryFeed();
    const log: string[] = [];
    void logging(feed, log, 7, "third");
    void logging(feed, log, 2, "first");
    void logging(feed, log, 5, "second");
    await feed.run();
    expect(log).toEqual(["first", "second", "third"]);
  });

  it("delivers a result asked for while an earlier one is handled before the later ones", async () => {
    const feed = createHistoryFeed();
    const log: string[] = [];
    void logging(feed, log, 1, "first").then(() => logging(feed, log, 3, "asked for late"));
    void logging(feed, log, 6, "last");
    await feed.run();
    expect(log).toEqual(["first", "asked for late", "last"]);
  });

  it("settles a result whose event was delivered already without another run", async () => {
    const feed = createHistoryFeed();
    const log: string[] = [];
    void logging(feed, log, 4, "delivered");
    await feed.run();
    await logging(feed, log, 2, "older");
    expect(log).toEqual(["delivered", "older"]);
  });

  it("rejects with the recorded error and knows the position of its own promises only", async () => {
    const feed = createHistoryFeed();
    const failed = feed.completedAt(3, { fulfilled: false, error: new Error("recorded") });
    await feed.run();
    await expect(failed).rejects.toThrow("recorded");
    expect(feed.positionOf(failed)).toBe(3);
    expect(feed.positionOf(Promise.resolve())).toBeUndefined();
  });

  it("checks a condition between two deliveries and settles it once", async () => {
    const feed = createHistoryFeed();
    const log: string[] = [];
    const condition = {
      predicate: () => log.includes("one"),
      settle: () => log.push("condition"),
    };
    feed.watch(condition);
    void logging(feed, log, 1, "one");
    void logging(feed, log, 2, "two");
    await feed.run();
    expect(log).toEqual(["one", "condition", "two"]);
    expect(feed.unwatch(condition)).toBe(false);
  });

  it("settles a condition with what its predicate threw and drops one that is unwatched", async () => {
    const feed = createHistoryFeed();
    const outcomes: unknown[] = [];
    const thrown = new Error("predicate");
    const settle = (outcome: unknown): unknown => outcomes.push(outcome);
    const dropped = { predicate: () => true, settle };
    feed.watch({
      predicate: () => {
        throw thrown;
      },
      settle,
    });
    feed.watch(dropped);
    expect(feed.unwatch(dropped)).toBe(true);
    await feed.run();
    expect(outcomes).toEqual([{ error: thrown }]);
  });
});
