/**
 * Health — are the measuring instruments alive? Checked before any number is trusted, because a stalled job can leave its downstream measurements stale.
 *
 * @version 1.2.0.0
 */
import { readFileSync } from "node:fs";
import { proofState, type ProofLog, type ProvableLike } from "./Proof";
export type InstrumentState = "ok" | "failing" | "stale" | "never";
export interface Instrument { id: string; kind: "agent-job" | "workflow" | "data" | "glance"; state: InstrumentState; last: string | null; detail: string }
export interface Job { id: string; kind: "agent-job" | "workflow"; maxHours: number }

/** The jobs that feed the Review. A job missing from its ledger reads "never", which is not an alarm. */
export const LEARNING_JOBS: Job[] = [
  // Errata daily (enrich, label, triage, its own state) and weekly (audit proposals) moved from agent jobs to workflows (current-ideal-delta F5).
  { id: "errata-daily", kind: "workflow", maxHours: 36 },
  { id: "errata-weekly", kind: "workflow", maxHours: 8 * 24 },
  { id: "prioritize", kind: "agent-job", maxHours: 6 },
  { id: "errata-misses-daily", kind: "workflow", maxHours: 36 },
  { id: "errata-impact-weekly", kind: "workflow", maxHours: 8 * 24 },
  { id: "ideal-reconcile", kind: "workflow", maxHours: 36 },
  { id: "ideal-recommend", kind: "workflow", maxHours: 36 },
  { id: "review-daily", kind: "workflow", maxHours: 36 },
  { id: "review-weekly", kind: "workflow", maxHours: 8 * 24 },
  { id: "review-monthly", kind: "workflow", maxHours: 32 * 24 },
];

export interface LastRun { ts: string; ok: boolean; detail?: string }

export function jobHealth(jobs: Job[], last: (job: Job) => LastRun | null, now: Date): Instrument[] {
  return jobs.map((job) => {
    const run = last(job);
    if (!run) return { id: job.id, kind: job.kind, state: "never", last: null, detail: "no run recorded" };
    const ageH = (now.getTime() - Date.parse(run.ts)) / 3_600_000;
    if (!run.ok) return { id: job.id, kind: job.kind, state: "failing", last: run.ts, detail: `last run failed${run.detail ? `: ${failureLine(run.detail)}` : ""}` };
    if (ageH > job.maxHours) return { id: job.id, kind: job.kind, state: "stale", last: run.ts, detail: `last success ${Math.round(ageH)}h ago (expected within ${job.maxHours}h)` };
    return { id: job.id, kind: job.kind, state: "ok", last: run.ts, detail: `ok ${Math.round(ageH)}h ago` };
  });
}

