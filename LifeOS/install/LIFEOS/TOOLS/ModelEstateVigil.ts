/**
 * Model Estate → Vigil. Every model-estate run leaves one Vigil line, quiet runs included:
 * the Atlas model sync, the daily model sync, and the model advisor. Builders are pure so tests
 * check the exact event; emitSafe never lets a logging failure break the job it reports on.
 * Severity follows what the principal needs: info for a quiet run (Pulse), medium when something moved
 * or a new recommendation exists (the daily digest).
 */

import { randomUUID } from "node:crypto";
import { emitVigilEvent, type VigilEvent } from "./lib/VigilOptional";
import type { RegistryExport } from "./ModelEstate";

type Severity = VigilEvent["severity"];

export function estateEvent(e: {
  source: string; severity: Severity; title: string; summary: string; dedup: string;
  meta?: Record<string, string | number | boolean | null>;
}): VigilEvent {
  return {
    id: randomUUID(), source: e.source, ts: new Date().toISOString(), kind: "ai", severity: e.severity,
    title: e.title.slice(0, 140), summary: e.summary.slice(0, 1000), ref: null, url: null, // the event limits (REPLAY/lib/refuse.ts validateEvent); a longer text was refused whole and the line lost
    privacy_class: "personal", dedup_key: e.dedup, ...(e.meta ? { meta: e.meta } : {}),
  };
}

/** Emit, reporting rather than throwing: the job's own result matters more than its log line. False when Vigil is not installed. */
export function emitSafe(event: VigilEvent): boolean {
  try { return emitVigilEvent(event); }
  catch (err) { console.error(`vigil emit failed (${event.source}): ${(err as Error).message}`); return false; }
}

export type LaneMove = { lane: string; from: string; to: string };

/** Lanes whose id changed between two registry exports. Pure. */
export function laneMoves(before: RegistryExport | null, after: RegistryExport): LaneMove[] {
  if (!before) return [];
  return Object.values(after.lanes)
    .filter((e) => before.lanes[e.lane] && before.lanes[e.lane].id !== e.id)
    .map((e) => ({ lane: e.lane, from: before.lanes[e.lane].id, to: e.id }));
}

/** What the rest of a release-day run did after the moves (Model Estate ISA F6). Every field is optional: a quiet run has none. */
export interface SyncReport {
  /** New id → its price in plain words (`$2 in / $10 out`), or null when no price table bills it. */
  prices?: Record<string, string | null>;
  /** The registry commit (ISC-60): its short sha, or the reason it did not land. */
  commit?: { sha: string | null; error?: string };
  /** The tests that name a moved id (ISC-61). */
  tests?: { files: number; pass: number; fail: number; failing: string[] } | null;
  /** Gauntlet lanes a move created (ISC-64..66). */
  bench?: string[];
}

/** The moved lanes grouped by the id they moved to, so twelve OpenAI lanes moving to one Sol read as one move. Pure. */
function movesByTarget(moves: LaneMove[]): Array<{ to: string; from: string[]; lanes: string[] }> {
  const by = new Map<string, { to: string; from: Set<string>; lanes: string[] }>();
  for (const m of moves) { const g = by.get(m.to) ?? { to: m.to, from: new Set(), lanes: [] }; g.from.add(m.from); g.lanes.push(m.lane); by.set(m.to, g); }
  return [...by.values()].map((g) => ({ to: g.to, from: [...g.from], lanes: g.lanes }));
}

/** One line per daily model-sync run. A run that moved a lane names the moves, then the price, commit, tests and bench lanes it handled. */
export function modelSyncEvent(moves: LaneMove[], problems: string[], day: string, report: SyncReport = {}): VigilEvent {
  const moved = moves.map((m) => `${m.lane}: ${m.from} → ${m.to}`);
  const groups = movesByTarget(moves);
  const moveText = groups.map((g) => {
    const price = report.prices?.[g.to];
    return `${g.from.join(", ")} → ${g.to}${price ? ` (${price})` : ""} on ${g.lanes.length} lane${g.lanes.length === 1 ? "" : "s"}`;
  });
  const after: string[] = [];
  if (moves.length && report.commit) after.push(report.commit.sha ? `Committed ${report.commit.sha}.` : `Not committed: ${report.commit.error ?? "unknown"}.`);
  if (moves.length && report.tests) {
    const t = report.tests;
    after.push(t.fail ? `Tests naming them: ${t.pass} pass, ${t.fail} fail (${t.failing.slice(0, 3).join("; ")}${t.failing.length > 3 ? "; …" : ""}).` : `Tests naming them: all ${t.pass} pass.`);
  } else if (moves.length && report.tests === null) after.push("Tests naming them did not run.");
  if (moves.length && report.bench?.length) after.push(`New bench lane${report.bench.length === 1 ? "" : "s"}: ${report.bench.join(", ")}.`);
  return estateEvent({
    source: "model-sync",
    // Medium reaches the digest. High would route to a text, which Vigil sends only for text-trusted sources;
    // model-sync is not one yet (ISC-63, held for the principal), and an untrusted high lands in Pulse alone.
    severity: moves.length ? "medium" : problems.length ? "low" : "info",
    title: moves.length ? `Models moved: ${groups.map((g) => g.to).join(", ")}` : "Model sync ran: nothing moved",
    summary: [moves.length ? `Moved ${moveText.join("; ")}.` : "No lane moved.", ...after, ...problems].join(" "),
    dedup: `model-sync:${day}:${moved.join("|") || "none"}`,
    meta: { moved: moves.length, problems: problems.length, ...(report.commit?.sha ? { commit: report.commit.sha } : {}), ...(report.tests ? { tests_failed: report.tests.fail } : {}) },
  });
}

/** One line per Atlas sync that ran the model collectors. */
export function atlasModelsEvent(v: {
  counts: Record<string, number>; coverage: Record<string, { coverage: string; detail: string }>; snapshots: Array<{ behind: unknown[] }>;
}, ran: string[], runKey: string): VigilEvent {
  const gaps = Object.entries(v.coverage).filter(([s, c]) => ran.includes(s) && c.coverage !== "scanned");
  const oldCopies = v.snapshots.filter((s) => s.behind.length).length;
  return estateEvent({
    source: "atlas-models",
    severity: gaps.some(([, c]) => c.coverage === "unreadable") ? "low" : "info",
    title: `Model estate synced: ${v.counts.stale ?? 0} stale use(s)`,
    summary: `${v.counts.tracks ?? 0} tracking, ${v.counts.pinned ?? 0} pinned, ${v.counts["auto-moving"] ?? 0} auto-moving, ${v.counts.stale ?? 0} stale; ${oldCopies} worker(s) carry an old registry copy.` +
      (gaps.length ? ` Not fully read: ${gaps.map(([s, c]) => `${s} (${c.coverage})`).join(", ")}.` : " Every source read."),
    dedup: `atlas-models:${runKey}`,
    meta: { stale: v.counts.stale ?? 0, sources: ran.length, gaps: gaps.length, old_copies: oldCopies },
  });
}
