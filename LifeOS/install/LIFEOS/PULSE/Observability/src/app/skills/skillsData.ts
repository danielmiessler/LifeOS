// The facts /skills draws (Pulse ISA F44, ISC-1058), worked out from /api/wiki/skills: every skill, public or private,
// whether it has intents, how many trigger phrases route to it, and when it was last edited. Pure functions, so
// tests/glow-skills.test.tsx pins them without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

// enabled is false when Claude Code's skillOverrides turns the skill off; an older server omits it, and absent means on.
export interface SkillMeta { name: string; dir?: string; description: string; effort: string; hasIntents: boolean; enabled?: boolean; lastModified: string }
export interface Part { key: string; label: string; value: number; color: string }

// A skill is "private" purely by naming convention: its on-disk directory
// starts with "_" and the rest is all-caps (e.g. _EXAMPLE, _MY_TOOL).
// No skill names are hardcoded — whatever the user has that matches shows up.
export function isPrivateSkill(skill: Pick<SkillMeta, "name" | "dir">): boolean {
  const key = skill.dir ?? skill.name;
  return key.startsWith("_") && key === key.toUpperCase();
}

/** A skill's description as a reader's summary: what it does, without the routing clauses ("USE WHEN …", "NOT FOR …")
 *  that only steer requests to it; empty when the description is nothing but those clauses. Pure. */
export function skillSummary(description: string): string {
  const head = description.split(/\s*\bUSE WHEN\b/i)[0]!.split(/\s*\bNOT FOR\b/i)[0]!.trim().replace(/[\s,;:—–-]+$/, "");
  return head && !/[.!?…]$/.test(head) ? head + "." : head;
}

/** How many trigger phrases a skill lists after "USE WHEN" (up to "NOT FOR"), comma-separated; 0 when it lists none. Pure. */
export function triggerCount(description: string): number {
  const m = /USE WHEN\s+([\s\S]*?)(?:\.\s*NOT FOR\b|NOT FOR\b|$)/i.exec(description);
  if (!m) return 0;
  return m[1]!.split(/,|\bOR\b/).map((s) => s.trim()).filter((s) => s.length > 1).length;
}

export type Age = "today" | "week" | "month" | "quarter" | "older";
export const AGE_WORD: Record<Age, string> = { today: "Edited today", week: "This week", month: "This month", quarter: "This quarter", older: "Older" };
export const AGE_COLOR: Record<Age, string> = { today: "var(--hand)", week: SERIES[2], month: SERIES[4], quarter: SERIES[5], older: "var(--slate)" };
export const AGES: readonly Age[] = ["today", "week", "month", "quarter", "older"];

/** How long ago a skill was last edited, as a band. Pure. */
export function ageBand(iso: string, now: Date): Age {
  const d = (now.getTime() - new Date(iso).getTime()) / 864e5;
  if (!Number.isFinite(d)) return "older";
  if (d < 1) return "today";
  if (d < 7) return "week";
  if (d < 30) return "month";
  if (d < 90) return "quarter";
  return "older";
}

/** Skills per edit-age band, newest first, only bands with any. Pure. */
export function ageParts(skills: readonly SkillMeta[], now: Date): Part[] {
  const n: Record<Age, number> = { today: 0, week: 0, month: 0, quarter: 0, older: 0 };
  for (const s of skills) n[ageBand(s.lastModified, now)]++;
  return AGES.filter((a) => n[a] > 0).map((a) => ({ key: a, label: AGE_WORD[a], value: n[a], color: AGE_COLOR[a] }));
}

/** Skills by how many trigger phrases they list, in bands. Pure. */
export function triggerBands(skills: readonly SkillMeta[]): Array<{ key: string; label: string; value: number }> {
  const bands = [["0", 0, 0], ["1–5", 1, 5], ["6–10", 6, 10], ["11–20", 11, 20], ["21–40", 21, 40], ["41+", 41, Infinity]] as const;
  return bands.map(([label, lo, hi]) => ({ key: label, label, value: skills.filter((s) => { const c = triggerCount(s.description); return c >= lo && c <= hi; }).length }));
}

/** A local calendar day as YYYY-MM-DD. */
export function dayKey(t: Date): string {
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}

/** Skills last edited on each of the last `days` local days, public and private apart. Pure. */
export function editsByDay(skills: readonly SkillMeta[], now: Date, days = 30): Array<{ day: string; pub: number; priv: number }> {
  const cols: Array<{ day: string; pub: number; priv: number }> = [];
  const at = new Map<string, { day: string; pub: number; priv: number }>();
  for (let i = days - 1; i >= 0; i--) {
    const c = { day: dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)), pub: 0, priv: 0 };
    cols.push(c);
    at.set(c.day, c);
  }
  for (const s of skills) {
    const t = new Date(s.lastModified);
    const c = Number.isFinite(t.getTime()) ? at.get(dayKey(t)) : undefined;
    if (!c) continue;
    if (isPrivateSkill(s)) c.priv++; else c.pub++;
  }
  return cols;
}

/** "3h ago", "5d ago": how long since a time. */
export function agoWords(iso: string, now: Date): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const h = ms / 36e5;
  if (h < 1) return "under an hour ago";
  if (h < 48) return Math.round(h) + "h ago";
  return Math.round(h / 24) + "d ago";
}
