"use client";
// The views of /synapse (Pulse ISA F44, ISC-891): the input router made visible. What came in over the last day on a
// dial and how it graded, where the latest captures went from each source to each destination, the stream itself, and
// the stores behind it (the amber ledger, the Knowledge Archive, the spreadsheet, the X bookmarks) and the loop that
// runs it. Each view takes its data as props, so tests/glow-synapse.test.tsx renders them without a server; page.tsx
// reads /api/synapse and mounts them. Colours are theme variables only (HALO-13): a series colour per section, per
// source and per destination, role tokens for state.
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  ArrowRight, BarChart3, Bookmark, BookOpen, ChevronDown, ChevronRight, CircleDot, Clock, Database, ExternalLink, FileText, Film, FolderGit2,
  GitBranch, Inbox, Library, Mail, MessageCircle, Radio, Route, ScrollText, ShieldAlert, Sparkles, StickyNote, Table2, Waypoints, Wrench,
  type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleChip from "@/components/SampleChip";
import { tint } from "@/app/work/workPalette";
import { SERIES } from "@/lib/halo-series";
import { wikiPageUrl } from "@/lib/wiki-links";
import { FeedFailed, plainError } from "@/app/today/sections";
import {
  actionMeta, agoWords, captureTitle, domainOf, excerptText, feedWords, flow, fmt, gradeColor, grades, kinds, lastDay, originCounts, plural,
  sheetPathWords, sourceMeta, type Capture, type StreamItem, type Synapse,
} from "./synapseData";

/** Each section's accent, so the sections read apart. */
export const ACCENT = {
  day: SERIES[1], flow: SERIES[4], stream: SERIES[5], alerts: "var(--warn)",
  ledger: SERIES[1], knowledge: SERIES[2], sheet: SERIES[3], bookmarks: SERIES[5],
  loop: SERIES[6], inputs: SERIES[4], about: SERIES[2],
} as const;
/** How many stream rows show before the "Show all" expander. */
export const STREAM_PREVIEW = 20;
/** How many security alerts show before their expander. */
export const ALERT_PREVIEW = 3;

const KIND_ICON: Record<string, LucideIcon> = {
  article: FileText, video: Film, tweet: MessageCircle, paper: ScrollText, note: StickyNote, tool: Wrench, project: FolderGit2, newsletter: Mail, other: CircleDot,
};
const noteHref = (n: { category: string; slug: string }) => wikiPageUrl(encodeURIComponent(n.category), encodeURIComponent(n.slug));

// ────────── Marks ──────────

/** True while the page draws the shipped sample (Pulse ISA F67): every region then says Sample in its own header. */
export const SynapseSampled = createContext(false);

/** A coloured section: a glass card with its accent along the top, a faint wash of it, and its heading. */
export function Region({ name, accent, title, icon: Icon, meta, children, className }: {
  name: string; accent: string; title: ReactNode; icon: LucideIcon; meta?: ReactNode; children: ReactNode; className?: string;
}) {
  const sampled = useContext(SynapseSampled);
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative flex flex-col gap-4 !p-4 sm:!p-5"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px] rounded-t-lg" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
          <span className="flex items-start gap-2.5 min-w-0">
            <Icon className="w-4 h-4 shrink-0 mt-[3px]" strokeWidth={1.8} style={{ color: accent }} />
            <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{title}</h2>
          </span>
          {sampled && <SampleChip className="self-center" />}
          {meta && <span className="ml-auto font-mono text-[12px] text-pewter">{meta}</span>}
        </div>
        {children}
      </Panel>
    </section>
  );
}

/** A word in a colour on a faint wash of it. */
export function Capsule({ color, children, title, dot = false }: { color: string; children: ReactNode; title?: string; dot?: boolean }) {
  return (
    <span title={title}
      className="inline-flex items-center gap-1.5 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px] whitespace-nowrap"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}>
      {dot && <span aria-hidden className="w-[6px] h-[6px] rounded-full shrink-0" style={{ background: color }} />}
      {children}
    </span>
  );
}

/** A part of a whole as a ring in a colour, a figure inside. */
export function Ring({ part, whole, color, label, size, display }: { part: number; whole: number; color: string; label: string; size: number; display: string }) {
  const r = size / 2 - 6, c = 2 * Math.PI * r;
  const frac = whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  return (
    <svg data-ring={part + "/" + whole} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 20)} strokeWidth={6} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 6} textAnchor="middle" fontSize={size >= 90 ? 20 : 14} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{display}</text>
    </svg>
  );
}

/** Parts of a whole as one bar of coloured segments. */
export function SegmentBar({ name, parts, height = 8 }: { name: string; parts: Array<{ key: string; label: string; value: number; color: string }>; height?: number }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  return (
    <div data-segments={name} className="flex w-full overflow-hidden rounded-full" style={{ height, background: "var(--lead)" }} role="img"
      aria-label={parts.map((p) => p.label + " " + fmt(p.value)).join(", ")}>
      {total > 0 && parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} className="h-full" style={{ width: (p.value / total) * 100 + "%", background: p.color, boxShadow: "inset -1px 0 0 var(--midnight)" }} />
      ))}
    </div>
  );
}

/** A figure with its label and a bar of its share. */
function BarRow({ label, tag, value, whole, color, note }: { label: ReactNode; tag?: string; value: number; whole: number; color: string; note?: ReactNode }) {
  const pct = whole > 0 ? (value / whole) * 100 : 0;
  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
        <span aria-hidden className="w-2 h-2 rounded-full shrink-0 self-center" style={{ background: color }} />
        <span className="text-[14px] font-semibold text-bone min-w-0">{label}</span>
        {tag && <span className="text-[12px] text-pewter">tag <span className="font-mono">{tag}</span></span>}
        <span className="ml-auto font-mono text-[13px] text-halo tabular-nums whitespace-nowrap">
          {fmt(value)}<span className="text-pewter"> · {pct >= 10 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
        </span>
      </div>
      <div className="h-[6px] w-full rounded-full overflow-hidden" style={{ background: tint(color, 14) }}>
        <div className="h-full rounded-full" style={{ width: Math.max(pct, value > 0 ? 1.5 : 0) + "%", background: color }} />
      </div>
      {note && <div className="text-[12.5px] text-pewter leading-snug">{note}</div>}
    </div>
  );
}

/** A big figure with its label under it. */
function Figure({ value, label, color }: { value: string; label: ReactNode; color?: string }) {
  return (
    <div className="flex flex-col min-w-0">
      <span className="font-light text-[30px] leading-[36px] tabular-nums" style={{ color: color ?? "var(--halo)" }}>{value}</span>
      <span className="text-[12.5px] font-semibold text-ash leading-snug">{label}</span>
    </div>
  );
}

