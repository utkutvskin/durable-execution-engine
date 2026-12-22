import { describe, expect, it } from "vitest";
import {
  compareLiveWithReplay,
  compareStickyWithReplay,
  loadFixtureCases,
  SCHEDULES,
  type DifferentialCase,
} from "./live-replay-differential.ts";

const cases = loadFixtureCases();

function caseNamed(source: string): DifferentialCase {
  const found = cases.find((subject) => subject.source === source);
  if (found === undefined) {
    throw new Error(`no fixture named ${source}`);
  }
  return found;
}

const NEVER_LIVE = [
  "gate-cancel-1.json",
  "gate-event-1.json",
  "gate-failures-1.json",
  "gate-search-1.json",
  "gate-search-2.json",
  "gate-update-1.json",
];

describe("live and replay decide the same", () => {
  for (const subject of cases) {
    for (const schedule of SCHEDULES) {
      it(`decides "${subject.source}" the same live and replayed, fed ${schedule}`, async () => {
        const report = await compareLiveWithReplay(subject, schedule);
        expect(report.divergences).toEqual([]);
      });
    }

    it(`decides "${subject.source}" the same through the sticky decider at every prefix`, async () => {
      expect(await compareStickyWithReplay(subject)).toEqual([]);
    });
  }

  it("covers the gate, the ship-order and the upgrade fixtures", () => {
    const count = (matches: (source: string) => boolean): number =>
      cases.filter((subject) => matches(subject.source)).length;
    expect(count((source) => source.startsWith("gate-"))).toBeGreaterThanOrEqual(14);
    expect(count((source) => source.startsWith("ship-order-"))).toBeGreaterThanOrEqual(9);
    expect(count((source) => source.startsWith("upgrade-v0.1.1/"))).toBe(7);
  });

  it("leaves only the fixtures of features a live session cannot resume wholly to the replay", async () => {
    const neverLive: string[] = [];
    for (const subject of cases) {
      const report = await compareLiveWithReplay(subject, "each_event");
      if (report.liveDecisions === 0) {
        neverLive.push(subject.source);
      }
    }
    expect(neverLive).toEqual(NEVER_LIVE);
  });

  it("resumes one session through the whole of gate-live, up to the event that closed the run", async () => {
    const subject = caseNamed("gate-live-1.json");
    const report = await compareLiveWithReplay(subject, "each_decision");
    expect(report.liveDecisions).toBe(5);
    expect(report.resumedDecisions).toBe(4);
    expect(report.fallbacks).toBe(1);
  });
});
