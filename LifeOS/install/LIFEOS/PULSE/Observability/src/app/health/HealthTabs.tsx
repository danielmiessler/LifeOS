"use client";
// /health's Labs tab and its Overview rollup (Pulse ISA F61). Overview is one card per area (sleep, recovery,
// activity, mind, labs, supplements), each a headline number, a 30-day spark and the change on the 30 days before,
// and a click opens that area's tab. The Labs tab reads every lab record the health feed parsed (src/lib/labs.ts):
// the draws as a drawn timeline, what is out of range, and every marker across draws. Colours are theme variables only.
import { useMemo, useState, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Brain, ChevronRight, FlaskConical, Footprints, HeartPulse, Minus, Moon, Pill as PillIcon, Search, type LucideIcon } from "lucide-react";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import type { LabMarker, LabsData, LabPoint } from "@/lib/labs";
import { labDateLabel } from "@/lib/labs";
import { ACCENT, Capsule, HealthEmpty, Region, STANDING_COLOR, SegmentBar, categoryColor, parseSupplements, scoreColor, shortDay, type HealthLive, type Section } from "./HealthViews";
import { GROUP_ACCENT, Spark, type HealthDay } from "./TrendBoard";
import SampleMark from "@/components/SampleMark";
import { useHealthSample } from "./healthSample";

const WARN = "var(--warn)";
const LABS = SERIES[3];
const STANDING_GOOD = STANDING_COLOR.good;

// ────────── Overview rollup ──────────

export type AreaTab = "sleep" | "recovery" | "activity" | "mind" | "labs" | "supplements";

/** The mean of a window's readings, or null when it has none. Pure. */
export function meanOf(values: Array<number | null | undefined>): number | null {
  const xs = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** The last 30 days and the 30 before them, as one metric's values. Pure. */
export function windows(days: HealthDay[], key: keyof HealthDay): { now: Array<number | null>; before: Array<number | null> } {
  const pick = (d: HealthDay) => (typeof d[key] === "number" ? (d[key] as number) : null);
  return { now: days.slice(-30).map(pick), before: days.slice(-60, -30).map(pick) };
}

function Change({ now, before, unit = "", digits = 0, good }: { now: number | null; before: number | null; unit?: string; digits?: number; good: "up" | "down" }) {
  if (now == null || before == null) return <span className="text-[12px] font-semibold text-pewter">no earlier month to compare</span>;
  const d = now - before;
  const flat = Math.abs(d) < Math.max(Math.abs(before) * 0.02, 10 ** -digits);
  const better = flat ? null : (d > 0) === (good === "up");
  const color = flat ? "var(--ash)" : better ? SERIES[2] : WARN;
  const Icon = flat ? Minus : d > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className="inline-flex items-center gap-1 text-[12.5px] font-semibold" style={{ color }} data-sensitive>
      <Icon className="w-3.5 h-3.5" strokeWidth={2} />
      {flat ? "steady" : (d > 0 ? "+" : "") + d.toFixed(digits) + unit} <span className="text-pewter font-medium">vs the month before</span>
    </span>
  );
}

/** One area as a card: its name, a headline number, what it is, a spark, and a way into its tab. */
function AreaCard({ area, title, icon: Icon, accent, value, caption, children, onOpen }: {
  area: AreaTab; title: string; icon: LucideIcon; accent: string; value: ReactNode; caption: ReactNode; children?: ReactNode; onOpen: (t: AreaTab) => void;
}) {
  const sample = useHealthSample();
  return (
    <button type="button" data-area={area} onClick={() => onOpen(area)} aria-label={"Open " + title}
      className="group text-left min-w-0 rounded-xl p-4 flex flex-col gap-3 relative overflow-hidden cursor-pointer transition-shadow"
      style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 11) + ", transparent 60%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 22) }}>
      <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
      <div className="flex items-center gap-2 min-w-0">
        <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
          <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
        </span>
        <span className="text-[16px] font-bold text-halo">{title}</span>
        {sample && <SampleMark sample={sample} compact />}
        <span className="ml-auto inline-flex items-center gap-0.5 text-[12.5px] font-semibold text-pewter group-hover:text-halo">
          Details <ChevronRight className="w-3.5 h-3.5" />
        </span>
      </div>
      <div className="flex items-end justify-between gap-3 min-w-0">
        <div className="min-w-0">
          <div className="font-sans font-light text-[32px] leading-none tabular-nums" style={{ color: accent }} data-sensitive>{value}</div>
          <div className="mt-1.5 text-[12.5px] font-semibold text-ash leading-snug" data-sensitive>{caption}</div>
        </div>
      </div>
      {children}
    </button>
  );
}

