/**
 * The cassandra source's sample (Pulse ISA F67): a whole /api/cassandra answer for an install where no life risk is written
 * in TELOS (or only the release's "(sample)" placeholders) and the estate register was never set up. Five invented life
 * risks across security, money, continuity, health and work, each with what prevents, watches and answers it; the
 * register rows under them are the threatmodel sample's, and the hot risks and the unmapped finding are computed from the
 * achilles sample's open findings exactly as Cassandra computes them, so the three sampled pages agree.
 *
 * The register reads as a well-kept one (Pulse ISA F67: sample data never wears alarm styling): every risk medium or low,
 * most legs proven, no review past due, and no open critical or high finding, so nothing is hot or unmapped.
 *
 * Every title, scenario and reason is invented and belongs to no one. Drawn against a fixed anchor, the start of the
 * reader's current day, so every poll that day returns the same answer.
 */
import { anchorOf, entries } from "./achilles";
import { ESTATE, levelFor, reviewBy } from "./threatmodel";

type Written = "none" | "partial" | "have" | "unknown";
type Shown = "earned" | "rehearsed" | "partial" | "unearned" | "stale" | "none" | "unknown" | "outside";
type LegView = { written: Written; shown: Shown; reason: string };
type Leg = "prevent" | "detect" | "respond";

interface LifeRisk { id: string; title: string; domain: string; likelihood: number; impact: number; review_in: number; legs: Record<Leg, LegView> }

const leg = (written: Written, shown: Shown, reason: string): LegView => ({ written, shown, reason });

const LIFE: readonly LifeRisk[] = [
  { id: "R0", title: "An old password is reused on a new account", domain: "security", likelihood: 2, impact: 3, review_in: 20, legs: {
    prevent: leg("have", "earned", "the password manager makes every new password and flagged none reused this month"),
    detect: leg("have", "earned", "the weekly breach check ran on schedule and found nothing new"),
    respond: leg("partial", "partial", "a reset checklist is written; one step is still done by hand"),
  } },
  { id: "R1", title: "A large annual bill lands in a slow month", domain: "finance", likelihood: 2, impact: 3, review_in: 45, legs: {
    prevent: leg("have", "earned", "a bills buffer is set aside every month and is fully funded"),
    detect: leg("have", "earned", "a monthly cash check compares the buffer with the balance"),
    respond: leg("partial", "partial", "a short list of costs that can pause is written"),
  } },
  { id: "R2", title: "The laptop fails before the nightly backup runs", domain: "continuity", likelihood: 2, impact: 3, review_in: 30, legs: {
    prevent: leg("have", "earned", "a nightly backup to two places, both checked this week"),
    detect: leg("have", "rehearsed", "a restore drill ran last quarter with writes blocked"),
    respond: leg("have", "rehearsed", "the restore steps were walked through end to end this quarter"),
  } },
  { id: "R3", title: "Long desk days cut into sleep", domain: "health", likelihood: 3, impact: 2, review_in: 9, legs: {
    prevent: leg("partial", "partial", "a wind-down alarm most nights"),
    detect: leg("have", "earned", "sleep is tracked and the weekly review reads it"),
    respond: leg("partial", "partial", "a short reset plan for a run of short nights"),
  } },
  { id: "R4", title: "A side project loses momentum over the summer", domain: "work", likelihood: 2, impact: 2, review_in: 12, legs: {
    prevent: leg("partial", "partial", "a weekly hour is held for it"),
    detect: leg("have", "earned", "the weekly review notes when it was last touched"),
    respond: leg("none", "none", "no plan yet for handing it on"),
  } },
];

const COVERED = new Set<Shown>(["earned", "rehearsed", "partial"]);
const LEGS: Leg[] = ["prevent", "detect", "respond"];
const SHOWN: Shown[] = ["earned", "rehearsed", "partial", "unearned", "stale", "none", "unknown", "outside"];

function cassandra(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const brief = (e: (typeof ESTATE)[number]) => ({ id: e.id, title: e.title, level: levelFor(e.likelihood * e.impact), score: e.likelihood * e.impact, status: e.status });
  const lifeIds = new Set(LIFE.map((r) => r.id));
  // Hot and unmapped, as Cassandra joins them: an open critical or high finding hangs off its register row's life risk.
  const hot: Record<string, { hot: boolean; achilles: string[]; incidents: string[] }> = Object.fromEntries(LIFE.map((r) => [r.id, { hot: false, achilles: [], incidents: [] }]));
  const unmapped: string[] = [];
  for (const e of entries(anchor)) {
    if (!(e.status === "open" || e.status === "in_progress") || !(e.severity === "critical" || e.severity === "high")) continue;
    const parent = ESTATE.find((r) => r.id === e.risk_ref)?.telos_ref;
    if (parent && hot[parent]) { hot[parent]!.achilles.push(e.id); hot[parent]!.hot = true; } else unmapped.push(e.id);
  }
  const coverage = Object.fromEntries(LIFE.map((r) => [r.id, r.legs]));
  const byShown = Object.fromEntries(SHOWN.map((s) => [s, LIFE.reduce((n, r) => n + LEGS.filter((l) => r.legs[l].shown === s).length, 0)]));
  const tree = LIFE.map((r) => {
    const score = r.likelihood * r.impact;
    return {
      id: r.id, title: r.title, domain: r.domain, score, level: levelFor(score), review_by: reviewBy(anchor, r.review_in),
      coverage: r.legs, hot: hot[r.id], estate: ESTATE.filter((e) => e.telos_ref === r.id).map(brief),
    };
  });
  return {
    generated_at: new Date(anchor.getTime() + 6 * 3_600_000).toISOString(),
    observer: false,
    tree,
    unparented: ESTATE.filter((e) => !e.telos_ref || !lifeIds.has(e.telos_ref)).map(brief),
    unmapped,
    totals: { legs: LIFE.length * 3, covered: LIFE.reduce((n, r) => n + LEGS.filter((l) => COVERED.has(r.legs[l].shown)).length, 0), byShown },
    coverage,
    hot,
    validation: [],
  };
}

export const routes = {
  "/api/cassandra": cassandra,
};
