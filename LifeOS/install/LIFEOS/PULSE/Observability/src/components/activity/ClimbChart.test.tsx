// ClimbChart time axis: a run opened weeks before its first climb point still draws its climb across the whole width.
// Run from LIFEOS/PULSE/Observability: bun test src/components/activity/ClimbChart.test.tsx
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AlgorithmState } from "@/types/algorithm";
import { fmtDate, fmtDateTime } from "@/lib/time";
import ClimbChart from "./ClimbChart";

const OPENED = Date.parse("2026-01-05T12:00:00Z");
const FIRST = Date.parse("2026-03-09T12:00:00Z");
const LAST = Date.parse("2026-03-10T12:00:00Z");

function draw(variant: "full" | "mini", overrides: Partial<AlgorithmState> = {}): string {
  const state = {
    active: false, sessionId: "axis", taskDescription: "axis", currentPhase: "COMPLETE",
    phaseStartedAt: LAST, algorithmStartedAt: OPENED, criteria: [], agents: [], capabilities: [],
    progress: { done: 2, total: 3 }, tracked: true,
    climb: [{ ts: FIRST, done: 0, total: 2 }, { ts: LAST, done: 2, total: 3 }],
    ...overrides,
  } as AlgorithmState;
  return renderToStaticMarkup(createElement(ClimbChart, { state, variant }));
}
const pointXs = (markup: string): number[] => [...markup.matchAll(/<circle[^>]* cx="(-?[\d.]+)"/g)].map((m) => Number(m[1]));

describe("ClimbChart time axis", () => {
  for (const [variant, width, pad] of [["full", 720, 14], ["mini", 128, 2]] as const) {
    test(`${variant}: the first point sits at the left edge and the last at the right`, () => {
      expect(pointXs(draw(variant))).toEqual([pad, width - pad]);
    });
  }

  test("the full chart says when the run started, only when that was another day", () => {
    expect(draw("full")).toContain(`started ${fmtDate(OPENED)}`);
    expect(draw("full", { algorithmStartedAt: FIRST - 60_000 })).not.toContain("started ");
  });

  test("no +n covers the counts at the left edge; later growth keeps its +n", () => {
    const markup = draw("full");
    expect(markup).not.toContain(">+2<");
    expect(markup).toContain(">+1<");
  });

  test("a run with one point and nothing after it keeps the run's start as its axis", () => {
    const markup = draw("full", { climb: [{ ts: FIRST, done: 1, total: 3 }] });
    expect(pointXs(markup)).toEqual([706]);
    expect(markup).not.toContain("started ");
  });

  test("work before the first criterion keeps its bars, and the ribbon says where it begins", () => {
    const opened = LAST - 30 * 60_000;
    const ribbon = Array.from({ length: 30 }, (_, i) => ({ t: opened + i * 60_000, e: 1, b: 0, v: 0, d: 0, o: 0 }));
    const climb = [{ ts: LAST - 3 * 60_000, done: 0, total: 2 }, { ts: LAST, done: 2, total: 2 }];
    const markup = draw("full", { algorithmStartedAt: opened, climb, activity: { state: null, lastTool: null, lastTs: null, ribbon } });
    const bars = [...markup.matchAll(/<rect x="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(bars).toHaveLength(30);
    expect(bars[0]).toBe(14);
    expect(pointXs(markup)).toEqual([14, 706]);
    expect(markup).toContain(`activity from ${fmtDateTime(opened)}`);
  });

  test("a run opened ten days ago spreads its last half hour over the ribbon and names the first bar's time", () => {
    const first = LAST - 30 * 60_000;
    const ribbon = Array.from({ length: 30 }, (_, i) => ({ t: first + i * 60_000, e: 1, b: 0, v: 0, d: 0, o: 0 }));
    const activity = { state: null, lastTool: null, lastTs: null, ribbon };
    const markup = draw("full", { algorithmStartedAt: LAST - 10 * 86_400_000, activity });
    expect(markup).toContain(`activity from ${fmtDateTime(first)}`);
    expect(markup).toContain(`<rect x="14"`);
    expect(draw("full", { activity: { ...activity, ribbon: [] } })).not.toContain("activity from");
  });

  for (const active of [false, true]) {
    test(`after the clock was set back no point falls outside the chart (${active ? "live" : "finished"} run)`, () => {
      const from = active ? Date.now() : LAST;
      const climb = [2, 3, 1, 0].map((hour, i) => ({ ts: from + hour * 3_600_000, done: i, total: 4 }));
      for (const [variant, width, pad] of [["full", 720, 14], ["mini", 128, 2]] as const) {
        const xs = pointXs(draw(variant, { active, climb, algorithmStartedAt: from + 2 * 3_600_000 }));
        expect(xs).toHaveLength(4);
        expect(Math.min(...xs)).toBeGreaterThanOrEqual(pad);
        expect(Math.max(...xs)).toBeLessThanOrEqual(width - pad);
      }
    });
  }

  test("a run with no points draws without a label", () => {
    expect(draw("full", { climb: [], progress: { done: 0, total: 0 } })).not.toContain("started ");
  });
});