const fmt = (v: number | null, digits = 0, unit = "") => (v == null ? "–" : v.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }) + unit);
const lastValue = (xs: Array<number | null>) => [...xs].reverse().find((v): v is number => v != null) ?? null;

/** Today's readiness and the night behind it: the score the day turns on, picked out of the live feed. Pure. */
export function readinessToday(live?: HealthLive | null): {
  score: number | null; day: string | null; sleep: number | null; hours: number | null; hrv: number | null; hrvAvg: number | null;
  rhr: number | null; rhrAvg: number | null; temp: number | null; fortnight: Array<{ day: string; value: number | null }>;
} {
  const days = live?.days ?? [];
  const row = [...days].reverse().find((d) => typeof d.readiness === "number") ?? null;
  const last = live?.current?.last_night;
  const month = days.slice(-30);
  return {
    score: last?.oura_readiness_score ?? row?.readiness ?? null,
    day: live?.current?.day ?? row?.day ?? null,
    sleep: last?.oura_sleep_score ?? row?.sleepScore ?? null,
    hours: last?.sleep_duration_h ?? row?.sleepH ?? null,
    hrv: row?.hrv ?? null,
    hrvAvg: meanOf(month.map((d) => d.hrv)),
    rhr: row?.restingHr ?? null,
    rhrAvg: meanOf(month.map((d) => d.restingHr)),
    temp: row?.tempDev ?? null,
    fortnight: days.slice(-14).map((d) => ({ day: d.day, value: d.readiness })),
  };
}

/** A 0–100 score as a ring with the number inside. */
function BigRing({ value, color, size = 168, className }: { value: number | null; color: string; size?: number; className?: string }) {
  const r = size / 2 - 10, c = 2 * Math.PI * r;
  const pct = value == null ? 0 : Math.max(0, Math.min(100, value)) / 100;
  return (
    <svg width={size} height={size} viewBox={"0 0 " + size + " " + size} role="img" aria-label={"Readiness " + (value ?? "no reading")} className={"shrink-0 " + (className ?? "")}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={tint(color, 18)} strokeWidth={12} />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={12} strokeLinecap="round"
        strokeDasharray={c * pct + " " + c} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      <text x="50%" y="50%" textAnchor="middle" dominantBaseline="central" fill={color} style={{ fontSize: size * 0.34, fontWeight: 300 }} data-sensitive>{value ?? "–"}</text>
    </svg>
  );
}

