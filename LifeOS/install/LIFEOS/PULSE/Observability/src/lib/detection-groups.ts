/**
 * Groups the recorder's detections by category for the /house Detections panel (Pulse ISA ISC-703).
 * Pure: detections in, ordered groups out. A label with no category lands in Other, so nothing is dropped.
 */
export type DetectionCategory = "security" | "animals" | "other";

export const CATEGORY_LABEL: Record<DetectionCategory, string> = { security: "Security", animals: "Animals", other: "Other" };
const ORDER: DetectionCategory[] = ["security", "animals", "other"];
// Security is never a label: a person or a car is only Security when the house alert rules call it suspicious (ISC-715).
const BY_LABEL: Record<string, DetectionCategory> = {
  cat: "animals", dog: "animals", bird: "animals", possum: "animals", opossum: "animals", skunk: "animals", rat: "animals", horse: "animals", bear: "animals", deer: "animals", raccoon: "animals", squirrel: "animals", fox: "animals",
};

/** Security when the recorder judged it suspicious (a door visit, someone in the yard at night); else Animals by label; else Other. */
export function categoryOf(label: string, suspicious?: string | null): DetectionCategory {
  if (suspicious) return "security";
  return BY_LABEL[label.toLowerCase()] ?? "other";
}

export interface DetectionGroup<T> { category: DetectionCategory; title: string; items: T[] }

/** Every detection in exactly one group, newest first within each; groups in a fixed order, empty ones left out. */
export function groupDetections<T extends { label: string; start: string; suspicious?: string | null }>(events: T[]): DetectionGroup<T>[] {
  const buckets = new Map<DetectionCategory, T[]>();
  for (const e of events) {
    const c = categoryOf(e.label, e.suspicious);
    (buckets.get(c) ?? buckets.set(c, []).get(c)!).push(e);
  }
  return ORDER.filter((c) => buckets.get(c)?.length).map((c) => ({
    category: c,
    title: CATEGORY_LABEL[c],
    items: buckets.get(c)!.sort((a, b) => Date.parse(b.start) - Date.parse(a.start)),
  }));
}

export type DetectionWindow = "1h" | "today" | "24h" | "week" | "month" | "year" | "all";
export const WINDOWS: DetectionWindow[] = ["1h", "today", "24h", "week", "month", "year", "all"];
export const WINDOW_LABEL: Record<DetectionWindow, string> = { "1h": "1h", today: "Today", "24h": "24h", week: "Week", month: "Month", year: "Year", all: "All" };
export interface DetectionFilter { category: DetectionCategory | "all"; labels: string[]; camera: string | null; window: DetectionWindow }
export const NO_FILTER: DetectionFilter = { category: "all", labels: [], camera: null, window: "all" };

/** The earliest start a window admits, in ms; null for All. Today is local midnight. */
export function windowStart(w: DetectionWindow, now: number): number | null {
  if (w === "1h") return now - 3_600_000;
  if (w === "24h") return now - 86_400_000;
  if (w === "week") return now - 7 * 86_400_000;
  if (w === "month") return now - 30 * 86_400_000;
  if (w === "year") return now - 365 * 86_400_000;
  if (w === "today") { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  return null;
}

/** Pure (ISC-709): the detections that match every part of the filter, newest first. An empty label list admits every label.
 * `skip` ignores one dimension, so each control can count its own options against the others. */
/** What a detection is called on a chip: the recognised name (a known person or a watched animal) when there is one, else its label (ISC-712). */
export const shownAs = (e: { label: string; name?: string | null }) => e.name ?? e.label;

export function filterDetections<T extends { label: string; start: string; camera: string; name?: string | null; suspicious?: string | null }>(events: T[], f: DetectionFilter, now: number, skip?: "labels" | "category" | "camera"): T[] {
  const since = windowStart(f.window, now);
  const labels = new Set(f.labels.map((l) => l.toLowerCase()));
  return events
    .filter((e) => (skip === "category" || f.category === "all" || categoryOf(e.label, e.suspicious) === f.category)
      && (skip === "labels" || !labels.size || labels.has(shownAs(e).toLowerCase()))
      && (skip === "camera" || !f.camera || e.camera === f.camera)
      && (since === null || Date.parse(e.start) >= since))
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/** How many events carry each key, biggest first. */
export function countBy<T>(events: T[], key: (e: T) => string): [string, number][] {
  const m = new Map<string, number>();
  for (const e of events) m.set(key(e), (m.get(key(e)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