/** A grade 0–10 as ten pips with the number beside them. */
export function GradePips({ score }: { score: number }) {
  const c = gradeColor(score);
  return (
    <span data-grade={score} className="inline-flex items-center gap-1.5 shrink-0" title={"graded " + score + " of 10"}>
      <span aria-hidden className="inline-flex gap-[2px]">
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i} className="w-[3px] h-[10px] rounded-[1px]" style={{ background: i < score ? c : tint(c, 18) }} />
        ))}
      </span>
      <span className="font-mono text-[13px] tabular-nums" style={{ color: c }}>{score}</span>
    </span>
  );
}

/** A button that opens or closes what follows it. */
function Expander({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onToggle} aria-expanded={open}
      className="self-start inline-flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] pb-0.5 cursor-pointer">
      <ChevronDown className={"w-3.5 h-3.5 " + (open ? "rotate-180" : "")} strokeWidth={1.8} />
      {children}
    </button>
  );
}

// ────────── Header ──────────

export function SynapseHeaderStats({ data, now }: { data: Synapse; now: number }) {
  const L = data.ledger, K = data.knowledge;
  return (
    <div className="flex flex-wrap items-center gap-2 min-w-0" data-header-stats>
      {L && <Capsule color={ACCENT.ledger} dot>{fmt(L.total)} preserved</Capsule>}
      {L && <Capsule color={L.waiting > 0 ? "var(--warn)" : "var(--ok)"} dot>{L.waiting > 0 ? fmt(L.waiting) + " waiting" : "nothing waiting"}</Capsule>}
      {K && <Capsule color={ACCENT.knowledge} dot>{fmt(K.last7d)} notes this week</Capsule>}
      {data.bookmarks.cloud !== null && <Capsule color={ACCENT.bookmarks} dot>{fmt(data.bookmarks.cloud)} bookmarks in 90 days</Capsule>}
      {data.alerts.length > 0 && <Capsule color="var(--warn)" dot>{data.alerts.length} security {plural(data.alerts.length, "alert")} to review</Capsule>}
      <span className="font-mono text-[12px] text-pewter whitespace-nowrap">read {agoWords(data.generatedAt, now)}</span>
    </div>
  );
}

// ────────── The last 24 hours ──────────

const DAY_MS = 86_400_000;
const dialP = (cx: number, cy: number, r: number, phi: number) => [cx + r * Math.sin((phi * Math.PI) / 180), cy - r * Math.cos((phi * Math.PI) / 180)] as const;

/** The last 24 hours on a face: now under the hand at twelve, one comb tick per capture in its source's colour, longer for a higher grade. */
export function CaptureDial({ captures, now }: { captures: Capture[]; now: number }) {
  const cx = 200, cy = 200, R = 148;
  const { inDay, routed, waiting } = lastDay(captures, now);
  const phiOf = (t: number) => -((now - t) / DAY_MS) * 360;
  const firstHour = Math.ceil((now - DAY_MS) / 3_600_000) * 3_600_000;
  const hours: Array<{ t: number; phi: number; h: number }> = [];
  for (let t = firstHour; t <= now; t += 3_600_000) hours.push({ t, phi: phiOf(t), h: new Date(t).getHours() });
  return (
    <svg data-dial viewBox="0 0 400 400" className="w-full max-w-[400px] mx-auto block overflow-visible" role="img"
      aria-label={inDay.length + " captures in the last 24 hours, " + routed + " routed, " + waiting + " waiting"}>
      <circle cx={cx} cy={cy} r={R + 34} fill={tint(ACCENT.day, 4)} />
      <circle cx={cx} cy={cy} r={R} fill="none" stroke={ACCENT.day} strokeWidth={2}
        style={{ filter: "drop-shadow(0 0 6px " + tint(ACCENT.day, 45) + ")" }} />
      <circle cx={cx} cy={cy} r={R - 7} fill="none" stroke="var(--line-2)" strokeWidth={1} />
      {hours.map(({ t, phi, h }) => {
        const major = h % 6 === 0;
        const [x0, y0] = dialP(cx, cy, R - 22, phi);
        const [x1, y1] = dialP(cx, cy, major ? R - 8 : R - 14, phi);
        const [lx, ly] = dialP(cx, cy, R - 42, phi);
        return (
          <g key={t}>
            <line x1={x0} y1={y0} x2={x1} y2={y1} stroke={major ? "var(--halo)" : "var(--bone)"} strokeOpacity={major ? 1 : 0.34} strokeWidth={major ? 2 : 1} />
            {h % 6 === 0 && Math.abs(phi) > 14 && (
              <text x={lx} y={ly + 6} textAnchor="middle" fontSize={19} fill="var(--pewter)" fontFamily="var(--mono)">{String(h).padStart(2, "0")}</text>
            )}
          </g>
        );
      })}
      {inDay.map((c) => {
        const phi = phiOf(Date.parse(c.capturedAt));
        const color = sourceMeta(c.source).color;
        if (c.status !== "routed") {
          const [x, y] = dialP(cx, cy, R + 10, phi);
          return <circle key={c.id} cx={x} cy={y} r={3} fill="var(--ash)" />;
        }
        const len = 8 + (c.score ?? 0) * 1.6;
        const [x0, y0] = dialP(cx, cy, R + 5, phi);
        const [x1, y1] = dialP(cx, cy, R + 5 + len, phi);
        return <line key={c.id} x1={x0} y1={y0} x2={x1} y2={y1} stroke={color} strokeWidth={2} strokeOpacity={0.95} strokeLinecap="round" />;
      })}
      <line x1={cx} y1={cy - R - 34} x2={cx} y2={cy - 62} stroke="var(--hand)" strokeWidth={2.6} />
      <circle cx={cx} cy={cy - 62} r={3.5} fill="var(--hand)" />
      <path d={"M" + cx + " " + (cy - R - 42) + "L" + (cx - 5) + " " + (cy - R - 32) + "L" + (cx + 5) + " " + (cy - R - 32) + "Z"} fill="var(--hand)" />
      <text x={cx} y={cy + 14} textAnchor="middle" fontSize={64} fontWeight={300} fill="var(--halo)">{inDay.length}</text>
      <text x={cx} y={cy + 44} textAnchor="middle" fontSize={19} fontWeight={600} fill="var(--ash)">caught in 24 h</text>
    </svg>
  );
}