/** Readiness, front and centre: the score as a big ring, the night behind it, and the last two weeks. */
export function ReadinessHero({ live, onOpen }: { live?: HealthLive | null; onOpen: (t: AreaTab) => void }) {
  const r = readinessToday(live);
  const sample = useHealthSample();
  const color = r.score == null ? "var(--slate)" : scoreColor(r.score);
  const word = r.score == null ? "No reading yet" : r.score >= 85 ? "Ready for a hard day" : r.score >= 70 ? "Good to go, at a normal pace" : "Take it easy today";
  const facts: Array<{ k: string; v: string; sub?: string; c: string }> = [
    { k: "Sleep score", v: fmt(r.sleep), sub: r.hours != null ? fmt(r.hours, 1, " h slept") : undefined, c: GROUP_ACCENT.sleep },
    { k: "HRV", v: fmt(r.hrv, 0, " ms"), sub: r.hrvAvg != null ? "30-day avg " + fmt(r.hrvAvg, 0, " ms") : undefined, c: GROUP_ACCENT.recovery },
    { k: "Resting heart rate", v: fmt(r.rhr, 0, " bpm"), sub: r.rhrAvg != null ? "30-day avg " + fmt(r.rhrAvg, 0) : undefined, c: SERIES[1] },
    // On the sample the temperature tile draws in a neutral tone, so its gold category accent never reads as a warning.
    { k: "Temperature", v: r.temp == null ? "–" : (r.temp > 0 ? "+" : "") + r.temp.toFixed(2) + "°", sub: "from your baseline", c: sample ? "var(--ash)" : SERIES[3] },
  ];
  const max = 100;
  // On the sample a mid-band day draws as a fainter bar of the healthy tone, never gold, so an invented fortnight reads
  // as a healthy example (Pulse ISA F67). A reader's own fortnight keeps its standing colours.
  const barColor = (v: number, last: boolean) => (sample && v >= 70 ? tint(STANDING_GOOD, last ? 100 : v >= 85 ? 55 : 32) : last ? scoreColor(v) : tint(scoreColor(v), 55));
  return (
    <section data-region="readiness" data-readiness={r.score ?? "none"} className="min-w-0 rounded-xl p-5 relative overflow-hidden"
      style={{ backgroundImage: "linear-gradient(150deg, " + tint(color, 14) + ", transparent 65%)", boxShadow: "inset 0 0 0 1px " + tint(color, 28) }}>
      <span aria-hidden className="absolute left-0 right-0 top-0 h-[3px]" style={{ background: "linear-gradient(90deg, " + color + ", " + tint(color, 0) + ")" }} />
      <div className="grid gap-6 grid-cols-1 lg:grid-cols-[auto_minmax(0,1fr)_minmax(0,320px)] items-center">
        {/* On a phone the ring is smaller and the words take the rest of the row, so the verdict wraps in phrases, not a word a line. */}
        <div className="flex items-center gap-4 sm:gap-5 min-w-0">
          <BigRing value={r.score} color={color} className="w-[112px] h-[112px] sm:w-[168px] sm:h-[168px]" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-[13px] font-semibold uppercase tracking-[0.08em] text-pewter whitespace-nowrap">Readiness{r.day ? " · " + shortDay(r.day) : ""}</span>
              {sample && <SampleMark sample={sample} compact />}
            </div>
            <div className="mt-1 text-[19px] sm:text-[22px] font-bold text-halo leading-tight [text-wrap:balance]" data-sensitive>{word}</div>
            <button type="button" onClick={() => onOpen("recovery")} className="mt-2 inline-flex items-center gap-0.5 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer">
              Recovery details <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        <ul className="grid grid-cols-2 gap-2 min-w-0" data-readiness-facts>
          {facts.map((f) => (
            <li key={f.k} className="rounded-lg px-3 py-2 min-w-0" style={{ background: tint(f.c, 10), boxShadow: "inset 0 0 0 1px " + tint(f.c, 22) }}>
              <div className="font-mono text-[17px] font-semibold" style={{ color: f.c }} data-sensitive>{f.v}</div>
              <div className="text-[12.5px] font-semibold text-ash">{f.k}</div>
              {f.sub && <div className="text-[12px] text-pewter" data-sensitive>{f.sub}</div>}
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-1.5 min-w-0" data-sensitive>
          <div data-readiness-fortnight={r.fortnight.length} className="flex items-end gap-[4px] h-[92px]" role="img" aria-label={"readiness, last " + r.fortnight.length + " days"}>
            {r.fortnight.map((d, i) => (
              <span key={d.day} title={shortDay(d.day) + " · readiness " + (d.value ?? "–")} className="flex-1 rounded-t-[2px]"
                style={{ height: Math.max(4, ((d.value ?? 0) / max) * 100) + "%", background: d.value == null ? "var(--lead)" : barColor(d.value, i === r.fortnight.length - 1) }} />
            ))}
          </div>
          <span className="font-mono text-[12px] text-pewter">readiness, last {r.fortnight.length} days</span>
        </div>
      </div>
    </section>
  );
}

/** The overview: readiness first, then one card per area, each opening its tab. */
export function HealthRollup({ live, labs, supplements, onOpen }: { live?: HealthLive | null; labs?: LabsData | null; supplements: Section[]; onOpen: (t: AreaTab) => void }) {
  const days = live?.days ?? [];
  const sleep = windows(days, "sleepScore"), hours = windows(days, "sleepH");
  const ready = windows(days, "readiness"), hrv = windows(days, "hrv");
  const steps = windows(days, "steps"), active = windows(days, "activeMin");
  const journal = (live?.journal ?? []).slice(-30);
  const moods = journal.map((j) => j.H);
  const logged = moods.filter((v) => v != null).length;
  const latestPanel = labs?.panels[0] ?? null;
  const flagged = (labs?.markers ?? []).filter((m) => latestPanel && m.points.some((p) => p.date === latestPanel.date && p.out));
  // Every marker the newest draw read, so the card leads with how many sit in range, as the page's header strip does.
  const drawn = (labs?.markers ?? []).filter((m) => latestPanel && m.points.some((p) => p.date === latestPanel.date));
  const flaggedKeys = new Set(flagged.map((m) => m.key));
  const { items } = parseSupplements(supplements);
  const activeItems = items.filter((s) => !s.status || /^active/i.test(s.status));
  const cats = Array.from(new Set(items.map((s) => s.category).filter(Boolean) as string[]));
  const sparkRow = (values: Array<number | null>, color: string, label: string, dots = false) => (
    <div className="flex items-center justify-between gap-3 mt-auto" data-sensitive>
      <span className="font-mono text-[12px] text-pewter">last 30 days</span>
      <Spark values={values} color={color} label={label} dots={dots} />
    </div>
  );
  return (
    <div className="flex flex-col gap-5">
    <ReadinessHero live={live} onOpen={onOpen} />
    <div data-rollup className="grid gap-4 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 items-stretch">
      <AreaCard area="sleep" title="Sleep" icon={Moon} accent={GROUP_ACCENT.sleep} onOpen={onOpen}
        value={fmt(lastValue(sleep.now))}
        caption={<>Last night's score · avg {fmt(meanOf(sleep.now))} and {fmt(meanOf(hours.now), 1, " h")} a night</>}>
        <Change now={meanOf(sleep.now)} before={meanOf(sleep.before)} good="up" />
        {sparkRow(sleep.now, GROUP_ACCENT.sleep, "sleep score, last 30 days")}
      </AreaCard>
      <AreaCard area="recovery" title="Recovery" icon={HeartPulse} accent={GROUP_ACCENT.recovery} onOpen={onOpen}
        value={fmt(meanOf(hrv.now), 0, " ms")}
        caption={<>HRV, 30-day avg · readiness avg {fmt(meanOf(ready.now))}</>}>
        <Change now={meanOf(hrv.now)} before={meanOf(hrv.before)} unit=" ms" good="up" />
        {sparkRow(hrv.now, GROUP_ACCENT.recovery, "HRV, last 30 days")}
      </AreaCard>
      <AreaCard area="activity" title="Activity" icon={Footprints} accent={GROUP_ACCENT.activity} onOpen={onOpen}
        value={fmt(meanOf(steps.now))}
        caption={<>Steps a day, 30-day avg · {fmt(meanOf(active.now), 0, " active min")} a day</>}>
        <Change now={meanOf(steps.now)} before={meanOf(steps.before)} good="up" />
        {sparkRow(steps.now, GROUP_ACCENT.activity, "steps, last 30 days")}
      </AreaCard>
      <AreaCard area="mind" title="Mind" icon={Brain} accent={GROUP_ACCENT.mind} onOpen={onOpen}
        value={logged ? fmt(meanOf(moods), 1) + "/5" : "–"}
        caption={logged ? <>Overall, self-rated · {logged} day{logged === 1 ? "" : "s"} logged this month</> : <>Nothing logged in the last 30 days</>}>
        {/* Dots while the days logged are few; a line once most days are, where touching dots read as a broken dash. */}
        {sparkRow(moods, GROUP_ACCENT.mind, "overall rating, last 30 days", logged < moods.length * 0.6)}
      </AreaCard>
      <AreaCard area="labs" title="Labs" icon={FlaskConical} accent={LABS} onOpen={onOpen}
        value={latestPanel ? <span style={{ color: flagged.length ? WARN : SERIES[2] }}>{drawn.length - flagged.length}/{drawn.length}</span> : "–"}
        caption={latestPanel ? <>in range on {latestPanel.dateLabel} ({latestPanel.source}) · {labs!.panels.length} draws, {labs!.markers.length} markers</> : <>No lab results recorded yet</>}>
        {drawn.length > 0 && (
          <div className={flagged.length > 0 ? "" : "mt-auto"}>
            <SegmentBar name="labs-rollup" height={8}
              parts={drawn.map((m) => ({ key: m.key, label: m.name + (flaggedKeys.has(m.key) ? " out of range" : " in range"), value: 1, color: flaggedKeys.has(m.key) ? WARN : SERIES[2] }))}
              label={(drawn.length - flagged.length) + " of " + drawn.length + " markers in range on " + latestPanel!.dateLabel} />
          </div>
        )}
        {flagged.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-auto" data-sensitive>
            {flagged.slice(0, 5).map((m) => {
              const p = m.points.find((x) => x.date === latestPanel!.date)!;
              return <Capsule key={m.key} color={WARN}>{m.name} {p.direction === "low" ? "↓" : p.direction === "high" ? "↑" : ""}</Capsule>;
            })}
            {flagged.length > 5 && <Capsule color="var(--ash)">+{flagged.length - 5} more</Capsule>}
          </div>
        )}
      </AreaCard>
      <AreaCard area="supplements" title="Supplements" icon={PillIcon} accent={ACCENT.stack} onOpen={onOpen}
        value={items.length ? activeItems.length : "–"}
        caption={items.length ? <>active in the stack · {cats.length} categor{cats.length === 1 ? "y" : "ies"}</> : <>No supplements recorded</>}>
        {cats.length > 0 && (
          <div className="mt-auto">
            <SegmentBar name="stack-rollup" height={8}
              parts={cats.map((c) => ({ key: c, label: c, value: items.filter((s) => s.category === c).length, color: categoryColor(c, cats) }))}
              label={cats.map((c) => c + " " + items.filter((s) => s.category === c).length).join(", ")} />
          </div>
        )}
      </AreaCard>
    </div>
    </div>
  );
}

// ────────── Labs ──────────

/** The point a marker read at one draw, or null. */
const at = (m: LabMarker, date: string): LabPoint | null => m.points.find((p) => p.date === date) ?? null;
const latestPoint = (m: LabMarker): LabPoint => m.points[m.points.length - 1]!;
const arrow = (p: LabPoint) => (p.out ? (p.direction === "low" ? " ↓" : p.direction === "high" ? " ↑" : " !") : "");

/** Markers whose newest reading is out of range, newest draw first. Pure. */
export function outNow(markers: LabMarker[]): LabMarker[] {
  return markers.filter((m) => latestPoint(m).out).sort((a, b) => latestPoint(b).date.localeCompare(latestPoint(a).date) || a.name.localeCompare(b.name));
}

/** The markers to show: by filter word and search text, grouped by category with out-of-range first. Pure. */
export function groupMarkers(markers: LabMarker[], filter: "all" | "out" | "repeat", q: string): Array<{ category: string; markers: LabMarker[] }> {
  const needle = q.trim().toLowerCase();
  const shown = markers.filter((m) => (filter === "out" ? m.points.some((p) => p.out) : filter === "repeat" ? m.points.length > 1 : true) && (!needle || m.name.toLowerCase().includes(needle) || m.category.toLowerCase().includes(needle)));
  const cats = new Map<string, LabMarker[]>();
  for (const m of shown) cats.set(m.category, [...(cats.get(m.category) ?? []), m]);
  return [...cats.entries()]
    .map(([category, ms]) => ({ category, markers: ms.sort((a, b) => Number(latestPoint(b).out) - Number(latestPoint(a).out) || a.name.localeCompare(b.name)) }))
    .sort((a, b) => (a.category === "Other" ? 1 : b.category === "Other" ? -1 : a.category.localeCompare(b.category)));
}

function Tile({ label, value, color, sub }: { label: string; value: ReactNode; color: string; sub?: ReactNode }) {
  return (
    <div className="rounded-lg px-3 py-2.5 min-w-0" style={{ background: tint(color, 10), boxShadow: "inset 0 0 0 1px " + tint(color, 22) }}>
      <div className="font-sans font-light text-[28px] leading-none tabular-nums" style={{ color }} data-sensitive>{value}</div>
      <div className="mt-1 text-[12.5px] font-semibold text-ash">{label}</div>
      {sub && <div className="text-[12px] font-medium text-pewter" data-sensitive>{sub}</div>}
    </div>
  );
}

/** The draws in time order as bars: height is how many markers the draw read, the warn part how many were out. */
function DrawTimeline({ labs }: { labs: LabsData }) {
  const panels = [...labs.panels].reverse();
  const max = Math.max(1, ...panels.map((p) => p.count));
  return (
    <div data-draws={panels.length} className="flex items-end gap-3 min-h-[120px]" role="img" aria-label={panels.map((p) => p.dateLabel + ", " + p.count + " markers, " + p.out + " out of range").join("; ")}>
      {panels.map((p) => (
        <div key={p.id} className="flex-1 min-w-0 flex flex-col items-center gap-1.5">
          <span className="font-mono text-[12px] text-ash" data-sensitive>{p.out > 0 ? p.out + " out" : "all in"}</span>
          <div className="w-full max-w-[72px] flex flex-col justify-end rounded-t-md overflow-hidden" style={{ height: Math.max(10, (p.count / max) * 84) + "px", background: tint(LABS, 30) }} title={p.count + " markers"}>
            <div style={{ height: (p.out / Math.max(1, p.count)) * 100 + "%", background: WARN }} />
          </div>
          <span className="text-[12.5px] font-semibold text-bone text-center leading-tight">{p.dateLabel}</span>
          <span className="text-[12px] text-pewter text-center leading-tight">{p.source} · {p.count}</span>
        </div>
      ))}
    </div>
  );
}

const FILTERS: Array<{ id: "all" | "out" | "repeat"; label: string }> = [
  { id: "all", label: "Every marker" },
  { id: "out", label: "Ever out of range" },
  { id: "repeat", label: "Measured more than once" },
];

/** The Labs tab. */
export function LabsView({ labs, children }: { labs?: LabsData | null; children?: ReactNode }) {
  const [filter, setFilter] = useState<"all" | "out" | "repeat">("all");
  const [q, setQ] = useState("");
  const groups = useMemo(() => groupMarkers(labs?.markers ?? [], filter, q), [labs, filter, q]);
  if (!labs || labs.panels.length === 0) {
    return (
      <Region name="labs" accent={LABS} title="Labs" icon={FlaskConical}>
        <HealthEmpty title="No lab results yet" body="Each lab panel's markers, ranges and changes draw here once a lab results record is in the health folder." />
      </Region>
    );
  }
  const latest = labs.panels[0]!;
  const now = outNow(labs.markers);
  const dates = labs.panels.map((p) => p.date);
  const shownCount = groups.reduce((n, g) => n + g.markers.length, 0);
  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 grid-cols-1 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] items-stretch">
        <Region name="labs-draws" accent={LABS} title="Draws" icon={FlaskConical} meta={labs.panels.length + " draws"}>
          <div className="grid grid-cols-2 gap-2">
            <Tile label="Latest draw" value={latest.dateLabel.replace(/, \d{4}$/, "")} color={LABS} sub={latest.source + " · " + latest.dateLabel.slice(-4)} />
            <Tile label="Out of range on it" value={latest.out} color={latest.out ? WARN : SERIES[2]} sub={"of " + latest.count + " markers"} />
          </div>
          <DrawTimeline labs={labs} />
        </Region>
        <Region name="labs-out" accent={WARN} title="Out of range at its last reading" icon={FlaskConical} meta={now.length + " markers"}>
          {now.length === 0 ? (
            <p className="text-[14px] text-ash">Every marker was in range the last time it was measured.</p>
          ) : (
            <ul className="grid gap-2 grid-cols-1 md:grid-cols-2" data-sensitive>
              {now.map((m) => {
                const p = latestPoint(m);
                const prev = m.points.length > 1 ? m.points[m.points.length - 2]! : null;
                return (
                  <li key={m.key} data-out-marker={m.key} className="rounded-lg px-3 py-2 flex items-center gap-3 min-w-0" style={{ background: tint(WARN, 8), boxShadow: "inset 0 0 0 1px " + tint(WARN, 20) }}>
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-semibold text-halo leading-snug">{m.name}</div>
                      <div className="font-mono text-[12px] text-pewter">{labDateLabel(p.date)}{m.range ? " · range " + m.range : ""}{prev ? " · was " + prev.value : ""}</div>
                    </div>
                    <span className="font-mono text-[15px] font-semibold whitespace-nowrap" style={{ color: WARN }}>{p.value}{arrow(p)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Region>
      </div>

      {children}

      <Region name="labs-markers" accent={LABS} title="Every marker" icon={FlaskConical} meta={shownCount + " of " + labs.markers.length}>
        <div className="flex flex-wrap items-center gap-2">
          {FILTERS.map((f) => {
            const on = f.id === filter;
            return (
              <button key={f.id} type="button" aria-pressed={on} onClick={() => setFilter(f.id)} className="rounded-md px-2.5 py-1 text-[13px] font-semibold cursor-pointer"
                style={{ color: on ? LABS : "var(--ash)", background: on ? tint(LABS, 14) : "transparent", boxShadow: "inset 0 0 0 1px " + (on ? tint(LABS, 34) : "var(--line-1)") }}>
                {f.label}
              </button>
            );
          })}
          <label className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 min-w-[12rem]" style={{ boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
            <Search className="w-3.5 h-3.5 text-pewter" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a marker" aria-label="Find a marker" className="bg-transparent outline-none text-[13px] text-halo flex-1 min-w-0" />
          </label>
        </div>
        {groups.length === 0 && <p className="text-[14px] text-ash">No marker matches.</p>}
        {groups.map((g, gi) => (
          <div key={g.category} data-lab-category={g.category} className="flex flex-col gap-1">
            <div className="flex items-center gap-2 pt-1">
              <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: SERIES[(gi % 5) + 1] }} />
              <span className="text-[13.5px] font-bold text-bone">{g.category}</span>
              <span className="font-mono text-[12px] text-pewter">{g.markers.length}</span>
            </div>
            {/* Wide: one row per marker, a column per draw (newest first). */}
            <table className="hidden md:table w-full text-[13px] tabular-nums" data-sensitive>
              <thead>
                <tr className="text-pewter text-[12px] border-b border-line-2">
                  <th className="text-left font-semibold py-1 pr-2">Marker</th>
                  {labs.panels.map((p) => <th key={p.id} className="text-right font-semibold py-1 px-2 whitespace-nowrap">{p.dateLabel}</th>)}
                  <th className="text-right font-semibold py-1 px-2">Range</th>
                  <th className="text-right font-semibold py-1 pl-2">Trend</th>
                </tr>
              </thead>
              <tbody>
                {g.markers.map((m) => {
                  const nums = dates.slice().reverse().map((d) => at(m, d)?.num ?? null);
                  return (
                    <tr key={m.key} data-lab-marker={m.key} className="border-b border-line-1">
                      <td className="py-1 pr-2 font-semibold text-bone">{m.name}</td>
                      {labs.panels.map((p, i) => {
                        const pt = at(m, p.date);
                        return (
                          <td key={p.id} className={"py-1 px-2 text-right font-mono whitespace-nowrap " + (i === 0 ? "font-semibold" : "")} style={{ color: pt?.out ? WARN : pt ? (i === 0 ? "var(--halo)" : "var(--ash)") : "var(--slate)" }} title={pt?.flag || undefined}>
                            {pt ? pt.value + arrow(pt) : "–"}
                          </td>
                        );
                      })}
                      <td className="py-1 px-2 text-right font-mono text-pewter whitespace-nowrap">{m.range || "–"}</td>
                      <td className="py-1 pl-2 text-right">{nums.filter((v) => v != null).length > 1 ? <Spark values={nums} color={latestPoint(m).out ? WARN : LABS} label={m.name + " across draws"} /> : <span className="text-[12px] text-pewter">one draw</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {/* Phone: each marker as a line, its latest reading, its range and its history in words. */}
            <ul className="md:hidden flex flex-col" data-sensitive>
              {g.markers.map((m) => {
                const p = latestPoint(m);
                const nums = dates.slice().reverse().map((d) => at(m, d)?.num ?? null);
                return (
                  <li key={m.key} className="py-2 border-b border-line-1 grid gap-x-3 items-center" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="text-[14px] font-semibold text-bone">{m.name}</span>
                        <span className="font-mono text-[14px] font-semibold" style={{ color: p.out ? WARN : "var(--halo)" }}>{p.value}{arrow(p)}</span>
                      </div>
                      <div className="font-mono text-[12px] text-pewter">
                        {shortDay(p.date)}{m.range ? " · range " + m.range : ""}
                        {m.points.length > 1 ? " · before " + m.points.slice(0, -1).reverse().map((x) => x.value).join(", ") : ""}
                      </div>
                    </div>
                    {nums.filter((v) => v != null).length > 1 && <Spark values={nums} color={p.out ? WARN : LABS} label={m.name + " across draws"} />}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </Region>
    </div>
  );
}
