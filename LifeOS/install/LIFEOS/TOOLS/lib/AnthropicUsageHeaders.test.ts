import { describe, expect, test } from "bun:test";
import { usageFromHeaders } from "./AnthropicUsageHeaders";

const P = "anthropic-ratelimit-unified-";

describe("usageFromHeaders", () => {
  test("header names are case-insensitive (Headers and plain records)", () => {
    const r = usageFromHeaders({ "Anthropic-RateLimit-Unified-7D-Utilization": "0.5", "ANTHROPIC-RATELIMIT-UNIFIED-5H-UTILIZATION": "0.25" });
    expect(r).toEqual({ ok: true, reading: { five_hour: { pct: 25, resets_at: null }, seven_day: { pct: 50, resets_at: null } } });
    const hd = new Headers();
    hd.set("Anthropic-Ratelimit-Unified-7d-Utilization", "0.1");
    const r2 = usageFromHeaders(hd);
    expect(r2.ok && r2.reading.seven_day.pct).toBe(10);
  });

  test("utilization is floored fraction*100, clamped to 0..100", () => {
    const f = (u: string) => {
      const r = usageFromHeaders({ [`${P}7d-utilization`]: u });
      return r.ok ? r.reading.seven_day.pct : -1;
    };
    expect(f("0.559")).toBe(55);
    expect(f("0.29")).toBe(28);
    expect(f("1.7")).toBe(100);
    expect(f("-0.4")).toBe(0);
  });

  test("NaN, Infinity and non-numeric utilization fail", () => {
    for (const bad of ["NaN", "Infinity", "-Infinity", "abc", ""]) {
      expect(usageFromHeaders({ [`${P}7d-utilization`]: bad }).ok).toBe(false);
    }
  });

  test("reset is epoch seconds as ISO, null when absent or not finite", () => {
    const base = { [`${P}7d-utilization`]: "0.5" };
    const r = usageFromHeaders({ ...base, [`${P}7d-reset`]: "1800000000" });
    expect(r.ok && r.reading.seven_day.resets_at).toBe("2027-01-15T08:00:00.000Z");
    for (const bad of [undefined, "", "soon", "NaN", "Infinity"]) {
      const rr = usageFromHeaders(bad === undefined ? base : { ...base, [`${P}7d-reset`]: bad });
      expect(rr.ok && rr.reading.seven_day.resets_at).toBe(null);
    }
  });

  test("7d utilization is required", () => {
    expect(usageFromHeaders({}).ok).toBe(false);
    expect(usageFromHeaders({ [`${P}5h-utilization`]: "0.5" }).ok).toBe(false);
    expect(usageFromHeaders({ [`${P}7d-reset`]: "1800000000" }).ok).toBe(false);
  });

  test("no 5h header at all gives five_hour null", () => {
    const r = usageFromHeaders({ [`${P}7d-utilization`]: "0.5" });
    expect(r.ok && r.reading.five_hour).toBe(null);
  });

  test("any 5h header without a finite 5h utilization fails", () => {
    const base = { [`${P}7d-utilization`]: "0.5" };
    expect(usageFromHeaders({ ...base, [`${P}5h-reset`]: "1800000000" }).ok).toBe(false);
    expect(usageFromHeaders({ ...base, [`${P}5h-status`]: "" }).ok).toBe(false);
    expect(usageFromHeaders({ ...base, [`${P}5h-utilization`]: "NaN" }).ok).toBe(false);
    const ok = usageFromHeaders({ ...base, [`${P}5h-utilization`]: "0.7", [`${P}5h-reset`]: "1800000000" });
    expect(ok.ok && ok.reading.five_hour).toEqual({ pct: 70, resets_at: "2027-01-15T08:00:00.000Z" });
  });

  test("window shape matches Window/LiveWindow (pct number, resets_at string|null)", () => {
    const r = usageFromHeaders({ [`${P}7d-utilization`]: "0.5", [`${P}7d-reset`]: "1800000000" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.keys(r.reading.seven_day).sort()).toEqual(["pct", "resets_at"]);
      expect(typeof r.reading.seven_day.pct).toBe("number");
      expect(typeof r.reading.seven_day.resets_at).toBe("string");
    }
  });
});
