"use client";
// The drawn parts of /achilles (Pulse ISA F44, ISC-990): the registry's entries by severity, where they stand, who found
// them, how long they have been open, what they touch, and how many were found and closed each week, plus the standing
// risks on their likelihood and impact grid. Each view takes its data as props, so tests/glow-achilles.test.tsx renders
// them without a server. Colours are theme variables only (HALO-13): role tokens for state, the series palette for kinds.
import { useState, type ReactNode } from "react";
import { BarRow, Expander, HeatMatrix, Legend, MiniTiles, QuietState, Ring, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SEVERITIES, SEV_COLOR, SEV_WORD, type FindingCounts, type Severity } from "@/app/security/SecurityViews";
import { SERIES } from "@/lib/halo-series";
import { plainRegistryText } from "@/lib/plain-text";

export { plainRegistryText };

/** The fields of a registry entry these views read. */
export interface RegistryEntry {
  id: string; title: string; severity: string; source: string; status: string; category: string;
  affected: string[]; first_seen: string; closed_at?: string; fix_class?: string;
}

const DAY = 86_400_000;
export const isOpenEntry = (e: { status: string }) => e.status === "open" || e.status === "in_progress";
const sevOf = (s: string): Severity => ((SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : "low");
const zero = (): FindingCounts => ({ critical: 0, high: 0, medium: 0, low: 0 });

/** A registry link as something a reader can follow: a web address as itself, a file on this machine as words. Pure. */
export function linkView(l: string): { href: string | null; text: string } {
  if (/^https?:\/\//i.test(l)) return { href: l, text: l };
  const name = l.split("/").filter(Boolean).pop() ?? "";
  const stem = name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  return { href: null, text: stem ? "Fix proposal " + stem + ", kept on this machine" : "A file kept on this machine" };
}

/** How many open entries there are of each severity. Pure. */
export function openSeverityCounts(entries: readonly RegistryEntry[]): FindingCounts {
  const c = zero();
  for (const e of entries) if (isOpenEntry(e)) c[sevOf(e.severity)]++;
  return c;
}

export const STATUS_ORDER = ["open", "in_progress", "remediated", "accepted", "false_positive", "informational"] as const;
const STATUS_WORD: Record<string, string> = { open: "open", in_progress: "in progress", remediated: "fixed", accepted: "accepted", false_positive: "false positive", informational: "intel only" };
const STATUS_COLOR: Record<string, string> = { open: SERIES[0], in_progress: SERIES[1], remediated: GOOD, accepted: SERIES[5], false_positive: QUIET, informational: SERIES[3] };
/** The statuses a sample redraws in cool accents, the same ones its hero tiles use. */
const CALM_STATUS: Record<string, string> = { open: SERIES[4], informational: SERIES[6] };

/** Every entry by where it stands, open first and intel last; a status the registry adds later is counted at the end. Pure. */
export function statusParts(entries: readonly RegistryEntry[]): Part[] {
  const n = new Map<string, number>();
  for (const e of entries) n.set(e.status, (n.get(e.status) ?? 0) + 1);
  const keys = [...STATUS_ORDER.filter((k) => n.has(k)), ...[...n.keys()].filter((k) => !(STATUS_ORDER as readonly string[]).includes(k)).sort()];
  return keys.map((k, i) => ({ key: k, label: STATUS_WORD[k] ?? k.replace(/_/g, " "), value: n.get(k) ?? 0, color: STATUS_COLOR[k] ?? SERIES[(i + 6) % SERIES.length]! }));
}

export interface SplitRow { key: string; label: string; open: number; all: number; bySev: FindingCounts }

/** Open entries grouped by a key (each finder, each thing they touch), split by severity, most open first. Pure. */
function splitRows(entries: readonly RegistryEntry[], keys: (e: RegistryEntry) => string[], label: (k: string) => string = (k) => k): SplitRow[] {
  const rows = new Map<string, SplitRow>();
  for (const e of entries) {
    for (const k of keys(e)) {
      const r = rows.get(k) ?? { key: k, label: label(k), open: 0, all: 0, bySev: zero() };
      r.all++;
      if (isOpenEntry(e)) { r.open++; r.bySev[sevOf(e.severity)]++; }
      rows.set(k, r);
    }
  }
  return [...rows.values()].sort((a, b) => b.open - a.open || b.all - a.all || a.key.localeCompare(b.key));
}

const FINDER_WORD: Record<string, string> = { "workflows-scanner": "workflows scanner", codesweep: "code sweep", threatmodel: "threat model" };
/** Every finder with its open entries by severity and how many it has filed in all. Pure. */
export function finderRows(entries: readonly RegistryEntry[]): SplitRow[] {
  return splitRows(entries, (e) => [e.source || "unknown"], (k) => FINDER_WORD[k] ?? k.replace(/[-_]/g, " "));
}

/** What the open entries touch: each affected system with its open entries by severity; an entry naming none counts once as "nothing named". Pure. */
export function touchRows(entries: readonly RegistryEntry[]): SplitRow[] {
  return splitRows(entries.filter(isOpenEntry), (e) => (e.affected.length ? [...new Set(e.affected.map(plainRegistryText))] : ["nothing named"]));
}

export const AGE_BUCKETS = [
  { key: "day", label: "Under a day", max: 1 },
  { key: "week", label: "1 to 7 days", max: 7 },
  { key: "month", label: "1 to 4 weeks", max: 30 },
  { key: "quarter", label: "1 to 3 months", max: 90 },
  { key: "older", label: "Over 3 months", max: Infinity },
] as const;

/** Open entries by how long ago they were first seen, each bucket split by severity. Pure. */
export function ageRows(entries: readonly RegistryEntry[], now: number): SplitRow[] {
  const rows = AGE_BUCKETS.map((b) => ({ key: b.key, label: b.label, open: 0, all: 0, bySev: zero() }));
  for (const e of entries) {
    if (!isOpenEntry(e)) continue;
    const t = Date.parse(e.first_seen);
    if (Number.isNaN(t)) continue;
    const days = Math.max(0, (now - t) / DAY);
    const i = AGE_BUCKETS.findIndex((b) => days < b.max);
    const r = rows[i < 0 ? rows.length - 1 : i]!;
    r.open++; r.all++; r.bySev[sevOf(e.severity)]++;
  }
  return rows;
}

export interface WeekFlow { start: number; found: number; closed: number; foundSevere: number }

/** The last n weeks, Monday to Sunday in local time, oldest first: entries first seen and entries closed in each. Pure. */
export function weekFlow(entries: readonly RegistryEntry[], now: number, weeks = 12): WeekFlow[] {
  const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  const starts = Array.from({ length: weeks }, (_, i) => { const s = new Date(d); s.setDate(d.getDate() - 7 * (weeks - 1 - i)); return s.getTime(); });
  const out = starts.map((start) => ({ start, found: 0, closed: 0, foundSevere: 0 }));
  const at = (iso: string | undefined) => {
    const t = iso ? Date.parse(iso) : NaN;
    if (Number.isNaN(t) || t < starts[0]! || t > now) return -1;
    let i = starts.length - 1;
    while (i > 0 && t < starts[i]!) i--;
    return i;
  };
  for (const e of entries) {
    const f = at(e.first_seen);
    if (f >= 0) { out[f]!.found++; if (e.severity === "critical" || e.severity === "high") out[f]!.foundSevere++; }
    const c = at(e.closed_at);
    if (c >= 0) out[c]!.closed++;
  }
  return out;
}

/** Open entries by who can fix them: an agent, only a human, fixed automatically, or not yet classed. Pure. */
export function fixParts(entries: readonly RegistryEntry[]): Part[] {
  const n = { agent: 0, human: 0, auto: 0, none: 0 };
  for (const e of entries) {
    if (!isOpenEntry(e)) continue;
    const k = e.fix_class === "agent" || e.fix_class === "human" || e.fix_class === "auto" ? e.fix_class : "none";
    n[k]++;
  }
  return [
    { key: "agent", label: "an agent can fix", value: n.agent, color: SERIES[5] },
    { key: "human", label: "needs a human", value: n.human, color: SERIES[6] },
    { key: "auto", label: "fixes itself", value: n.auto, color: GOOD },
    { key: "none", label: "not classed", value: n.none, color: QUIET },
  ].filter((p) => p.value > 0);
}

export interface Tile { key: string; label: string; value: number | null; color: string; note?: string; share?: number; /** words, a formatted number or a small node shown in place of the value */ display?: ReactNode }

/**
 * Counts as tiles in their colours, each with a bar of its share; a tile with an onPick filters the page and says so when
 * it is the filter. A zero reads in the quiet tone.
 */
export function ToneTiles({ name, tiles, active, onPick, cols = "grid-cols-2 sm:grid-cols-3" }: {
  name: string; tiles: Tile[]; active?: string | null; onPick?: (key: string | null) => void; cols?: string;
}) {
  return (
    <div data-tone-tiles={name} className={"grid gap-3 min-w-0 " + cols}>
      {tiles.map((t) => {
        const c = t.value || t.display ? t.color : "var(--pewter)";
        const on = active === t.key;
        const inner = (
          <>
            <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-pewter min-w-0"><Swatch color={t.color} round /><span className="min-w-0 break-words">{t.label}</span>{on && <span className="ml-auto text-[12px] text-halo">filtering</span>}</span>
            <span className="font-sans font-light text-[30px] leading-none tabular-nums" style={{ color: c }}>{t.display ?? (t.value === null ? "–" : fmt(t.value))}</span>
            {t.share !== undefined && (
              <span aria-hidden className="block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full rounded-full" style={{ width: (t.value ? Math.max(3, t.share * 100) : 0) + "%", background: t.color }} />
              </span>
            )}
            {t.note && <span className="text-[12px] text-ash leading-tight">{t.note}</span>}
          </>
        );
        const cls = "text-left rounded-lg px-3.5 py-2.5 min-w-0 flex flex-col gap-1.5";
        const style = { background: "linear-gradient(140deg, " + tint(c, on ? 22 : 12) + ", " + tint(c, 2) + " 80%)", boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(c, on ? 70 : 26) };
        return onPick ? (
          <button key={t.key} type="button" aria-pressed={on} onClick={() => onPick(on ? null : t.key)} title={on ? "Show every entry again" : "Show only: " + t.label.toLowerCase()} className={cls + " cursor-pointer"} style={style}>{inner}</button>
        ) : (
          <div key={t.key} className={cls} style={style}>{inner}</div>
        );
      })}
    </div>
  );
}

/** Every entry by where it stands, as one bar with its legend. */
export function Lifecycle({ entries, calm = false }: { entries: readonly RegistryEntry[]; calm?: boolean }) {
  // A sample draws open and intel-only in cool accents, matching the hero tiles beside it (F67 wave 9).
  const parts = statusParts(entries).map((p) => (calm && CALM_STATUS[p.key] ? { ...p, color: CALM_STATUS[p.key]! } : p));
  if (parts.length === 0) return <QuietState title="Nothing on record yet" body="Entries appear here as soon as a finder files one." />;
  return (
    // An opaque backing keeps the celestial backdrop's horizon from striking through the legend (F67 wave 9).
    <div data-lifecycle className="flex flex-col gap-2 min-w-0 rounded-lg px-3 py-2.5" style={{ background: "var(--raised-bg)" }}>
      <span className="text-[12.5px] font-semibold text-pewter">Every entry by where it stands · {fmt(entries.length)}</span>
      <SegmentBar name="lifecycle" parts={parts} height={12} label={"Entries by status: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

/** A row's open entries as one bar split by severity, against the largest row. */
function SevBar({ bySev, max }: { bySev: FindingCounts; max: number }) {
  return (
    <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
      {SEVERITIES.map((s) => bySev[s] > 0 && <span key={s} style={{ width: (bySev[s] / max) * 100 + "%", minWidth: 3, background: SEV_COLOR[s] }} />)}
    </span>
  );
}
const sevWords = (b: FindingCounts) => SEVERITIES.filter((s) => b[s]).map((s) => b[s] + " " + s).join(", ") || "none open";

/** Rows of open entries split by severity, a preview with the rest one click away. */
export function SplitBars({ name, rows, limit = 8, heading, allNote, keepEmpty, empty }: {
  name: string; rows: SplitRow[]; limit?: number; heading: ReactNode; allNote?: boolean; keepEmpty?: boolean; empty: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const live = rows.filter((r) => r.open > 0 || allNote || keepEmpty);
  if (live.every((r) => r.open === 0)) return <>{empty}</>;
  const max = Math.max(1, ...live.map((r) => r.open));
  const shown = open ? live : live.slice(0, limit);
  return (
    <div data-split-bars={name} className="flex flex-col gap-1.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">{heading}</span>
      {shown.map((r) => (
        <div key={r.key} className="grid grid-cols-[minmax(0,1.2fr)_minmax(56px,1fr)_auto] items-center gap-x-3 min-w-0 min-h-[24px]" title={r.label + ": " + sevWords(r.bySev) + (allNote ? " · " + r.all + " filed in all" : "")}>
          <span className="text-[13px] text-bone break-words min-w-0 leading-snug">{r.label}</span>
          <SevBar bySev={r.bySev} max={max} />
          <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{fmt(r.open)}</span>{allNote && <span className="text-pewter"> / {fmt(r.all)}</span>}</span>
        </div>
      ))}
      {live.length > limit && <Expander name={name} open={open} onToggle={() => setOpen((o) => !o)} more={"All " + live.length} less={"The first " + limit} />}
    </div>
  );
}

/** The severity key the split bars share. */
export function SevKey({ counts }: { counts: FindingCounts }) {
  return <Legend parts={SEVERITIES.map((s) => ({ key: s, label: SEV_WORD[s].toLowerCase(), value: counts[s], color: SEV_COLOR[s] }))} />;
}

const shortDate = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * Found against closed, week by week: each week a column, found rising above the line (its critical and high part
 * brighter) and closed hanging below it in green, both on one scale. Labels under the first, middle and last weeks.
 */
export function WeekFlowChart({ weeks }: { weeks: WeekFlow[] }) {
  const found = weeks.reduce((n, w) => n + w.found, 0), closed = weeks.reduce((n, w) => n + w.closed, 0);
  if (found + closed === 0) return <QuietState title="A quiet stretch" body={"Nothing was found or closed in the last " + weeks.length + " weeks."} />;
  const max = Math.max(1, ...weeks.map((w) => Math.max(w.found, w.closed)));
  const H = 112;
  const ff = flowFacts(weeks);
  const mid = Math.floor((weeks.length - 1) / 2);
  return (
    <div data-week-flow className="flex flex-col gap-2 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <span className="inline-flex items-baseline gap-1.5"><span className="font-sans font-light text-[28px] leading-none tabular-nums" style={{ color: SERIES[0] }}>{fmt(found)}</span><span className="text-[12.5px] font-semibold text-pewter">found</span></span>
        <span className="inline-flex items-baseline gap-1.5"><span className="font-sans font-light text-[28px] leading-none tabular-nums" style={{ color: GOOD }}>{fmt(closed)}</span><span className="text-[12.5px] font-semibold text-pewter">closed</span></span>
        <span className="text-[12.5px] text-ash whitespace-nowrap">in {weeks.length} weeks</span>
      </div>
      <div role="img" aria-label={"Found and closed per week: " + weeks.map((w) => shortDate(w.start) + " " + w.found + " found, " + w.closed + " closed").join("; ")} className="flex items-stretch gap-[3px] min-w-0">
        {weeks.map((w) => (
          <div key={w.start} className="flex-1 min-w-0 flex flex-col" title={"Week of " + shortDate(w.start) + ": " + w.found + " found (" + w.foundSevere + " critical or high), " + w.closed + " closed"}>
            <div className="flex flex-col justify-end" style={{ height: H }}>
              {w.found > 0 && (
                <div className="rounded-t-[3px] flex flex-col justify-end overflow-hidden" style={{ height: Math.max(3, (w.found / max) * H), background: tint(SERIES[0], 55) }}>
                  {w.foundSevere > 0 && <div style={{ height: (w.foundSevere / w.found) * 100 + "%", minHeight: 2, background: SEV_COLOR.high }} />}
                </div>
              )}
            </div>
            <div className="h-px" style={{ background: "var(--line-2)" }} />
            <div style={{ height: H * 0.7 }}>
              {w.closed > 0 && <div className="rounded-b-[3px]" style={{ height: Math.max(3, (w.closed / max) * H * 0.7), background: GOOD, opacity: 0.85 }} />}
            </div>
          </div>
        ))}
      </div>
      <div className="flex justify-between font-mono text-[12px] text-pewter">
        <span>{shortDate(weeks[0]!.start)}</span><span className="hidden sm:inline">{shortDate(weeks[mid]!.start)}</span><span>week of {shortDate(weeks[weeks.length - 1]!.start)}</span>
      </div>
      <Legend parts={[
        { key: "found", label: "found", value: found, color: tint(SERIES[0], 55) },
        { key: "severe", label: "of them critical or high", value: weeks.reduce((n, w) => n + w.foundSevere, 0), color: SEV_COLOR.high },
        { key: "closed", label: "closed", value: closed, color: GOOD },
      ]} />
      <MiniTiles name="flow-facts" tiles={[
        // The date sits in the label and the count alone in the value, so a narrow tile never wraps "4 · 23 Nov" (F67 wave 9).
        ...(ff.busiest ? [{ k: "Busiest, " + shortDate(ff.busiest.start), v: fmt(ff.busiest.found) + " found", c: SERIES[0], title: "The week of " + shortDate(ff.busiest.start) + " found " + ff.busiest.found }] : []),
        { k: "Closed a week", v: fmt(ff.closedPerWeek), c: GOOD, title: "Entries closed per week on average over these weeks" },
        { k: ff.net >= 0 ? "Registry grew" : "Registry shrank", v: (ff.net >= 0 ? "+" : "−") + fmt(Math.abs(ff.net)), c: ff.net > 0 ? WARN : GOOD, title: "Found minus closed over these weeks" },
      ]} />
    </div>
  );
}

/** Who can fix what is open, as one bar and its legend. */
export function FixSplit({ entries }: { entries: readonly RegistryEntry[] }) {
  const parts = fixParts(entries);
  if (parts.length === 0) return null;
  return (
    <div data-fix-split className="flex flex-col gap-2 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Who can fix what is open</span>
      <SegmentBar name="fix-class" parts={parts} height={10} label={"Open entries by who can fix them: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

/** The audit's reach as a ring: how many of the finders ran. */
export function CoverageRing({ coverage }: { coverage: { pct: number; ran: number; total: number } | null }) {
  if (!coverage) return null;
  const c = coverage.pct >= 80 ? GOOD : coverage.pct >= 50 ? WARN : BAD;
  return (
    <div className="flex items-center gap-3 min-w-0">
      <Ring pct={coverage.pct} color={c} size={72} label={"Audit coverage " + coverage.pct + "%: " + coverage.ran + " of " + coverage.total + " finders ran"} />
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-bone">{coverage.ran} of {coverage.total} finders ran</div>
        <div className="text-[12.5px] text-ash leading-snug">{coverage.pct >= 80 ? "Most of the estate was looked at." : "Much of the estate went unchecked in this audit."}</div>
      </div>
    </div>
  );
}

/** Open findings per life risk, each a bar against the largest, linked to the risk. */
export function LifeRiskBars({ rows }: { rows: Array<{ id: string; title?: string; n: number; href: string | null }> }) {
  if (rows.length === 0) return <QuietState tone="good" title="No open technical finding is tied to a life risk" />;
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <div data-life-risk-bars className="flex flex-col min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter mb-0.5">Open findings by the life risk they feed</span>
      {rows.map((r, i) => (
        <a key={r.id} href={r.href ?? undefined} className="block rounded hover:bg-[color:var(--surface-1)]" title={(r.title ?? r.id) + ": " + r.n + " open"}>
          <BarRow label={r.title ? <><span className="font-mono text-[12.5px] text-ash">{r.id}</span>{" " + r.title}</> : <>Life risk <span className="font-mono text-[12.5px] text-ash">{r.id}</span></>} value={r.n} max={max} color={SERIES[(i + 4) % SERIES.length]!} />
        </a>
      ))}
    </div>
  );
}

/** The standing risks on a likelihood-by-impact grid: the top row is the most likely, the right column the worst. */
export function RiskGrid({ risks }: { risks: ReadonlyArray<{ likelihood: number; impact: number; status: string }> }) {
  const live = risks.filter((r) => r.status !== "closed");
  if (live.length === 0) return <QuietState tone="good" title="No standing risks are open" />;
  const rows = ["5", "4", "3", "2", "1"], cols = ["1", "2", "3", "4", "5"];
  const cell = (r: string, c: string) => live.filter((x) => String(x.likelihood) === r && String(x.impact) === c).length;
  const L: Record<string, string> = { "5": "Almost certain", "4": "Likely", "3": "Possible", "2": "Unlikely", "1": "Rare" };
  const I: Record<string, string> = { "1": "Minor", "2": "Moderate", "3": "Serious", "4": "Major", "5": "Severe" };
  const colColor = (c: string) => (Number(c) >= 5 ? BAD : Number(c) >= 4 ? WARN : Number(c) >= 3 ? SERIES[4] : QUIET);
  return (
    <div data-risk-grid className="flex flex-col gap-1.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Open standing risks by likelihood and impact · {fmt(live.length)}</span>
      <HeatMatrix name="risk-grid" label="Standing risks by likelihood (rows) and impact (columns)" rows={rows} cols={cols} value={cell}
        colColor={colColor} rowLabel={(r) => L[r]!} colLabel={(c) => I[c]!} colShort={(c) => I[c]!.slice(0, 3)} phoneCols={5} />
    </div>
  );
}

/** A standing risk's score out of 25 as a short bar in its level's colour. */
export function ScoreBar({ score, level }: { score: number; level: string }) {
  const c = level === "Critical" ? BAD : level === "High" ? WARN : level === "Medium" ? SERIES[4] : QUIET;
  return (
    <span className="inline-flex items-center gap-2 shrink-0" title={"Score " + score + " of 25"}>
      <span aria-hidden className="w-[64px] h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
        <span className="block h-full rounded-full" style={{ width: Math.min(100, (score / 25) * 100) + "%", background: c }} />
      </span>
    </span>
  );
}

/** Three readouts on the age of what is open: the oldest, the middle one, and how many arrived in the last week. Pure apart from drawing. */
export function ageFacts(entries: readonly RegistryEntry[], now: number): { oldest: { id: string; days: number } | null; median: number | null; week: number } {
  const open = entries.filter(isOpenEntry).map((e) => ({ id: e.id, days: (now - Date.parse(e.first_seen)) / DAY })).filter((x) => !Number.isNaN(x.days)).sort((a, b) => b.days - a.days);
  if (open.length === 0) return { oldest: null, median: null, week: 0 };
  const m = open[Math.floor(open.length / 2)]!.days;
  return { oldest: { id: open[0]!.id, days: Math.floor(open[0]!.days) }, median: Math.floor(m), week: open.filter((x) => x.days < 7).length };
}

const daysWord = (n: number) => (n === 1 ? "1 day" : fmt(n) + " days");
export function AgeFacts({ entries, now }: { entries: readonly RegistryEntry[]; now: number }) {
  const f = ageFacts(entries, now);
  if (!f.oldest) return null;
  return (
    <MiniTiles name="age-facts" tiles={[
      { k: "Oldest open", v: daysWord(f.oldest.days), c: WARN, title: f.oldest.id + " has been open " + daysWord(f.oldest.days) },
      { k: "Middle age", v: daysWord(f.median ?? 0), c: SERIES[0], title: "Half the open entries are younger than this" },
      { k: "New this week", v: fmt(f.week), c: SERIES[6], title: "Open entries first seen in the last seven days" },
    ]} />
  );
}

/** The open entries that have waited longest, oldest first. Pure. */
export function longestWaiting(entries: readonly RegistryEntry[], now: number, n = 3): Array<{ id: string; title: string; severity: string; days: number }> {
  return entries.filter(isOpenEntry)
    .map((e) => ({ id: e.id, title: plainRegistryText(e.title), severity: e.severity, days: Math.floor((now - Date.parse(e.first_seen)) / DAY) }))
    .filter((x) => !Number.isNaN(x.days))
    .sort((a, b) => b.days - a.days || a.id.localeCompare(b.id))
    .slice(0, n);
}

export function LongestWaiting({ entries, now }: { entries: readonly RegistryEntry[]; now: number }) {
  const rows = longestWaiting(entries, now);
  if (rows.length === 0) return null;
  return (
    <div data-longest-waiting className="flex flex-col gap-1 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Waiting longest</span>
      {rows.map((r) => (
        <div key={r.id} className="grid grid-cols-[10px_auto_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 text-[13px] min-w-0 py-0.5" title={r.id + " · " + r.severity + " · " + r.title + " · open " + daysWord(r.days)}>
          <Swatch color={SEV_COLOR[sevOf(r.severity)]} round />
          <span className="font-mono text-[12.5px] text-ash">{r.id}</span>
          <span className="text-bone min-w-0 break-words leading-snug">{r.title}</span>
          <span className="font-mono text-[12.5px] text-halo whitespace-nowrap">{daysWord(r.days)}</span>
        </div>
      ))}
    </div>
  );
}

/** Readouts on the weekly flow: the busiest week, closed per week on average, and how much the registry grew. Pure. */
export function flowFacts(weeks: readonly WeekFlow[]): { busiest: WeekFlow | null; closedPerWeek: number; net: number } {
  if (weeks.length === 0) return { busiest: null, closedPerWeek: 0, net: 0 };
  const busiest = [...weeks].sort((a, b) => b.found - a.found || b.start - a.start)[0]!;
  const found = weeks.reduce((n, w) => n + w.found, 0), closed = weeks.reduce((n, w) => n + w.closed, 0);
  return { busiest: busiest.found > 0 ? busiest : null, closedPerWeek: Math.round(closed / weeks.length), net: found - closed };
}

export { SEV_COLOR, SEV_WORD, SEVERITIES };
