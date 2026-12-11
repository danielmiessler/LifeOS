// The facts /conduit draws (Pulse ISA F44, ISC-1010), worked out from what /api/conduit/* returns: today's time by app
// and kind, each source's catch and how fresh it is, the hourly content read and the recent days. Pure functions, so
// tests/glow-conduit.test.tsx pins them without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export type Kind = "creation" | "consumption" | "neutral";
export interface Block { label: string; kind: Kind; minutes: number }
export interface DailyRecord {
  date: string;
  conduitVersion: string;
  totalMinutes: number;
  creationMinutes: number;
  consumptionMinutes: number;
  neutralMinutes: number;
  blocks: Block[];
  commits: number;
  sessions: number;
}
export interface SourceStatus {
  id: string; label: string; captures: string; eventType: string;
  enabled: boolean; pollIntervalSec: number; eventsToday: number; lastEventTs: string | null;
}
export interface SourcesReport { pollIntervalSec: number; date: string; sources: SourceStatus[] }
export interface ContentType { label: string; share: number; evidence: string }
export interface Insight {
  available: boolean; date: string; generatedAt?: string; level?: string; model?: string;
  eventsConsidered?: number; narrative: string; contentTypes: ContentType[];
  /** True while an on-demand run is in flight server-side. public PR #1647, @elhoim */
  building?: boolean;
}
export interface Part { key: string; label: string; value: number; color: string }

export const KINDS: readonly Kind[] = ["creation", "consumption", "neutral"];
export const KIND_COLOR: Record<Kind, string> = { creation: SERIES[2], consumption: SERIES[5], neutral: "var(--slate)" };
export const KIND_WORD: Record<Kind, string> = { creation: "Creation", consumption: "Consumption", neutral: "Neutral" };

/** Minutes as "2h 18m". */
export const hm = (m: number) => `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`;

/** Creation's share of creation plus consumption, 0 to 100, rounded; 0 when neither has minutes. Pure. */
export function ratioPct(r: Pick<DailyRecord, "creationMinutes" | "consumptionMinutes">): number {
  const d = r.creationMinutes + r.consumptionMinutes;
  return d > 0 ? Math.round((r.creationMinutes / d) * 100) : 0;
}

/** The day's minutes by kind, creation first. Pure. */
export function kindParts(r: Pick<DailyRecord, "creationMinutes" | "consumptionMinutes" | "neutralMinutes">): Part[] {
  const v: Record<Kind, number> = { creation: r.creationMinutes, consumption: r.consumptionMinutes, neutral: r.neutralMinutes };
  return KINDS.map((k) => ({ key: k, label: KIND_WORD[k], value: Math.max(0, v[k] || 0), color: KIND_COLOR[k] }));
}

/** Each app block as a part of the day, coloured by its kind, the longest first. Pure. */
export function blockParts(blocks: readonly Block[]): Part[] {
  return [...blocks].sort((a, b) => b.minutes - a.minutes || a.label.localeCompare(b.label))
    .map((b) => ({ key: b.label, label: b.label, value: Math.max(0, b.minutes), color: KIND_COLOR[b.kind] ?? "var(--slate)" }));
}

export type Freshness = "fresh" | "late" | "stale" | "never" | "off";
export const FRESH_COLOR: Record<Freshness, string> = { fresh: SERIES[2], late: "var(--warn)", stale: "var(--flare)", never: "var(--pewter)", off: "var(--slate)" };
export const FRESH_WORD: Record<Freshness, string> = { fresh: "fresh", late: "late", stale: "stale", never: "nothing yet", off: "off" };

/** How fresh a source's last catch is against its poll: within two polls fresh, within an hour late, older stale. Pure. */
export function freshness(s: Pick<SourceStatus, "enabled" | "lastEventTs" | "pollIntervalSec">, now: Date): Freshness {
  if (!s.enabled) return "off";
  if (!s.lastEventTs) return "never";
  const t = new Date(s.lastEventTs).getTime();
  if (!Number.isFinite(t)) return "never";
  const age = (now.getTime() - t) / 1000;
  if (age <= Math.max(2 * s.pollIntervalSec, 300)) return "fresh";
  if (age <= 3600) return "late";
  return "stale";
}

/** "1m ago", "3h ago": how long since a time. */
export function ago(ts: string | null | undefined, now: Date): string {
  if (!ts) return "never";
  const then = new Date(ts).getTime();
  if (Number.isNaN(then)) return "never";
  const s = Math.max(0, Math.round((now.getTime() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/** Today and the recent days in one list, oldest first, today last and never twice. Pure. */
export function daysWithToday(recent: readonly DailyRecord[], today: DailyRecord | null): DailyRecord[] {
  const byDate = new Map<string, DailyRecord>();
  for (const r of recent) byDate.set(r.date, r);
  if (today) byDate.set(today.date, today);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** A YYYY-MM-DD day as "Sat 28". */
/** A YYYY-MM-DD day's month, short ("Nov"); the input itself when it does not parse. Pure. */
export function monthShort(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(y!, (m ?? 1) - 1, d ?? 1);
  return Number.isFinite(t.getTime()) ? t.toLocaleDateString("en-GB", { month: "short" }) : date;
}

export function dayShort(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(y!, (m ?? 1) - 1, d ?? 1);
  return Number.isFinite(t.getTime()) ? t.toLocaleDateString("en-GB", { weekday: "short", day: "numeric" }) : date;
}
