// The facts /ledger draws (Pulse ISA F44, ISC-1034), worked out from /api/ledger: the versions, every system update by
// kind and significance, the recent updates and estate deploys by day, and the deploys by project and outcome. Pure
// functions, so tests/glow-ledger.test.tsx pins them without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export interface Update { timestamp: string; title: string; significance: string | null; change_type: string | null; version: string | null; files: number }
export interface Deploy { ts: string; project: string; target: string; domain: string | null; sha: string | null; version: string | null; ok: boolean }
export interface LedgerPayload {
  generated_at: string;
  versions: { lifeos: string | null; algorithm: string | null; system_prompt: string | null };
  registry: {
    last_updated: string | null;
    total_updates: number | null;
    by_significance?: Record<string, number>;
    by_change_type?: Record<string, number>;
    recent: Update[];
  } | null;
  deploys: Deploy[];
  integrity: { last_run: { ts: string; exitCode: number; blocking: number; info?: number } | null; clean: boolean | null };
  drift: { ts: string; count: number; tag: string } | null;
  configured?: boolean;
  reason?: string;
  errors?: string[];
}
export interface Part { key: string; label: string; value: number; color: string }

export const SIG_ORDER = ["critical", "major", "moderate", "minor", "trivial"] as const;
export const SIG_COLOR: Record<string, string> = { critical: "var(--flare)", major: "var(--warn)", moderate: SERIES[4], minor: SERIES[3], trivial: "var(--slate)" };
export const sigColor = (s: string | null | undefined) => SIG_COLOR[s ?? ""] ?? "var(--pewter)";

const KIND_WORD: Record<string, string> = {
  skill_update: "Skills", hook_update: "Hooks", multi_area: "Several areas", structure_change: "Structure", tool_update: "Tools",
  doc_update: "Docs", config_update: "Config", workflow_update: "Workflows", intent_update: "Intents", bug_fix: "Bug fixes",
};
const KIND_COLORS = [SERIES[3], SERIES[4], SERIES[5], SERIES[2], SERIES[7], SERIES[1], "var(--slate)"];
/** A change type as words: "skill_update" → "Skills". */
export const kindWord = (k: string | null | undefined) => (k ? KIND_WORD[k] ?? k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "Unsorted");

/** Every update by kind, the biggest first; the long tail past the sixth folds into "Everything else". Pure. */
export function kindParts(byType: Record<string, number> | undefined): Part[] {
  const rows = Object.entries(byType ?? {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const head = rows.slice(0, 6).map(([k, v], i) => ({ key: k, label: kindWord(k), value: v, color: KIND_COLORS[i]! }));
  const rest = rows.slice(6).reduce((n, [, v]) => n + v, 0);
  return rest > 0 ? [...head, { key: "rest", label: "Everything else", value: rest, color: KIND_COLORS[6]! }] : head;
}

/** Every update by significance, most severe first, only those with any. Pure. */
export function sigParts(bySig: Record<string, number> | undefined): Part[] {
  return SIG_ORDER.filter((s) => (bySig?.[s] ?? 0) > 0).map((s) => ({ key: s, label: s.charAt(0).toUpperCase() + s.slice(1), value: bySig![s]!, color: SIG_COLOR[s]! }));
}

/** A local calendar day as YYYY-MM-DD. */
export function dayKey(t: Date): string {
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}

export interface DayCol { day: string; updates: Record<string, number>; updateCount: number; ok: number; fail: number }

/** The last `days` local days ending today: each day's recent updates by significance and deploys by outcome. Pure. */
export function byDay(updates: readonly Update[], deploys: readonly Deploy[], now: Date, days = 14): DayCol[] {
  const cols: DayCol[] = [];
  const at = new Map<string, DayCol>();
  for (let i = days - 1; i >= 0; i--) {
    const c: DayCol = { day: dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)), updates: {}, updateCount: 0, ok: 0, fail: 0 };
    cols.push(c);
    at.set(c.day, c);
  }
  for (const u of updates) {
    const t = new Date(u.timestamp);
    const c = Number.isFinite(t.getTime()) ? at.get(dayKey(t)) : undefined;
    if (!c) continue;
    const s = u.significance ?? "unsorted";
    c.updates[s] = (c.updates[s] ?? 0) + 1;
    c.updateCount++;
  }
  for (const d of deploys) {
    const t = new Date(d.ts);
    const c = Number.isFinite(t.getTime()) ? at.get(dayKey(t)) : undefined;
    if (!c) continue;
    if (d.ok) c.ok++; else c.fail++;
  }
  return cols;
}

/** Deploys by project, the busiest first, each with its fail count; temporary workflow folders (a leading dot) fold into one row. Pure. */
export function deploysByProject(deploys: readonly Deploy[]): Array<{ project: string; total: number; fail: number }> {
  const m = new Map<string, { project: string; total: number; fail: number }>();
  for (const d of deploys) {
    const name = d.project.startsWith(".") ? "Workflow runs" : d.project;
    const r = m.get(name) ?? { project: name, total: 0, fail: 0 };
    r.total++;
    if (!d.ok) r.fail++;
    m.set(name, r);
  }
  return [...m.values()].sort((a, b) => b.total - a.total || a.project.localeCompare(b.project));
}

export function timeAgo(iso: string | null | undefined, now: Date): string {
  if (!iso) return "—";
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
