import { describe, expect, it } from "vitest";
import type { WorkflowEvent } from "../packages/core/src/event-store/events.ts";
import type { WorkflowHandler } from "../packages/core/src/workflow/context.ts";
import { createLiveSession } from "../packages/core/src/workflow/live-session.ts";
import {
  compareLiveWithReplay,
  compareStickyWithReplay,
  loadFixtureCases,
  SCHEDULES,
  type DifferentialCase,
  type Divergence,
  type SessionFactory,
} from "./live-replay-differential.ts";

const cases = loadFixtureCases();

function caseNamed(source: string): DifferentialCase {
  const found = cases.find((subject) => subject.source === source);
  if (found === undefined) {
    throw new Error(`no fixture named ${source}`);
  }
  return found;
}

function sessionWith(
  changeHistory: (history: readonly WorkflowEvent[]) => readonly WorkflowEvent[],
): SessionFactory {
  return (handler, input, options) => {
    const session = createLiveSession(handler, input, options);
    return {
      get eventCount() {
        return session.eventCount;
      },
      advance: (history, triggeredAt) => session.advance(changeHistory(history), triggeredAt),
    };
  };
}

function sources(divergences: readonly Divergence[]): string[] {
  return [...new Set(divergences.map((divergence) => divergence.source))].sort();
}

function withHandler(subject: DifferentialCase, handler: WorkflowHandler): DifferentialCase {
  return { ...subject, handler };
}

async function divergencesOf(
  subjects: readonly DifferentialCase[],
  factory: SessionFactory = createLiveSession,
): Promise<readonly Divergence[]> {
  const found: Divergence[] = [];
  for (const subject of subjects) {
    for (const schedule of SCHEDULES) {
      found.push(...(await compareLiveWithReplay(subject, schedule, factory)).divergences);
    }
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
  "upgrade-v0.2.0/upgrade.tally",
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
    expect(count((source) => source.startsWith("upgrade-v0.2.0/"))).toBe(11);
  });

  it("leaves only the fixtures of features a live session cannot resume wholly to the replay", async () => {
    const neverLive: string[] = [];
    for (const subject of cases) {
      const report = await compareLiveWithReplay(subject, "each_event");
      if (report.liveDecisions === 0) {
        neverLive.push(subject.source.replace(`/${subject.runId}`, ""));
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

function recordedOtherwise(event: WorkflowEvent): WorkflowEvent | undefined {
  switch (event.type) {
    case "step_scheduled":
      return { ...event, stepType: `${event.stepType}-changed` };
    case "timer_started":
      return { ...event, durationMs: 1 };
    case "time_recorded":
      return { ...event, time: "2030-01-01T00:00:00.000Z" };
    default:
      return undefined;
  }
}

describe("a history another worker recorded differently", () => {
  it("is refused or followed alike, whichever recorded command of a fixture is changed", async () => {
    const changed = cases.flatMap((subject) =>
      subject.history.flatMap((event, index) => {
        const other = recordedOtherwise(event);
        return other === undefined
          ? []
          : [
              {
                ...subject,
                history: subject.history.map((kept, at) => (at === index ? other : kept)),
              },
            ];
      }),
    );
    expect(changed.length).toBeGreaterThan(30);
    expect(await divergencesOf(changed)).toEqual([]);
  });
});

describe("a planted divergence", () => {
  it("is found when a live session loses a step result", async () => {
    const losesResults = sessionWith((history) =>
      history.map((event) =>
        event.type === "step_completed" ? { ...event, result: null } : event,
      ),
    );
    expect(sources(await divergencesOf(cases, losesResults))).toEqual(
      expect.arrayContaining(["gate-live-1.json", "gate-loop-2.json", "ship-order-completed.json"]),
    );
  });

  it("is found when a live session does not see a signal", async () => {
    const deaf = sessionWith((history) =>
      history.map((event) =>
        event.type === "signal_received" ? { ...event, signalName: "lost" } : event,
      ),
    );
    expect(sources(await divergencesOf(cases, deaf))).toEqual([
      "gate-live-1.json",
      expect.stringContaining("upgrade-v0.1.1/upgrade.approval/"),
      expect.stringContaining("upgrade-v0.2.0/upgrade.approval/"),
    ]);
  });

  it("is found when a live session issues the commands of a decision in another order", async () => {
    const reorders: SessionFactory = (handler, input, options) => {
      const session = createLiveSession(handler, input, options);
      return {
        get eventCount() {
          return session.eventCount;
        },
        async advance(history, triggeredAt) {
          const advanced = await session.advance(history, triggeredAt);
          return advanced.status === "decided"
            ? {
                status: "decided",
                decision: {
                  ...advanced.decision,
                  commands: [...advanced.decision.commands].reverse(),
                },
              }
            : advanced;
        },
      };
    };
    expect(sources(await divergencesOf([caseNamed("gate-live-1.json")], reorders))).toEqual([
      "gate-live-1.json",
    ]);
  });

  it("is found when a live session decides where the replay refuses the history", async () => {
    const subject = caseNamed("ship-order-suspended-after-charge.json");
    const changed = withHandler(subject, (ctx) => ctx.step("charge-other-card", {}));
    const ignoresTheHistory: SessionFactory = (handler, input, options) => ({
      eventCount: 0,
      advance: () => createLiveSession(handler, input, options).advance([]),
    });
    expect(await divergencesOf([changed])).toEqual([]);
    expect(await divergencesOf([changed], ignoresTheHistory)).toContainEqual(
      expect.objectContaining({
        eventCount: 2,
        live: expect.objectContaining({ outcome: "suspended" }) as unknown,
        replay: expect.objectContaining({ threw: "NonDeterminismError" }) as unknown,
      }),
    );
  });

  it("is found when a workflow keeps state outside its context", async () => {
    const subject = caseNamed("ship-order-suspended-after-charge.json");
    let runs = 0;
    const leaky = withHandler(subject, async (ctx) => {
      runs += 1;
      await ctx.step("charge-card", { amount: 42 });
      return ctx.step("report", { runs });
    });
    const report = await compareLiveWithReplay(leaky, "each_decision");
    expect(report.divergences.map((divergence) => divergence.eventCount)).toEqual([3]);
  });
});
