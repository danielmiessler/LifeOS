// The facts /share draws (Pulse ISA F44, ISC-986), worked out from the rows /api/share returns: files by kind and size,
// storage by kind, uploads by day, views and expiry. Pure functions of the rows and a clock, so
// tests/glow-share.test.tsx pins them without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";
import { kindOf, type Kind } from "./Preview";

export interface ShareRow {
  slug: string;
  filename: string;
  size: number;
  mime: string;
  created_at: string;
  expires_at: string | null;
  views: number;
  og: number;
  url: string;
}

/** Bytes in the decimal units the share CLI reports (1 KB = 1000 B). */
export function humanSize(bytes: number): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1000;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

export const KINDS: readonly Kind[] = ["image", "video", "text", "pdf", "archive", "audio", "other"];
export const KIND_WORD: Record<Kind, string> = {
  image: "Images", video: "Videos", text: "Pages and text", pdf: "PDFs", archive: "Archives", audio: "Audio", other: "Other files",
};
/** One series colour per kind; the leftovers sit on the quiet tone. Series 7 reads as an alarm, so no kind takes it. */
export const KIND_COLOR: Record<Kind, string> = {
  image: SERIES[2], video: SERIES[3], text: SERIES[4], pdf: SERIES[5], archive: SERIES[7], audio: SERIES[0], other: "var(--slate)",
};

export interface KindRow { kind: Kind; label: string; color: string; files: number; bytes: number }

/** Files and bytes per kind, every kind that has a file, most files first. Pure. */
export function byKind(rows: readonly ShareRow[]): KindRow[] {
  const m = new Map<Kind, KindRow>();
  for (const r of rows) {
    const k = kindOf(r.mime, r.filename);
    const row = m.get(k) ?? { kind: k, label: KIND_WORD[k], color: KIND_COLOR[k], files: 0, bytes: 0 };
    row.files++;
    row.bytes += Math.max(0, r.size || 0);
    m.set(k, row);
  }
  return [...m.values()].sort((a, b) => b.files - a.files || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
}

export const SIZE_BANDS = [
  { key: "xs", label: "Under 100 KB", max: 100e3 },
  { key: "s", label: "100 KB to 1 MB", max: 1e6 },
  { key: "m", label: "1 to 10 MB", max: 10e6 },
  { key: "l", label: "10 to 100 MB", max: 100e6 },
  { key: "xl", label: "100 MB and up", max: Infinity },
] as const;

/** How many files fall in each size band, smallest band first. Pure. */
export function sizeBands(rows: readonly ShareRow[]): Array<{ key: string; label: string; files: number }> {
  return SIZE_BANDS.map((b, i) => ({
    key: b.key,
    label: b.label,
    files: rows.filter((r) => { const s = Math.max(0, r.size || 0); return s < b.max && (i === 0 || s >= SIZE_BANDS[i - 1]!.max); }).length,
  }));
}

/** A local calendar day as YYYY-MM-DD. */
export function dayKey(t: Date): string {
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}

export interface DayCol { day: string; total: number; byKind: Partial<Record<Kind, number>> }

/** Uploads per local day for the last `days` days ending today, oldest first, split by kind. Pure. */
export function uploadsByDay(rows: readonly ShareRow[], now: Date, days = 30): DayCol[] {
  const cols: DayCol[] = [];
  const at = new Map<string, DayCol>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const c: DayCol = { day: dayKey(d), total: 0, byKind: {} };
    cols.push(c);
    at.set(c.day, c);
  }
  for (const r of rows) {
    const t = new Date(r.created_at);
    if (!Number.isFinite(t.getTime())) continue;
    const c = at.get(dayKey(t));
    if (!c) continue;
    const k = kindOf(r.mime, r.filename);
    c.total++;
    c.byKind[k] = (c.byKind[k] ?? 0) + 1;
  }
  return cols;
}

export type ExpiryKey = "expired" | "day" | "week" | "month" | "later" | "never";
export const EXPIRY_WORD: Record<ExpiryKey, string> = {
  expired: "Already expired", day: "Within a day", week: "Within a week", month: "Within a month", later: "Later", never: "Never expires",
};
export const EXPIRY_COLOR: Record<ExpiryKey, string> = {
  expired: "var(--flare)", day: "var(--warn)", week: SERIES[5], month: SERIES[4], later: SERIES[3], never: "var(--slate)",
};
export const EXPIRY_KEYS: readonly ExpiryKey[] = ["expired", "day", "week", "month", "later", "never"];

/** Which expiry band a link sits in at `now`. Pure. */
export function expiryBand(expiresAt: string | null, now: Date): ExpiryKey {
  if (!expiresAt) return "never";
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return "never";
  const left = t - now.getTime();
  if (left <= 0) return "expired";
  if (left <= 864e5) return "day";
  if (left <= 7 * 864e5) return "week";
  if (left <= 30 * 864e5) return "month";
  return "later";
}

/** Links per expiry band, soonest first. Pure. */
export function expiryCounts(rows: readonly ShareRow[], now: Date): Array<{ key: ExpiryKey; label: string; value: number; color: string }> {
  const n: Record<ExpiryKey, number> = { expired: 0, day: 0, week: 0, month: 0, later: 0, never: 0 };
  for (const r of rows) n[expiryBand(r.expires_at, now)]++;
  return EXPIRY_KEYS.map((k) => ({ key: k, label: EXPIRY_WORD[k], value: n[k], color: EXPIRY_COLOR[k] }));
}

/** The links that expire next, soonest first, up to n. Pure. */
export function nextToExpire(rows: readonly ShareRow[], now: Date, n = 5): ShareRow[] {
  return rows
    .filter((r) => r.expires_at && new Date(r.expires_at).getTime() > now.getTime())
    .sort((a, b) => new Date(a.expires_at!).getTime() - new Date(b.expires_at!).getTime())
    .slice(0, n);
}

/** The most-opened links, most views first, only those opened at least once, up to n. Pure. */
export function mostViewed(rows: readonly ShareRow[], n = 6): ShareRow[] {
  return rows.filter((r) => r.views > 0).sort((a, b) => b.views - a.views || (a.created_at < b.created_at ? 1 : -1)).slice(0, n);
}

/** "in 5 hours", "in 3 days": how long until a time, in words. */
export function untilWords(iso: string, now: Date): string {
  const ms = new Date(iso).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "expired";
  const h = ms / 36e5;
  if (h < 1) return "in under an hour";
  if (h < 48) return "in " + Math.round(h) + (Math.round(h) === 1 ? " hour" : " hours");
  return "in " + Math.round(h / 24) + " days";
}