/** How the latest captures graded: one bar per grade 0–10. */
export function GradeBars({ captures }: { captures: Capture[] }) {
  const g = grades(captures);
  const sampled = useContext(SynapseSampled);
  const peak = Math.max(1, ...g.bins);
  const bySource = [...new Set(captures.map((c) => c.source))].flatMap((source) => {
    const s = captures.filter((c) => c.source === source && c.score !== null);
    return s.length ? [{ source, n: s.length, mean: s.reduce((a, c) => a + (c.score ?? 0), 0) / s.length }] : [];
  }).sort((a, b) => b.n - a.n);
  return (
    <div data-grades className="flex flex-col gap-2 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[14px] font-bold text-halo whitespace-nowrap">How they graded</span>
        <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">0 to 10, against TELOS</span>
        <span className="ml-auto font-mono text-[12.5px] text-ash whitespace-nowrap">
          mean <span className="text-halo">{g.mean === null ? "–" : g.mean.toFixed(1)}</span> · {g.graded} graded
        </span>
      </div>
      <div className="grid grid-cols-11 gap-1 items-end h-[84px]" role="img" aria-label={g.bins.map((n, i) => n + " graded " + i).join(", ")}>
        {g.bins.map((n, i) => (
          <div key={i} className="flex flex-col items-center justify-end h-full gap-1 min-w-0">
            <span className="font-mono text-[12px] text-ash tabular-nums leading-none">{n || ""}</span>
            <span className="w-full rounded-t-[3px]" style={{ height: n ? Math.max(4, (n / peak) * 58) + "px" : "2px", background: n ? gradeColor(i) : "var(--lead)" }} />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-11 gap-1">
        {g.bins.map((_, i) => <span key={i} className="text-center font-mono text-[12px] text-pewter">{i}</span>)}
      </div>
      {bySource.length > 0 && (
        <div className="flex flex-col gap-1.5" data-grade-by-source>
          {bySource.map((s) => (
            <div key={s.source} className="flex items-center gap-2 min-w-0">
              <span className="w-[9.5rem] shrink-0 text-[13px] font-semibold text-bone">{sourceMeta(s.source).label}</span>
              <span className="flex-1 h-[6px] rounded-full overflow-hidden" style={{ background: tint(sourceMeta(s.source).color, 14) }}>
                <span className="block h-full rounded-full" style={{ width: (s.mean / 10) * 100 + "%", background: sourceMeta(s.source).color }} />
              </span>
              <span className="font-mono text-[12.5px] text-ash tabular-nums whitespace-nowrap">mean <span className="text-halo">{s.mean.toFixed(1)}</span> · {s.n} graded</span>
            </div>
          ))}
        </div>
      )}
      {/* Which grader scored them, for the reader's own ledger: an invented sample's grader version is a token with
          nothing behind it, and its count already reads "20 graded" in the head line (Pulse ISA F67). */}
      {g.versions.length > 0 && !sampled && (
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] font-semibold text-pewter">
          {g.versions.map(([v, n]) => <Capsule key={v} color={ACCENT.day}>{fmt(n)} graded by grader <span className="font-mono">{v}</span></Capsule>)}
        </div>
      )}
    </div>
  );
}

export function DayRegion({ data, now }: { data: Synapse; now: number }) {
  const L = data.ledger;
  if (!L) return (
    <Region name="day" accent={ACCENT.day} title="The last 24 hours" icon={Clock}>
      {data.notSetUp.includes("ledger")
        ? <NotSetUp>No capture ledger is set up yet, so there is no day to show. The Knowledge Archive and bookmark counts still read.</NotSetUp>
        : <FeedFailed feed="The amber ledger" still="The Knowledge Archive and bookmark counts below still read." detail={plainError(data.errors.find((e) => e.feed === "ledger")?.detail) || undefined} />}
    </Region>
  );
  const { inDay } = lastDay(L.recent, now);
  const notes = inDay.filter((c) => c.note).length;
  const alerts = inDay.filter((c) => c.actions?.includes("security_alert")).length;
  return (
    <Region name="day" accent={ACCENT.day} title="The last 24 hours" icon={Clock} meta={"the latest " + L.recent.length + " ledger captures"}>
      <div className="grid gap-5 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] items-center">
        <CaptureDial captures={L.recent} now={now} />
        <div className="flex flex-col gap-4 min-w-0">
          <p className="font-light text-halo text-[30px] sm:text-[34px] leading-[1.15] tabular-nums">
            {fmt(L.routed)} routed, {fmt(L.waiting)} waiting.
          </p>
          <div className="grid grid-cols-2 gap-x-5 gap-y-3">
            <Figure value={fmt(inDay.length)} label="caught today" color={ACCENT.day} />
            <Figure value={fmt(notes)} label={"became Cortex " + plural(notes, "note")} color={ACCENT.knowledge} />
            <Figure value={fmt(L.total)} label="preserved in all" />
            <Figure value={fmt(alerts)} label={"security " + plural(alerts, "alert")} color={alerts ? "var(--warn)" : "var(--pewter)"} />
          </div>
          <p className="text-[12.5px] font-semibold text-pewter leading-snug">One tick per capture, in its source&apos;s colour, longer for a higher grade. Now is under the hand.</p>
        </div>
      </div>
      <GradeBars captures={L.recent} />
    </Region>
  );
}

// ────────── Where it went ──────────

/** One source or destination row of the ribbons; tall enough that the flow keeps pace with the day card beside it. */
const ROW = 54;

/** Where the latest captures went: each source joined to each destination by a ribbon as wide as the captures it carried. */
export function FlowRegion({ data }: { data: Synapse }) {
  const L = data.ledger;
  if (!L) return null;
  const f = flow(L.recent);
  const ks = kinds(L.recent);
  const rows = Math.max(f.sources.length, f.dests.length, 1);
  const H = rows * ROW;
  const yOf = (i: number, n: number) => (H / n) * (i + 0.5);
  const peak = Math.max(1, ...f.links.map((l) => l.count));
  const destTotal = f.dests.reduce((s, d) => s + d.count, 0);
  return (
    <Region name="flow" accent={ACCENT.flow} title="Where it went" icon={Waypoints} meta={"the latest " + f.total + " captures, by source and destination"}>
      {f.total === 0 ? (
        <p className="text-[14px] text-ash">Nothing has been caught yet, so nothing has been routed.</p>
      ) : (
        <>
          {/* Laptop and up: sources, ribbons, destinations. */}
          {/* It grows to the card's height when the card beside it is taller, so the card holds no empty band (Pulse ISA F67):
              the rows share the height and the ribbons stretch with them. */}
          <div data-flow className="hidden sm:grid flex-1 grid-cols-[minmax(0,180px)_minmax(0,1fr)_minmax(0,200px)] gap-3 items-stretch" style={{ minHeight: H }}>
            <div className="flex flex-col">
              {f.sources.map((s) => {
                const m = sourceMeta(s.key);
                return (
                  <div key={s.key} className="flex flex-1 items-center gap-2 min-w-0">
                    <span aria-hidden className="w-[4px] self-stretch my-1.5 rounded-full shrink-0" style={{ background: m.color }} />
                    <span className="flex flex-col min-w-0 leading-tight">
                      <span className="text-[13.5px] font-semibold text-bone" title={s.key}>{m.label}</span>
                      <span className="font-mono text-[12px] text-pewter">{s.count} {s.count === 1 ? "capture" : "captures"}</span>
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="relative min-w-0">
            <svg viewBox={"0 0 100 " + H} preserveAspectRatio="none" className="absolute inset-0 w-full h-full" role="img"
              aria-label={f.links.map((l) => sourceMeta(l.source).label + " to " + actionMeta(l.dest).label + ": " + l.count).join("; ")}>
              {f.links.map((l) => {
                const y0 = yOf(f.sources.findIndex((s) => s.key === l.source), f.sources.length);
                const y1 = yOf(f.dests.findIndex((d) => d.key === l.dest), f.dests.length);
                return (
                  <path key={l.source + "|" + l.dest} d={"M0 " + y0 + " C50 " + y0 + " 50 " + y1 + " 100 " + y1} fill="none"
                    stroke={sourceMeta(l.source).color} strokeOpacity={0.55} strokeWidth={2 + (l.count / peak) * 16} vectorEffect="non-scaling-stroke" />
                );
              })}
            </svg>
            </div>
            <div className="flex flex-col">
              {f.dests.map((d) => {
                const m = actionMeta(d.key);
                return (
                  <div key={d.key} className="flex flex-1 items-center gap-2 min-w-0">
                    <span aria-hidden className="w-[4px] self-stretch my-1.5 rounded-full shrink-0" style={{ background: m.color }} />
                    <span className="text-[13.5px] font-semibold text-bone min-w-0">{m.label}</span>
                    <span className="ml-auto font-mono text-[13px] tabular-nums" style={{ color: m.color }}>{d.count}</span>
                  </div>
                );
              })}
            </div>
          </div>
          {/* A phone: the same counts as two lists of bars. */}
          <div className="sm:hidden flex flex-col gap-4">
            <div className="flex flex-col gap-2.5">
              <span className="text-[13px] font-bold text-ash">From</span>
              {f.sources.map((s) => {
                const m = sourceMeta(s.key);
                return <BarRow key={s.key} label={m.label} value={s.count} whole={f.total} color={m.color} />;
              })}
            </div>
            <div className="flex flex-col gap-2.5">
              <span className="text-[13px] font-bold text-ash">To</span>
              {f.dests.map((d) => {
                const m = actionMeta(d.key);
                return <BarRow key={d.key} label={m.label} value={d.count} whole={destTotal} color={m.color} />;
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 pt-1 border-t border-line-1">
            <span className="flex items-center gap-3 min-w-0">
              <Ring part={f.notes} whole={f.total} color={ACCENT.knowledge} size={52} display={String(f.notes)} label={f.notes + " of " + f.total + " became Cortex notes"} />
              <span className="text-[13px] font-semibold text-ash leading-snug">of {f.total} became<br />Cortex notes</span>
            </span>
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-[12.5px] font-semibold text-pewter">kinds</span>
              {ks.map((k) => {
                const Icon = KIND_ICON[k.kind] ?? CircleDot;
                return (
                  <Capsule key={k.kind} color={ACCENT.flow}>
                    <Icon className="w-3 h-3" strokeWidth={1.8} />{k.kind} {k.count}
                  </Capsule>
                );
              })}
            </span>
            <span className="text-[12.5px] font-semibold text-pewter">A capture can go to more than one place, so the right side adds up to more.</span>
          </div>
          <div className="mt-auto flex flex-col gap-2 pt-1 border-t border-line-1" data-all-time>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-[14px] font-bold text-halo">Every capture ever, by source</span>
              <span className="ml-auto font-mono text-[12.5px] text-ash whitespace-nowrap">{fmt(L.total)} in the ledger</span>
            </div>
            <SegmentBar name="all-sources" height={10} parts={L.bySource.map((s) => ({ key: s.source, label: sourceMeta(s.source).label, value: s.count, color: sourceMeta(s.source).color }))} />
            <div className="flex flex-wrap gap-2">
              {L.bySource.map((s) => <Capsule key={s.source} color={sourceMeta(s.source).color} dot>{sourceMeta(s.source).label} {fmt(s.count)}</Capsule>)}
            </div>
          </div>
        </>
      )}
    </Region>
  );
}

// ────────── The stream ──────────

/** One capture's way through: its state word when the router has not finished, nothing once it is routed. */
function Lifecycle({ c }: { c: Capture }) {
  if (c.status === "routed") return null;
  const stage = c.status === "graded" || c.score !== null ? "graded" : "captured";
  return <Capsule color="var(--ash)" dot>{stage}, not yet routed</Capsule>;
}

function StreamRow({ it, now, open, onToggle }: { it: StreamItem; now: number; open: boolean; onToggle: () => void }) {
  const c = it.capture;
  const m = sourceMeta(it.origin);
  const Icon = it.kind === "note" ? Library : it.kind === "issue" ? Bookmark : KIND_ICON[c?.contentKind ?? "other"] ?? CircleDot;
  const domain = domainOf(it.href);
  const link = it.href ?? (it.noteRef ? noteHref(it.noteRef) : null);
  const external = !!it.href;
  return (
    <li data-stream-row={it.kind} className="min-w-0 border-b border-line-1 last:border-b-0">
      <div className="flex gap-3 py-2.5 min-w-0">
        <span aria-hidden className="mt-0.5 grid place-items-center w-8 h-8 shrink-0 rounded-md"
          style={{ color: m.color, background: tint(m.color, 12), boxShadow: "inset 0 0 0 1px " + tint(m.color, 30) }}>
          <Icon className="w-4 h-4" strokeWidth={1.7} />
        </span>
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="flex flex-wrap items-start gap-x-3 gap-y-1 min-w-0">
            <span className="flex-1 min-w-[12rem] text-[15px] font-semibold text-bone leading-snug break-words">
              {link ? (
                <a href={link} target={external ? "_blank" : undefined} rel={external ? "noreferrer" : undefined} className="hover:text-halo hover:underline">{it.title}</a>
              ) : it.title}
            </span>
            <span className="flex items-center gap-3 shrink-0">
              {c?.note && (
                <a href={noteHref(c.note)} className="inline-flex items-center gap-1 text-[12.5px] font-semibold hover:underline" style={{ color: ACCENT.knowledge }}>
                  <Library className="w-3.5 h-3.5" strokeWidth={1.8} />Cortex<ArrowRight className="w-3 h-3" />
                </a>
              )}
              {c?.score !== null && c?.score !== undefined && <GradePips score={c.score} />}
              <span className="font-mono text-[12px] text-pewter tabular-nums whitespace-nowrap">{agoWords(it.ts, now)}</span>
              {c && (
                <button type="button" onClick={onToggle} aria-expanded={open} aria-label={open ? "Hide the details" : "Show the details"}
                  className="grid place-items-center w-7 h-7 rounded-md text-pewter hover:text-halo hover:bg-surface-3 cursor-pointer">
                  <ChevronRight className={"w-4 h-4 " + (open ? "rotate-90" : "")} strokeWidth={1.8} />
                </button>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] min-w-0">
            <span className="font-semibold" style={{ color: m.color }} title={it.origin}>{m.label}</span>
            {c && c.contentKind !== "other" && <span className="text-pewter">· {c.contentKind}</span>}
            {it.noteType && <span className="text-pewter">· {it.noteType}</span>}
            {domain && <span className="text-pewter break-all">· {domain}</span>}
            {c?.author && <span className="text-ash font-semibold">· {c.author}</span>}
            {c && <Lifecycle c={c} />}
            {c && c.status === "routed" && (c.actions?.length ?? 0) > 0 && c.actions!.map((a) => {
              const am = actionMeta(a);
              return <Capsule key={a} color={am.color}><ArrowRight className="w-3 h-3" strokeWidth={2} />{am.label}</Capsule>;
            })}
            {c && c.status === "routed" && c.actions !== null && c.actions.length === 0 && <Capsule color="var(--pewter)">held in amber</Capsule>}
            {it.kind === "note" && <Capsule color={ACCENT.knowledge}>curated</Capsule>}
          </div>
          {open && c && (
            <div data-stream-detail className="mt-1.5 flex flex-col gap-2 rounded-md p-3 min-w-0" style={{ background: tint(m.color, 6), boxShadow: "inset 0 0 0 1px " + tint(m.color, 18) }}>
              {excerptText(c.excerpt) && <p className="text-[13.5px] text-bone leading-relaxed break-words">{excerptText(c.excerpt)}</p>}
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[12.5px] font-semibold text-pewter">
                <span>state <span className="font-mono font-normal text-halo">{c.status}</span></span>
                <span>grade <span className="font-mono font-normal text-halo">{c.score !== null ? c.score + "/10" : "not graded"}</span>{c.gradeVersion && <span className="font-mono font-normal"> · {c.gradeVersion}</span>}</span>
                <span className="flex flex-wrap items-center gap-2">routed to {(c.actions?.length ?? 0) > 0
                  ? c.actions!.map((a) => <Capsule key={a} color={actionMeta(a).color}>{actionMeta(a).label}</Capsule>)
                  : <span className="text-ash">{c.status === "routed" ? "nowhere: held in amber, below the bar for action" : "not yet routed"}</span>}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] font-semibold text-ash min-w-0">
                <span className="font-mono font-normal text-[12px] text-pewter break-all">{c.id}</span>
                {c.url && <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-halo break-all"><ExternalLink className="w-3 h-3 shrink-0" />{c.url}</a>}
                {c.note && <a href={noteHref(c.note)} className="inline-flex items-center gap-1 hover:text-halo"><Library className="w-3 h-3" />open the knowledge note</a>}
              </div>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export type StateFilter = "all" | "waiting" | "routed";

export function StreamRegion({ items, now, origin, setOrigin, state, setState, showAll, setShowAll }: {
  items: StreamItem[]; now: number; origin: string; setOrigin: (o: string) => void; state: StateFilter; setState: (s: StateFilter) => void; showAll: boolean; setShowAll: (v: boolean) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const origins = originCounts(items);
  const visible = items.filter((i) => {
    if (origin !== "all" && i.origin !== origin) return false;
    if (state === "waiting") return i.kind === "capture" && i.capture?.status !== "routed";
    if (state === "routed") return i.kind === "capture" && i.capture?.status === "routed";
    return true;
  });
  const shown = showAll ? visible : visible.slice(0, STREAM_PREVIEW);
  const filterBtn = (active: boolean, color: string) =>
    "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-semibold whitespace-nowrap cursor-pointer " + (active ? "" : "text-ash hover:text-halo");
  return (
    <Region name="stream" accent={ACCENT.stream} title="Stream" icon={Radio} meta={visible.length + " of " + items.length}>
      <SegmentBar name="origins" parts={origins.map((o) => ({ key: o.origin, label: sourceMeta(o.origin).label, value: o.count, color: sourceMeta(o.origin).color }))} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-pressed={origin === "all"} onClick={() => setOrigin("all")} className={filterBtn(origin === "all", ACCENT.stream)}
          style={origin === "all" ? { color: "var(--hand)", background: tint("var(--hand)", 12), boxShadow: "inset 0 0 0 1px " + tint("var(--hand)", 40) } : undefined}>
          everything <span className="font-mono tabular-nums">{items.length}</span>
        </button>
        {origins.map((o) => {
          const m = sourceMeta(o.origin);
          const on = origin === o.origin;
          return (
            <button key={o.origin} type="button" aria-pressed={on} onClick={() => setOrigin(on ? "all" : o.origin)} className={filterBtn(on, m.color)}
              style={on ? { color: m.color, background: tint(m.color, 14), boxShadow: "inset 0 0 0 1px " + tint(m.color, 40) } : undefined}>
              <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: m.color }} />
              {m.label} <span className="font-mono tabular-nums">{o.count}</span>
            </button>
          );
        })}
        {/* the two routing filters wrap as a pair, never one alone on a line */}
        <span className="inline-flex flex-wrap items-center gap-2">
        {/* the divider leads the pair, so it never dangles at a line's end; on a phone, where the bar wraps, it is left out */}
        <span aria-hidden data-filter-divider className="hidden sm:block w-px h-4 bg-slate mx-1" />
        {(["waiting", "routed"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={state === s} onClick={() => setState(state === s ? "all" : s)} className={filterBtn(state === s, ACCENT.stream)}
            style={state === s ? { color: "var(--hand)", background: tint("var(--hand)", 12), boxShadow: "inset 0 0 0 1px " + tint("var(--hand)", 40) } : undefined}>
            {s === "waiting" ? "not routed yet" : "routed"}
          </button>
        ))}
        </span>
      </div>
      {visible.length === 0 ? (
        <p className="text-[14px] text-ash">{items.length === 0 ? "Nothing has been caught yet." : "Nothing in this view. Pick everything to see the whole stream."}</p>
      ) : (
        <ul className="flex flex-col min-w-0">
          {shown.map((it) => <StreamRow key={it.id} it={it} now={now} open={open === it.id} onToggle={() => setOpen(open === it.id ? null : it.id)} />)}
        </ul>
      )}
      {visible.length > STREAM_PREVIEW && (
        <Expander open={showAll} onToggle={() => setShowAll(!showAll)}>{showAll ? "Show the latest " + STREAM_PREVIEW : "Show all " + visible.length}</Expander>
      )}
      <p className="text-[12.5px] font-semibold text-pewter leading-snug">
        Merged live from three feeds: the latest 50 ledger captures, Knowledge Archive notes from the last 30 days, and X-bookmark work
        issues from the last 30 days. Every summarise path writes the ledger, so every capture shows here.
      </p>
    </Region>
  );
}

// ────────── Security alerts ──────────

export function AlertsRegion({ alerts, now }: { alerts: Capture[]; now: number }) {
  const [all, setAll] = useState(false);
  if (alerts.length === 0) return null;
  const shown = all ? alerts : alerts.slice(0, ALERT_PREVIEW);
  return (
    <Region name="alerts" accent={ACCENT.alerts} title="Security alerts to review" icon={ShieldAlert} meta={alerts.length + " flagged by routing, not yet reviewed"}>
      <ul className="grid gap-3 lg:grid-cols-3 min-w-0">
        {shown.map((c) => (
          <li key={c.id} data-alert className="flex flex-col gap-1.5 rounded-md p-3 min-w-0"
            style={{ background: tint("var(--warn)", 7), boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 24) }}>
            <a href={c.url ?? (c.note ? noteHref(c.note) : "#")} target={c.url ? "_blank" : undefined} rel={c.url ? "noreferrer" : undefined}
              className="text-[14.5px] font-semibold text-bone leading-snug hover:text-halo hover:underline break-words">{captureTitle(c)}</a>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-pewter">
              {domainOf(c.url) && <span className="break-all">{domainOf(c.url)}</span>}
              <span className="whitespace-nowrap">· {agoWords(c.capturedAt, now)}</span>
              {c.score !== null && <GradePips score={c.score} />}
            </div>
            {c.note && (
              <a href={noteHref(c.note)} className="inline-flex items-center gap-1 text-[12.5px] font-semibold hover:underline self-start" style={{ color: ACCENT.knowledge }}>
                <Library className="w-3.5 h-3.5" />the Cortex note<ArrowRight className="w-3 h-3" />
              </a>
            )}
          </li>
        ))}
      </ul>
      {alerts.length > ALERT_PREVIEW && <Expander open={all} onToggle={() => setAll(!all)}>{all ? "Show the first " + ALERT_PREVIEW : "Show all " + alerts.length}</Expander>}
    </Region>
  );
}

// ────────── Stats: the stores ──────────

const STATUS_COLOR: Record<string, string> = { routed: SERIES[2], graded: SERIES[3], captured: "var(--ash)" };

export function LedgerRegion({ data }: { data: Synapse }) {
  const L = data.ledger;
  return (
    <Region name="ledger" accent={ACCENT.ledger} title="The amber ledger" icon={Database} meta={L ? fmt(L.total) + " rows" : undefined}>
      {!L ? (
        data.notSetUp.includes("ledger")
          ? <NotSetUp>The capture ledger keeps every capture before it is graded. Set one up and its counts appear here.</NotSetUp>
          : <FeedFailed feed="The amber ledger" still="The Knowledge Archive, spreadsheet and bookmark counts still read." detail={plainError(data.errors.find((e) => e.feed === "ledger")?.detail) || undefined} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-5">
            <Ring part={L.routed} whole={L.total} color={ACCENT.ledger} size={96} display={L.total ? Math.round((L.routed / L.total) * 100) + "%" : "–"}
              label={fmt(L.routed) + " of " + fmt(L.total) + " routed"} />
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 min-w-0">
              <Figure value={fmt(L.total)} label="preserved, append-only" color={ACCENT.ledger} />
              <Figure value={fmt(L.routed)} label="routed to a home" />
              <Figure value={fmt(L.waiting)} label="caught, not yet routed" color={L.waiting ? "var(--warn)" : "var(--pewter)"} />
              <Figure value={String(L.bySource.length)} label={plural(L.bySource.length, "source")} />
            </div>
          </div>
          <SegmentBar name="status" parts={L.byStatus.map((s) => ({ key: s.status, label: s.status, value: s.count, color: STATUS_COLOR[s.status] ?? SERIES[4] }))} />
          <div className="flex flex-wrap gap-2">
            {L.byStatus.map((s) => <Capsule key={s.status} color={STATUS_COLOR[s.status] ?? SERIES[4]} dot>{s.status} {fmt(s.count)}</Capsule>)}
          </div>
          <div className="flex flex-col gap-3">
            <span className="text-[13px] font-bold text-ash">By source</span>
            {L.bySource.length === 0 && <p className="text-[14px] text-ash">No captures yet.</p>}
            {L.bySource.map((s) => {
              const m = sourceMeta(s.source);
              return <BarRow key={s.source} label={m.label} tag={s.source} value={s.count} whole={L.total} color={m.color} />;
            })}
          </div>
        </>
      )}
    </Region>
  );
}

export function KnowledgeRegion({ data }: { data: Synapse }) {
  const K = data.knowledge;
  return (
    <Region name="knowledge" accent={ACCENT.knowledge} title="Knowledge base: what got saved" icon={Library} meta={K ? fmt(K.total) + " notes" : undefined}>
      {!K ? (
        <FeedFailed feed="The Knowledge Archive" still="The ledger, spreadsheet and bookmark counts still read." detail={plainError(data.errors.find((e) => e.feed === "knowledge")?.detail) || undefined} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-5">
            <Ring part={K.promoted} whole={K.total} color={ACCENT.knowledge} size={96} display={K.total ? Math.round((K.promoted / K.total) * 100) + "%" : "–"}
              label={fmt(K.promoted) + " of " + fmt(K.total) + " notes came through Synapse"} />
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 min-w-0">
              <Figure value={fmt(K.last7d)} label="created this week" color={ACCENT.knowledge} />
              <Figure value={fmt(K.last30d)} label="in 30 days" />
              <Figure value={fmt(K.total)} label="in the whole archive" />
              <Figure value={fmt(K.promoted)} label="via Synapse routing" color={ACCENT.knowledge} />
            </div>
          </div>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-[13px] font-bold text-ash">By type</span>
              <span className="flex items-center gap-3 text-[12.5px] font-semibold text-pewter">
                <span className="inline-flex items-center gap-1"><span aria-hidden className="w-2.5 h-2.5 rounded-sm" style={{ background: ACCENT.knowledge }} />7 days</span>
                <span className="inline-flex items-center gap-1"><span aria-hidden className="w-2.5 h-2.5 rounded-sm" style={{ background: tint(ACCENT.knowledge, 45) }} />30 days</span>
              </span>
            </div>
            {K.byType.map((t) => {
              const peak = Math.max(1, ...K.byType.map((x) => x.last30d));
              return (
                <div key={t.type} className="flex flex-col gap-1 min-w-0">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-[14px] font-semibold text-bone">{t.type}</span>
                    <span className="ml-auto font-mono text-[12.5px] text-ash tabular-nums whitespace-nowrap">
                      <span style={{ color: ACCENT.knowledge }}>{fmt(t.last7d)}</span> · {fmt(t.last30d)} · <span className="text-pewter">{fmt(t.total)} all time</span>
                    </span>
                  </div>
                  <div className="relative h-[6px] w-full rounded-full overflow-hidden" style={{ background: tint(ACCENT.knowledge, 10) }}>
                    <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: (t.last30d / peak) * 100 + "%", background: tint(ACCENT.knowledge, 45) }} />
                    <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: (t.last7d / peak) * 100 + "%", background: ACCENT.knowledge }} />
                  </div>
                </div>
              );
            })}
          </div>
          <p className="text-[12.5px] font-semibold text-pewter leading-snug">
            Notes created in the Knowledge Archive by every pipeline. Synapse&apos;s own share is the {fmt(K.promoted)} promoted from the ledger by the
            routing that runs every 30 minutes.
          </p>
        </>
      )}
    </Region>
  );
}

export function SheetRegion({ data }: { data: Synapse }) {
  const whole = data.sheet.reduce((s, p) => s + (p.count ?? 0), 0);
  return (
    <Region name="sheet" accent={ACCENT.sheet} title="To the spreadsheet" icon={Table2} meta={data.sheet.length + " " + plural(data.sheet.length, "path")}>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
        <Figure value={fmt(whole)} label="sent in the last 90 days that can be seen" color={ACCENT.sheet} />
        <p className="text-[12.5px] font-semibold text-pewter leading-snug max-w-[28rem]">The sum of the paths below that keep a counter. A path with no counter is not estimated.</p>
      </div>
      {data.sheet.length === 0 ? (
        <p className="text-[14px] text-ash">No spreadsheet path reported a count.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {data.sheet.map((p, i) => (
            <BarRow key={p.name} label={p.name} value={p.count ?? 0} whole={whole} color={i === 0 ? ACCENT.bookmarks : ACCENT.sheet} note={sheetPathWords(p)} />
          ))}
        </div>
      )}
    </Region>
  );
}

export function BookmarksRegion({ data }: { data: Synapse }) {
  const B = data.bookmarks;
  const parts = [
    { key: "cloud", label: "cloud job, 90 days", value: B.cloud ?? 0, color: ACCENT.bookmarks },
    { key: "local", label: "local sweep", value: B.local, color: SERIES[1] },
  ];
  return (
    <Region name="bookmarks" accent={ACCENT.bookmarks} title="X bookmarks" icon={Bookmark} meta="cloud job and local sweep">
      <div className="grid grid-cols-2 gap-x-6 gap-y-3">
        <Figure value={fmt(B.cloud)} label="pulled by the cloud job, last 90 days" color={ACCENT.bookmarks} />
        <Figure value={fmt(B.local)} label="seen by the local bookmark sweep" color={SERIES[1]} />
        <Figure value={fmt(B.issuesCreated)} label={"became work " + plural(B.issuesCreated, "issue")} />
        <Figure value={fmt(B.issuesSkipped)} label="skipped by the sweep" color="var(--pewter)" />
      </div>
      <SegmentBar name="bookmarks" parts={parts} />
      <div className="flex flex-wrap gap-2">{parts.map((p) => <Capsule key={p.key} color={p.color} dot>{p.label} {fmt(p.value)}</Capsule>)}</div>
      <p className="text-[12.5px] font-semibold text-pewter leading-snug">
        The cloud job summarises each new bookmark and sends it on; the local sweep turns bookmarks into work issues.
        {B.recentIssues.length > 0 ? " " + B.recentIssues.length + " became issues in the last 30 days." : " None became an issue in the last 30 days."}
      </p>
    </Region>
  );
}

/** What each number on the Stats tab means, behind an expander. */
export function NumbersExplained({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Region name="numbers" accent={ACCENT.about} title="What each number is" icon={BarChart3}>
      <Expander open={open} onToggle={() => setOpen(!open)}>{open ? "Hide the definitions" : "Show what each number counts"}</Expander>
      {open && (
        <div data-numbers className="grid gap-x-8 gap-y-3 md:grid-cols-2 text-[14px] leading-relaxed text-bone">
          <p><span className="font-bold text-halo">The ledger</span> is the amber ledger, Synapse&apos;s permanent store (a database in the cloud). Every capture is written there the instant it is caught, before any grading. Preserved is its row count.</p>
          <p><span className="font-bold text-halo">Knowledge notes</span> are curated notes in the Knowledge Archive (ideas, research, people and more). The figures count notes created across the whole archive by any pipeline; via Synapse counts only the notes Synapse promoted from the ledger.</p>
          <p><span className="font-bold text-halo">The spreadsheet</span> is the sheet the summarise worker adds to, when the install has one. Counts are per path that has a counter.</p>
          <p><span className="font-bold text-halo">X bookmarks</span> are the bookmarks the cloud job pulled from X and summarised (a rolling 90 days), plus the local sweep that turns bookmarks into work issues.</p>
        </div>
      )}
    </Region>
  );
}

// ────────── System: the loop, the inputs, how it works ──────────

export function LoopRegion({ data }: { data: Synapse }) {
  const live = data.inputs.filter((i) => i.live).length;
  const g = grades(data.ledger?.recent ?? []);
  const stages: Array<{ name: string; icon: LucideIcon; color: string; figure: string; unit: string; desc: string }> = [
    { name: "Capture", icon: Inbox, color: SERIES[1], figure: String(live), unit: "live inputs", desc: "The hotkey, bookmarks, harvest, voice, feeds and the command line catch it." },
    { name: "Journal", icon: Database, color: SERIES[4], figure: fmt(data.ledger?.total ?? null), unit: "rows kept", desc: "Written ahead to the amber ledger before any grading, so nothing is ever lost." },
    { name: "Grade", icon: Sparkles, color: SERIES[3], figure: g.mean === null ? "–" : g.mean.toFixed(1), unit: "mean grade, latest", desc: "Scored against your TELOS: is this good for what you are actually doing?" },
    { name: "Route", icon: GitBranch, color: SERIES[2], figure: fmt(data.ledger?.routed ?? null), unit: "routed", desc: "Fanned out to Knowledge notes, queue and project issues, blog seeds and the sheet." },
    { name: "Resurface", icon: Route, color: SERIES[5], figure: fmt(data.knowledge?.promoted ?? null), unit: "notes promoted", desc: "Search in the ledger, this page, and the best rows promoted to curated notes." },
  ];
  return (
    <Region name="loop" accent={ACCENT.loop} title="The one loop" icon={GitBranch} meta="capture, journal, grade, route, resurface">
      <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5 min-w-0">
        {stages.map((s, i) => (
          <li key={s.name} data-stage={s.name} className="relative flex flex-col gap-2 rounded-md p-3 min-w-0"
            style={{ background: "linear-gradient(160deg, " + tint(s.color, 12) + ", " + tint(s.color, 2) + ")", boxShadow: "inset 0 0 0 1px " + tint(s.color, 26) }}>
            <span className="flex items-center gap-2">
              <span className="grid place-items-center w-7 h-7 rounded-full font-mono text-[12.5px] font-bold" style={{ color: s.color, background: tint(s.color, 16), boxShadow: "inset 0 0 0 1px " + tint(s.color, 40) }}>{i + 1}</span>
              <s.icon className="w-4 h-4" strokeWidth={1.8} style={{ color: s.color }} />
              <span className="text-[15px] font-bold text-halo">{s.name}</span>
              {i < stages.length - 1 && <ArrowRight aria-hidden className="hidden xl:block ml-auto w-4 h-4 text-pewter" />}
            </span>
            <span className="flex items-baseline gap-2">
              <span className="font-light text-[28px] leading-none tabular-nums" style={{ color: s.color }}>{s.figure}</span>
              <span className="text-[12.5px] font-semibold text-ash">{s.unit}</span>
            </span>
            <span className="text-[13px] text-ash leading-snug">{s.desc}</span>
          </li>
        ))}
      </ol>
      <p className="text-[12.5px] font-semibold text-pewter leading-snug">
        Destinations: Knowledge idea notes, work issues (queue and project), a sheet, blog seeds and the feed source list.
        Routing runs on its own every 30 minutes, and on demand with the amber route command.
      </p>
    </Region>
  );
}

export function InputsRegion({ data }: { data: Synapse }) {
  const live = data.inputs.filter((i) => i.live).length;
  const idle = data.inputs.filter((i) => i.state === "idle").length;
  const peak = Math.max(1, ...data.inputs.map((i) => i.ledgerCount ?? 0));
  return (
    <Region name="inputs" accent={ACCENT.inputs} title="Inputs: every way an idea gets caught" icon={Inbox} meta={live + " live · " + idle + " idle · " + (data.inputs.length - live - idle) + " on the roadmap"}>
      <div className="flex flex-wrap items-center gap-4">
        <Ring part={live} whole={data.inputs.length} color={ACCENT.inputs} size={64} display={live + "/" + data.inputs.length} label={live + " of " + data.inputs.length + " inputs live"} />
        <span className="text-[13.5px] text-ash leading-snug max-w-[34rem]">
          Ledger rows count captures whose source tag maps to the input. An input with no rows yet is idle, not broken; one with no tag of its own has no count.
        </span>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 min-w-0">
        {data.inputs.map((i) => {
          const c = i.live ? ACCENT.inputs : "var(--slate)";
          return (
            <li key={i.n} data-input={i.state} className="flex flex-col gap-1.5 rounded-md p-3 min-w-0"
              style={i.live
                ? { background: "linear-gradient(160deg, " + tint(ACCENT.inputs, 10) + ", transparent)", boxShadow: "inset 0 0 0 1px " + tint(ACCENT.inputs, 26) }
                : { boxShadow: "inset 0 0 0 1px var(--line-2)", outline: "1px dashed " + tint("var(--pewter)", 40), outlineOffset: -4 }}>
              <span className="flex items-start gap-2 min-w-0">
                <span className="font-mono text-[12.5px] text-pewter tabular-nums pt-px">{i.n}</span>
                <span className="text-[14.5px] font-semibold leading-snug min-w-0" style={{ color: i.live ? "var(--bone)" : "var(--ash)" }}>{i.name}</span>
                <span className="ml-auto shrink-0"><Capsule color={i.live ? "var(--ok)" : "var(--pewter)"} dot>{i.state}</Capsule></span>
              </span>
              <span className="text-[13px] text-ash leading-snug">{i.trigger}</span>
              <span className="text-[12.5px] text-pewter leading-snug">{i.component === "—" ? "not built yet" : i.component}</span>
              <span className="flex items-center gap-2 mt-auto pt-1">
                <span className="flex-1 h-[5px] rounded-full overflow-hidden" style={{ background: tint(c, 14) }}>
                  {i.ledgerCount ? <span className="block h-full rounded-full" style={{ width: Math.max(3, (i.ledgerCount / peak) * 100) + "%", background: c }} /> : null}
                </span>
                <span className="font-mono text-[12.5px] tabular-nums" style={{ color: i.ledgerCount ? "var(--halo)" : "var(--pewter)" }}>
                  {i.ledgerCount === null ? "no own tag" : fmt(i.ledgerCount) + " rows"}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </Region>
  );
}

export function AboutRegion() {
  return (
    <Region name="about" accent={ACCENT.about} title="What Synapse is" icon={BookOpen}>
      <div className="flex flex-col gap-3 text-[14px] leading-relaxed text-bone">
        <p>
          Synapse is the input router: anything worth keeping (a page, a post, a spoken thought, a feed item) is caught by the nearest
          input, written to the amber ledger before any judgment, then graded against TELOS and routed to where it is useful: a Knowledge
          note, a work issue, a blog seed, a sheet.
        </p>
        <p>
          The name is the mechanic: a synapse is weighted transmission. Grading sets the weight, and routing passes on what clears the bar.
          The journal keeps the old name: like an insect in amber, nothing captured is ever lost, because the raw capture is kept before any
          judgment can reject it.
        </p>
      </div>
    </Region>
  );
}

export function HowRegion({ data, now }: { data: Synapse; now: number }) {
  const rows: Array<{ icon: LucideIcon; color: string; name: string; text: string }> = [
    { icon: Database, color: ACCENT.ledger, name: "The ledger", text: "Its stats and its latest captures, read from the ledger's cloud worker with credentials that stay on the server." },
    { icon: Library, color: ACCENT.knowledge, name: "The Knowledge Archive", text: "A scan of the archive's notes for when each was created and which capture, if any, it came from." },
    { icon: Bookmark, color: ACCENT.bookmarks, name: "X bookmarks", text: "The count of bookmarks the cloud job has seen, read from Cloudflare, plus the local bookmark sweep's own record of what it saw and filed." },
  ];
  return (
    <Region name="how" accent={ACCENT.sheet} title="How this page gets its numbers" icon={FileText} meta={"read " + agoWords(data.generatedAt, now) + " · kept 60 s"}>
      <ul className="flex flex-col gap-3">
        {rows.map((r) => (
          <li key={r.name} className="flex gap-3 min-w-0">
            <span aria-hidden className="grid place-items-center w-7 h-7 shrink-0 rounded-md" style={{ color: r.color, background: tint(r.color, 12), boxShadow: "inset 0 0 0 1px " + tint(r.color, 30) }}>
              <r.icon className="w-3.5 h-3.5" strokeWidth={1.8} />
            </span>
            <span className="text-[14px] leading-relaxed text-bone min-w-0"><span className="font-bold text-halo">{r.name}.</span> {r.text}</span>
          </li>
        ))}
      </ul>
      <p className="text-[13.5px] text-ash leading-relaxed">
        Pulse puts it all together on the server and keeps it for 60 seconds; no secret reaches the browser. Every number is a live reading
        of what actually ran, and a path with no counter is named as one, never estimated.
      </p>
    </Region>
  );
}

/** A source this install has not set up: a quiet sentence, never an alarm. */
function NotSetUp({ children }: { children: ReactNode }) {
  return <p data-not-set-up className="text-[14px] text-ash leading-relaxed">{children}</p>;
}

/** The feeds the server could not read this time, each as a plain-words card. */
export function Degraded({ data }: { data: Synapse }) {
  if (data.errors.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-degraded>
      {data.errors.map((e) => (
        <FeedFailed key={e.feed} feed={feedWords(e.feed)} still="Everything else on this page still reads." detail={plainError(e.detail) || undefined} />
      ))}
    </div>
  );
}