/** The line worth reading from a job's error tail: a named failed stage, else an error line, else the first line. Progress counters are noise. */
export function failureLine(detail: string): string {
  const lines = detail.split("\n").map((l) => l.trim()).filter((l) => l && !/^\S.*: \d+\/\d+ \(\d+ errors/.test(l));
  const pick = lines.find((l) => /failed stages/.test(l)) ?? lines.find((l) => /error|fail|timed out|exception/i.test(l) && !/\(0 errors/.test(l)) ?? lines[0] ?? detail;
  return pick.replace(/\s+/g, " ").slice(0, 200);
}

export function exchangesHealth(lastTs: string | null, now: Date, maxHours = 36): Instrument {
  if (!lastTs) return { id: "errata-exchanges", kind: "data", state: "never", last: null, detail: "no exchanges" };
  const ageH = (now.getTime() - Date.parse(lastTs)) / 3_600_000;
  return { id: "errata-exchanges", kind: "data", state: ageH > maxHours ? "stale" : "ok", last: lastTs, detail: `newest exchange ${Math.round(ageH)}h old` };
}

/**
 * Parses `Assay.ts status` text: `<caller>: mode=<mode> · rows(24h)=N · error_rate=X% · … · budget_skips=N`.
 * Callers under `minRows` are not judged. An error_rate of n/a (nothing was judged) fails only an enforcing caller with skips.
 * error_rate already excludes budget skips. A shadow caller's budget cap is its sample size, so skips never fail it;
 * an enforcing caller that skipped calls for budget did not make judgments it was meant to, so it reads failing.
 * A line without budget_skips (older output) counts as zero skips.
 */
export function glanceHealth(statusText: string, now: Date, opts: { maxErrorPct?: number; minRows?: number } = {}): Instrument[] {
  const maxErr = opts.maxErrorPct ?? 20, minRows = opts.minRows ?? 20;
  const out: Instrument[] = [];
  for (const m of statusText.matchAll(/^([\w.-]+): mode=(\S+) · rows\(24h\)=(\d+) · error_rate=([\d.]+%|n\/a)(?:.*? · budget_skips=(\d+))?/gm)) {
    const [, id, mode, rows, rate, skipText] = m;
    if (Number(rows) < minRows) continue;
    const skips = skipText === undefined ? 0 : Number(skipText);
    const judgedRate = rate !== "n/a";
    const outOfBudget = mode === "enforce" && skips > 0;
    if (!judgedRate && !outOfBudget) continue;
    const errFailing = judgedRate && parseFloat(rate) >= maxErr;
    const detail = (judgedRate ? `error rate ${rate} over ${rows} rows in 24h` : `no calls judged in ${rows} rows in 24h`) + (outOfBudget ? `; ran out of budget, ${skips} calls skipped in 24h` : "");
    out.push({ id: `glance:${id}`, kind: "glance", state: errFailing || outOfBudget ? "failing" : "ok", last: now.toISOString(), detail });
  }
  return out;
}

/** Instruments whose state differs from the last run's; only these reach Vigil. "never" is not news. */
export function healthChanges(prev: Record<string, InstrumentState>, current: Instrument[]): Instrument[] {
  return current.filter((i) => i.state !== "never" && (prev[i.id] ?? "ok") !== i.state);
}

/**
 * The fewest of the principal's complaints in the window that must carry any answer (a commit, an Upgrades record, a
 * fix or a closing reason) before loop-flow reads ok (ISC-260). Half, because a complaint acted on in its own session
 * gains a commit link the next day, so a working loop answers most complaints. A share below half means most complaints are unresolved.
 */
export const MIN_ANSWERED_SHARE = 0.5;

/** The slice of Journey.journey() loop-flow reads: complaints in the window and the share with any answer. */
export interface ComplaintFlow { total: number; answered_rate: number | null; window_days: number }

/**
 * Whether the improvement loop closes complaints (ISC-106, ISC-107, ISC-123, ISC-260). A change counts as
 * closed only when proved on its miss (F18). The share is proved over
 * provable: a change that cannot be replayed (owed) is counted apart, never in the denominator, and a provable
 * backlog with nothing proved reads stale. The window is changes applied or proved in the last `verifiedDays`.
 * Since F22 it also reads the principal's complaints (`complaints`, from Journey): under MIN_ANSWERED_SHARE of them
 * answered reads stale, and with no complaint reading at all it reads stale too, so Upgrades counts alone never read ok.
 */
export function flowHealth(upgrades: Array<ProvableLike & { created: string; notes?: string[] }>, now: Date, opts: { verifiedDays?: number; filedDays?: number; minShare?: number; log?: ProofLog; complaints?: ComplaintFlow | null; minAnswered?: number } = {}): Instrument {
  const verifiedDays = opts.verifiedDays ?? 28, filedDays = opts.filedDays ?? 7, minShare = opts.minShare ?? 0.1;
  const since = (days: number) => now.getTime() - days * 86_400_000;
  const movedAt = (u: { notes?: string[] }, to: string) => (u.notes ?? []).map((n) => new RegExp(`^(\\S+) — ${to}\\b`).exec(n)?.[1]).filter((t): t is string => !!t).map(Date.parse).filter((t) => !Number.isNaN(t));
  const inWindow = upgrades.filter((u) => ["applied", "verified"].some((to) => movedAt(u, to).some((t) => t >= since(verifiedDays))));
  const by = { proved: 0, provable: 0, owed: 0 };
  for (const u of inWindow) {
    const s = proofState(u, opts.log ?? {}).state;
    if (s === "proved") by.proved++; else if (s === "provable") by.provable++; else if (s === "owed") by.owed++;
  }
  const provable = by.proved + by.provable;
  const filed = upgrades.filter((u) => Date.parse(u.created) >= since(filedDays)).length;
  const c = opts.complaints, minAnswered = opts.minAnswered ?? MIN_ANSWERED_SHARE;
  const answeredPct = (r: number) => `${Math.round(r * 100)}%`;
  const stalled = [
    !c && "no complaint reading",
    c && c.total > 0 && c.answered_rate !== null && c.answered_rate < minAnswered && `${answeredPct(c.answered_rate)} of ${c.total} complaints answered, under ${answeredPct(minAnswered)}`,
    by.proved === 0 && (provable ? `nothing proved in ${verifiedDays} days with ${by.provable} provable` : `nothing proved in ${verifiedDays} days and nothing provable`),
    by.proved > 0 && provable >= 10 && by.proved < provable * minShare && `under ${Math.round(minShare * 100)}% of provable changes proved`,
    filed === 0 && `nothing filed in ${filedDays} days`,
  ].filter(Boolean);
  return {
    id: "loop-flow", kind: "data", state: stalled.length ? "stale" : "ok", last: now.toISOString(),
    detail: `${c ? (c.total && c.answered_rate !== null ? `${answeredPct(c.answered_rate)} of ${c.total} complaints answered in ${c.window_days}d, ` : `no complaints in ${c.window_days}d, `) : ""}${by.proved} of ${provable} provable changes proved in ${verifiedDays}d (${by.owed} owed, counted apart), ${filed} filed in ${filedDays}d${stalled.length ? `: ${stalled.join(", ")}` : ""}`,
  };
}

/** The doctrine every session loads is real doctrine (ISC-108): the Algorithm's home (DoctrineCheck ALGORITHM_HOME,
 *  the Constitution since 2026-11-06) exists and passes doctrineRefusal(). */
export function doctrineHealth(doctrinePath: string, refusal: (content: string) => string | null): Instrument {
  const base = { id: "doctrine", kind: "data" as const, last: null };
  const name = doctrinePath.split("/").pop();
  let content: string;
  try { content = readFileSync(doctrinePath, "utf8"); } catch { return { ...base, state: "failing", detail: `${name}, the Algorithm's home, does not exist` }; }
  const why = refusal(content);
  return why ? { ...base, state: "failing", detail: `${name} is not doctrine: ${why}` } : { ...base, state: "ok", detail: `${name} is doctrine` };
}
