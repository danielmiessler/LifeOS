"use client";
// The views of /growth (Pulse ISA F44, ISC-883): the newsletter audience and its pace, the daily signups, where they came
// from, list health, today, YouTube, web traffic and the goals the audience feeds, each drawn as marks in its own accent.
// Every view takes its data as props, so tests/glow-growth.test.tsx renders them without a server; page.tsx only reads
// the routes and mounts them. Colours are theme variables only (HALO-13): series colours for accents and data, hand for
// today, warn for a slower pace, the ink ladder for text.
import { createContext, useContext, type ReactNode } from "react";
import Link from "next/link";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleChip from "@/components/SampleChip";
import { sampleOf } from "@/lib/samples";
import { ArrowUpRight, ChevronDown, Globe, Mail, Radio, Sun, Target, TrendingUp, Video, type LucideIcon } from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { FeedFailed } from "@/app/today/sections";
import { fmtDateTime } from "@/lib/time";
import {
  SOURCE_LABEL,
  audienceGoals,
  compact,
  goalStatement,
  issueFor,
  mmdd,
  nextMilestone,
  pct,
  rangeDays,
  rangeWords,
  signupPace,
  sourceIssues,
  sourceRows,
  todayRows,
  trendStats,
  weeklyRuns,
  whole,
  type GoalsData,
  type GrowthData,
  type NewsletterData,
  type SourceIssue,
  type SourceKey,
  type WebData,
  type YoutubeData,
} from "./growthData";

/** One accent per section; the source marks inside a section take the data series. */
export const ACCENT = {
  newsletter: SERIES[2],
  signups: SERIES[1],
  health: SERIES[3],
  today: "var(--hand)",
  sources: SERIES[7],
  youtube: SERIES[4],
  web: SERIES[5],
  goals: SERIES[0],
} as const;
const SOURCE_SERIES = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
const sourceColor = (i: number) => SOURCE_SERIES[((i % SOURCE_SERIES.length) + SOURCE_SERIES.length) % SOURCE_SERIES.length]!;

const CAPTION = "text-[12.5px] font-semibold text-pewter";
const MONO = "font-mono text-[12.5px]";

// ────────── Marks ──────────

/** True while the page draws the shipped sample audience (Pulse ISA F67): each card then says Sample in its own header. */
const SampledCtx = createContext(false);

/** A coloured section: a glass card with its accent along the top, a faint wash of it, and an icon-led heading. */
function Region({ name, accent, icon: Icon, title, meta, children, className, action }: {
  name: string; accent: string; icon: LucideIcon; title: string; meta?: ReactNode; children: ReactNode; className?: string; action?: ReactNode;
}) {
  const sampled = useContext(SampledCtx);
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel variant="crystal" className="h-full relative overflow-hidden flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 58%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}>
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
          <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
            <Icon className="w-4 h-4" strokeWidth={1.8} />
          </span>
          <h2 className="text-[17px] font-bold text-halo leading-[22px]">{title}</h2>
          {sampled && <SampleChip />}
          {meta && <span className="font-mono text-[12.5px] text-pewter">{meta}</span>}
          {action && <span className="ml-auto">{action}</span>}
        </div>
        {children}
      </Panel>
    </section>
  );
}

/** A capsule in a colour: the words in the colour on a faint wash of it. */
function Capsule({ color, children, title }: { color: string; children: ReactNode; title?: string }) {
  return (
    <span title={title} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12.5px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}>
      {children}
    </span>
  );
}

/** A labelled readout on a wash of its colour; the value never breaks inside itself. */
function Tile({ k, v, sub, color, name }: { k: string; v: string; sub?: string; color: string; name: string }) {
  return (
    <div data-tile={name} className="min-w-0 rounded-md px-2.5 sm:px-3 py-2" style={{ background: tint(color, 10), boxShadow: "inset 0 0 0 1px " + tint(color, 24) }}>
      <div className="text-[12.5px] font-semibold text-ash leading-snug">{k}</div>
      <div className="font-mono text-[20px] font-semibold leading-tight whitespace-nowrap tabular-nums" style={{ color }}>{v}</div>
      {sub && <div className="font-mono text-[12px] text-pewter leading-snug">{sub}</div>}
    </div>
  );
}

/** A 0–100 share as a ring in a colour, the reading inside. */
function Ring({ value, color, size = 84, label, display }: { value: number; color: string; size?: number; label: string; display: string }) {
  const r = size / 2 - 6, c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, value / 100));
  return (
    <svg data-ring={Math.round(value)} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 22)} strokeWidth={6} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 5} textAnchor="middle" fontSize={size >= 80 ? 17 : 14} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{display}</text>
    </svg>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
function SegmentBar({ parts, label, name, height = 10 }: { parts: { key: string; value: number; color: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-[2px] w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} style={{ width: Math.max(0.8, (p.value / Math.max(1, total)) * 100) + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** A value as a bar against a maximum, the bar in a colour on its faint track. */
function Meter({ value, max, color, height = 8, name }: { value: number; max: number; color: string; height?: number; name?: string }) {
  const w = max > 0 ? Math.max(value > 0 ? 1.5 : 0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div data-meter={name} aria-hidden className="w-full rounded-full overflow-hidden" style={{ height, background: tint(color, 14) }}>
      <div className="h-full rounded-full" style={{ width: w + "%", background: color }} />
    </div>
  );
}

/** A whole as a ring of arcs, each in its colour and as long as its share, a number in the middle. */
function Donut({ parts, size = 132, centre, sub, label }: { parts: { key: string; value: number; color: string; label: string }[]; size?: number; centre: string; sub: string; label: string }) {
  const c = size / 2, r = size / 2 - 11;
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((s, p) => s + p.value, 0);
  const gap = shown.length > 1 ? 3 : 0;
  const pt = (deg: number) => [c + r * Math.sin((deg * Math.PI) / 180), c - r * Math.cos((deg * Math.PI) / 180)] as const;
  let at = 0;
  return (
    <svg data-donut="sources" width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={c} cy={c} r={r} fill="none" stroke="var(--lead)" strokeWidth={14} />
      {total > 0 && shown.map((p) => {
        const span = (p.value / total) * 360;
        const a0 = at + gap / 2, a1 = Math.max(a0 + 1, at + span - gap / 2);
        at += span;
        if (span >= 359.5) return <circle key={p.key} data-arc={p.key} cx={c} cy={c} r={r} fill="none" stroke={p.color} strokeWidth={14} />;
        const [x0, y0] = pt(a0), [x1, y1] = pt(a1);
        return (
          <path key={p.key} data-arc={p.key} d={"M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2)}
            fill="none" stroke={p.color} strokeWidth={14}><title>{p.label}</title></path>
        );
      })}
      <text x={c} y={c + 4} textAnchor="middle" fontSize={26} fontWeight={300} fill="var(--halo)">{centre}</text>
      <text x={c} y={c + 22} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">{sub}</text>
    </svg>
  );
}

/** A source this machine has no account for, or whose read failed, in plain words with what still shows. */
function SourceState({ source, issue, what }: { source: SourceKey; issue: SourceIssue | undefined; what: string }) {
  if (issue?.kind === "failed") {
    return <FeedFailed feed={SOURCE_LABEL[source]} still={"The rest of the page still shows; " + what + " will be back when the next read works."} detail={issue.reason} />;
  }
  return (
    <div data-source-missing={source} className="flex flex-col gap-1.5 rounded-md px-3.5 py-3 min-w-0" style={{ background: tint("var(--ash)", 6), boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
      <div className="text-[15px] font-semibold text-bone">Not connected</div>
      <div className="text-[13.5px] text-ash leading-snug">{SOURCE_LABEL[source]} is not connected on this machine, so {what} are not drawn here.</div>
    </div>
  );
}

// ────────── The signup ring ──────────

const P = (cx: number, cy: number, r: number, phi: number) => [cx + r * Math.sin((phi * Math.PI) / 180), cy - r * Math.cos((phi * Math.PI) / 180)] as const;

/**
 * The last 30 days as one spoke per day around the audience: the newest day at twelve under the hand, older days running
 * back counter-clockwise. A spoke's length is that day's new subscribers; a day at or over the month's average is drawn in
 * the accent, a quieter day in a faint wash of it, and the dashed circle is the average day.
 */
export function SignupRing({ nl, accent = ACCENT.newsletter }: { nl: NewsletterData; accent?: string }) {
  const C = 200, R = 124, L = 40;
  const days = nl.dailyTrend.slice(-30);
  const n = days.length;
  const span = 360 / Math.max(n, 30);
  const max = Math.max(1, ...days.map((d) => d.count));
  const stats = trendStats(days);
  const avgR = R + 4 + ((stats?.mean ?? 0) / max) * L;
  return (
    <figure data-signup-ring={n} className="min-w-0 w-full max-w-[360px] mx-auto">
      <svg viewBox="-34 -6 468 416" className="w-full h-auto block" role="img"
        aria-label={whole(nl.totalActive) + " active subscribers, " + whole(nl.new30d) + " new in 30 days. New subscribers per day, last " + n + " days; " + nl.newToday + " new today."}>
        <circle cx={C} cy={C} r={R} fill={tint(accent, 5)} stroke={accent} strokeWidth={2} strokeOpacity={0.85} />
        <circle cx={C} cy={C} r={R - 20} fill="none" stroke="var(--lead)" strokeWidth={1} />
        {stats && <circle data-average-ring cx={C} cy={C} r={avgR} fill="none" stroke="var(--ash)" strokeOpacity={0.45} strokeWidth={1} strokeDasharray="3 5" />}
        {days.map((d, idx) => {
          const k = n - 1 - idx;
          const phi = -k * span;
          const len = 4 + (d.count / max) * L;
          const [a, b] = [P(C, C, R + 4, phi), P(C, C, R + 4 + len, phi)];
          const [t0, t1] = [P(C, C, R - 14, phi), P(C, C, R - (k % 7 === 0 ? 4 : 8), phi)];
          const newest = k === 0;
          const strong = stats ? d.count >= stats.mean : true;
          return (
            <g key={d.date} data-spoke={d.date}>
              <line x1={t0[0]} y1={t0[1]} x2={t1[0]} y2={t1[1]} stroke="var(--ash)" strokeOpacity={k % 7 === 0 ? 0.62 : 0.3} strokeWidth={k % 7 === 0 ? 1.4 : 1} />
              <line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} strokeLinecap="round"
                stroke={newest ? "var(--hand)" : strong ? accent : tint(accent, 45)} strokeWidth={newest ? 5 : 4}>
                <title>{mmdd(d.date) + " · " + d.count + " new"}</title>
              </line>
              {k > 0 && k % 7 === 0 && (() => {
                const s = Math.abs(Math.sin((phi * Math.PI) / 180));
                const [lx, ly] = P(C, C, R + L + 22 + 14 * s, phi);
                return <text x={lx} y={ly + 6} textAnchor="middle" fontSize={17} fontFamily="var(--mono)" fill="var(--ash)">{mmdd(d.date)}</text>;
              })()}
            </g>
          );
        })}
        <line x1={C} y1={14} x2={C} y2={96} stroke="var(--hand)" strokeWidth={2.6} />
        <path d={"M" + (C - 5) + " 22L" + C + " 12L" + (C + 5) + " 22"} fill="none" stroke="var(--hand)" strokeWidth={2} />
        <circle cx={C} cy={96} r={3.4} fill="var(--hand)" />
        <text x={C} y={C + 10} textAnchor="middle" fontWeight={300} fontSize={54} fill="var(--halo)">{compact(nl.totalActive)}</text>
        <text x={C} y={C + 38} textAnchor="middle" fontSize={17} fontWeight={600} fill="var(--ash)">active subscribers</text>
        <text x={C} y={C + 62} textAnchor="middle" fontSize={17} fontFamily="var(--mono)" fill={accent}>{"+" + whole(nl.new30d) + " in 30 days"}</text>
      </svg>
      <figcaption className="mt-1 flex flex-wrap justify-center gap-x-3 gap-y-1 text-[12.5px] font-semibold text-pewter">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-3 h-[3px] rounded-full" style={{ background: accent }} />at or above an average day</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-3 h-[3px] rounded-full" style={{ background: "var(--hand)" }} />today</span>
      </figcaption>
    </figure>
  );
}

// ────────── Newsletter audience ──────────

export function NewsletterHero({ nl }: { nl: NewsletterData }) {
  const a = ACCENT.newsletter;
  const pace = signupPace(nl.avgPerDay7d, nl.avgPerDay30d);
  const paceColor = pace.word === "slower" ? "var(--warn)" : pace.word === "faster" ? a : "var(--ash)";
  const mark = nextMilestone(nl.totalActive, nl.avgPerDay30d);
  const paceMax = Math.max(nl.avgPerDay7d, nl.avgPerDay30d, 0.1);
  const paidShare = nl.totalActive > 0 ? (nl.premium / nl.totalActive) * 100 : 0;
  return (
    <Region name="newsletter" accent={a} icon={Mail} title="Newsletter audience" meta={whole(nl.totalActive) + " active"} className="lg:col-span-8">
      {/* flex-1: when the cards beside it are taller, the ring sits centred and the readouts spread down the card's full height, not over a blank band */}
      <div className="flex-1 grid gap-x-8 gap-y-6 md:grid-cols-[minmax(0,350px)_minmax(0,1fr)] items-stretch min-w-0">
        {nl.dailyTrend.length > 0 ? <div className="self-center min-w-0"><SignupRing nl={nl} /></div> : (
          <div className="self-center flex flex-col items-center gap-1 py-6">
            <div className="font-light text-[52px] leading-none text-halo">{compact(nl.totalActive)}</div>
            <div className="text-[14px] font-semibold text-ash">active subscribers</div>
          </div>
        )}
        <div className="flex flex-col justify-between gap-5 min-w-0">
          <div className="grid grid-cols-3 gap-2 min-w-0">
            <Tile name="today" k="Today" v={whole(nl.newToday)} sub="new so far" color="var(--hand)" />
            <Tile name="7d" k="7 days" v={whole(nl.new7d)} sub={nl.avgPerDay7d + " a day"} color={a} />
            <Tile name="30d" k="30 days" v={whole(nl.new30d)} sub={nl.avgPerDay30d + " a day"} color={a} />
          </div>

          <div data-pace={pace.word ?? "none"} className="flex flex-col gap-2 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="text-[13.5px] font-semibold text-bone">Signup pace</span>
              {pace.word && (
                <Capsule color={paceColor}>
                  {pace.word === "steady" ? "steady this week" : Math.abs(pace.changePct ?? 0) + "% " + pace.word + " this week"}
                </Capsule>
              )}
            </div>
            {([["7-day average", nl.avgPerDay7d, paceColor === "var(--ash)" ? a : paceColor], ["30-day average", nl.avgPerDay30d, tint(a, 60)]] as const).map(([k, v, c]) => (
              <div key={k} className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "minmax(0,118px) minmax(0,1fr) auto" }}>
                <span className="text-[12.5px] font-semibold text-ash">{k}</span>
                <Meter value={v} max={paceMax} color={c} name={k} />
                <span className={MONO + " text-bone whitespace-nowrap tabular-nums"}>{v}/day</span>
              </div>
            ))}
          </div>

          <div data-paid-split className="flex flex-col gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="text-[13.5px] font-semibold text-bone">Free and premium</span>
              <span className={MONO + " text-pewter"}>{paidShare.toFixed(1)}% premium</span>
            </div>
            <SegmentBar name="paid" label={whole(nl.free) + " free, " + whole(nl.premium) + " premium"}
              parts={[{ key: "free", value: nl.free, color: a }, { key: "premium", value: nl.premium, color: ACCENT.health }]} />
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
              <span className="inline-flex items-center gap-1.5 text-ash"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: a }} /><span className="font-mono text-bone">{whole(nl.free)}</span> free</span>
              <span className="inline-flex items-center gap-1.5 text-ash"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: ACCENT.health }} /><span className="font-mono text-bone">{whole(nl.premium)}</span> premium</span>
            </div>
          </div>

          <div data-milestone={mark.target} className="flex flex-col gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="inline-flex items-center gap-2 whitespace-nowrap text-[13.5px] font-semibold text-bone">Next mark <Capsule color={a}>{compact(mark.target)}</Capsule></span>
              <span className={MONO + " text-pewter"}>{whole(mark.toGo)} to go</span>
            </div>
            <div className="relative h-3 rounded-full min-w-0" style={{ background: tint(a, 14) }} role="img"
              aria-label={Math.round(mark.frac * 100) + "% of the way from " + compact(mark.from) + " to " + compact(mark.target)}>
              <div className="absolute left-0 top-0 bottom-0 rounded-full" style={{ width: mark.frac * 100 + "%", background: "linear-gradient(90deg, " + tint(a, 35) + ", " + a + ")" }} />
              <span aria-hidden className="absolute top-[-3px] bottom-[-3px] w-[3px] rounded-full" style={{ left: "calc(" + mark.frac * 100 + "% - 1.5px)", background: "var(--hand)" }} />
            </div>
            <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-[12.5px] text-pewter">
              <span className="font-mono">{compact(mark.from)}</span>
              {mark.days !== null && <span className="text-ash">about {whole(mark.days)} days at the 30-day pace</span>}
              <span className="font-mono">{compact(mark.target)}</span>
            </div>
          </div>
        </div>
      </div>
    </Region>
  );
}

// ────────── List health and today ──────────

/** Opens and clicks as rings, and the same rates as a hundred readers: lit ones open, the hand-coloured ones click too. */
export function ListHealth({ nl }: { nl: NewsletterData }) {
  const a = ACCENT.health;
  const opens = Math.round(nl.openRate), clicks = Math.min(opens, Math.round(nl.clickRate));
  const clickOfOpen = nl.openRate > 0 ? Math.round((nl.clickRate / nl.openRate) * 100) : null;
  return (
    <Region name="list-health" accent={a} icon={Radio} title="List health" meta={"open " + pct(nl.openRate) + "% · click " + pct(nl.clickRate) + "%"}>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-4 min-w-0">
        <div className="flex items-center gap-4">
          {([["Open rate", nl.openRate, a], ["Click rate", nl.clickRate, "var(--hand)"]] as const).map(([k, v, c]) => (
            <div key={k} className="flex flex-col items-center gap-1">
              <Ring value={v} color={c} label={k + " " + pct(v) + "%"} display={(v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + "%"} />
              <span className="text-[12.5px] font-semibold text-ash">{k}</span>
            </div>
          ))}
        </div>
        <div data-readers={opens} className="grid gap-[3px]" style={{ gridTemplateColumns: "repeat(10, 9px)" }} role="img"
          aria-label={"Of every 100 readers, about " + opens + " open and " + clicks + " click"}>
          {Array.from({ length: 100 }, (_, i) => (
            <span key={i} className="w-[9px] h-[9px] rounded-full"
              style={{ background: i < clicks ? "var(--hand)" : i < opens ? a : tint("var(--ash)", 16) }} />
          ))}
        </div>
      </div>
      <p className="text-[13.5px] text-ash leading-snug">
        Of every 100 readers, about <span className="font-mono text-bone">{opens}</span> open an issue and <span className="font-mono text-bone">{clicks}</span> click a link
        {clickOfOpen !== null && <> · <span className="font-mono text-bone">{clickOfOpen}%</span> of those who open click</>}.
      </p>
    </Region>
  );
}

/** Today so far: its count against an average day, as a ring, and the channels today's signups came through. */
export function TodayCard({ nl }: { nl: NewsletterData }) {
  const a = ACCENT.today;
  const share = nl.avgPerDay30d > 0 ? Math.round((nl.newToday / nl.avgPerDay30d) * 100) : null;
  const rows = todayRows(nl.todayChannels);
  return (
    <Region name="today" accent={a} icon={Sun} title="Today so far">
      <div className="flex items-center gap-4 min-w-0">
        {share !== null && <Ring value={Math.min(100, share)} color={a} size={76} label={nl.newToday + " new today, " + share + "% of an average day"} display={share + "%"} />}
        <div className="min-w-0">
          <div className="text-[15px] text-bone leading-snug"><span className="font-mono text-[22px] font-semibold" style={{ color: a }}>{whole(nl.newToday)}</span> new subscribers</div>
          {share !== null && <div className="text-[13px] text-ash leading-snug">{share}% of an average day ({nl.avgPerDay30d})</div>}
        </div>
      </div>
      {rows.length > 0 ? (
        <div data-today-channels={rows.length} className="flex flex-wrap gap-1.5">
          {rows.map((r) => <Capsule key={r.key} color={a} title={r.key}>{r.name} <span className="font-mono">{r.count}</span></Capsule>)}
        </div>
      ) : (
        <div className="text-[13px] text-pewter">No signups have come in yet today.</div>
      )}
    </Region>
  );
}

// ────────── Daily signups ──────────

/** Thirty days of signups as bars on the average line, the best day marked, the weeks summed below, every day behind an expand. */
export function SignupBars({ nl }: { nl: NewsletterData }) {
  const a = ACCENT.signups;
  const days = nl.dailyTrend.slice(-30);
  const stats = trendStats(days);
  if (!stats) {
    return (
      <Region name="signups" accent={a} icon={TrendingUp} title="New subscribers by day" className="lg:col-span-8">
        <div className="text-[14px] text-ash">No daily signups were reported for the last 30 days.</div>
      </Region>
    );
  }
  const max = Math.max(1, ...days.map((d) => d.count));
  const runs = weeklyRuns(days).reverse();
  const runMax = Math.max(1, ...runs.map((r) => r.total));
  const n = days.length;
  return (
    <Region name="signups" accent={a} icon={TrendingUp} title="New subscribers by day" meta={"last " + n + " days · " + whole(stats.total) + " in all"} className="lg:col-span-8">
      {/* The bars take whatever height the card has beyond its 196 px floor, so a taller card beside it leaves no blank band. */}
      <div className="relative min-w-0 flex-1" style={{ minHeight: 196 }}>
        <div data-daily-bars={n} className="absolute inset-x-0 top-5 bottom-0 flex items-end gap-[3px]" role="img"
          aria-label={"New subscribers per day for the last " + n + " days; best day " + mmdd(stats.best.date) + " with " + stats.best.count + "; average " + stats.mean.toFixed(1) + " a day"}>
          {days.map((d, i) => {
            const last = i === n - 1;
            const best = d.date === stats.best.date;
            const c = last ? "var(--hand)" : d.count >= stats.mean ? a : tint(a, 42);
            return (
              <span key={d.date} data-day={d.date} title={mmdd(d.date) + " · " + d.count + " new"} className="relative flex-1 min-w-[4px] h-full flex items-end">
                <span className="w-full rounded-t-[2px]" style={{ height: Math.max(2, (d.count / max) * 100) + "%", background: c }} />
                {best && (
                  <span className="absolute left-1/2 -translate-x-1/2 font-mono text-[12px] font-semibold whitespace-nowrap" style={{ bottom: "calc(" + (d.count / max) * 100 + "% + 3px)", color: a }}>{d.count}</span>
                )}
              </span>
            );
          })}
          <span aria-hidden data-average-line className="absolute inset-x-0 border-t border-dashed pointer-events-none" style={{ bottom: (stats.mean / max) * 100 + "%", borderColor: tint("var(--halo)", 45) }} />
        </div>
      </div>
      <div className="relative h-4 -mt-2 min-w-0" aria-hidden>
        {days.map((d, i) => (n - 1 - i) % 7 === 0 ? (
          <span key={d.date} className="absolute font-mono text-[12px] text-pewter whitespace-nowrap"
            style={i === n - 1 ? { right: 0 } : { left: "calc(" + ((i + 0.5) / n) * 100 + "% - 18px)" }}>{i === n - 1 ? "today" : mmdd(d.date)}</span>
        ) : null)}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ash">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-4 border-t border-dashed" style={{ borderColor: tint("var(--halo)", 60) }} />average <span className="font-mono text-bone">{stats.mean.toFixed(1)}</span> a day</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: a }} />best <span className="font-mono text-bone">{mmdd(stats.best.date)} · {stats.best.count}</span></span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: "var(--hand)" }} />today <span className="font-mono text-bone">{days[n - 1]!.count}</span></span>
      </div>
      <div data-weeks={runs.length} className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(118px, 1fr))" }}>
        {runs.map((r) => (
          <div key={r.from} data-week={r.from} className="min-w-0 rounded-md px-2.5 py-2 flex flex-col gap-1.5" style={{ background: tint(a, 8), boxShadow: "inset 0 0 0 1px " + tint(a, 20) }}>
            <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{r.days === 1 ? mmdd(r.from) : mmdd(r.from) + "–" + mmdd(r.to)}</span>
            <span className="flex items-baseline gap-1.5"><span className="font-mono text-[17px] font-semibold text-halo">{whole(r.total)}</span><span className="text-[12px] text-pewter">{r.days === 7 ? "in the week" : "in " + r.days + " days"}</span></span>
            <Meter value={r.total} max={runMax} color={a} height={5} />
          </div>
        ))}
      </div>
      <details data-every-day className="group min-w-0">
        <summary className="inline-flex items-center gap-1.5 cursor-pointer text-[13px] font-semibold text-ash hover:text-halo list-none [&::-webkit-details-marker]:hidden">
          <ChevronDown className="w-4 h-4 transition-transform -rotate-90 group-open:rotate-0" strokeWidth={1.8} />
          Every day, with its count
        </summary>
        <ul className="mt-3 grid gap-1.5 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))" }}>
          {[...days].reverse().map((d) => (
            <li key={d.date} className="flex items-baseline justify-between gap-2 rounded px-2 py-1 font-mono text-[12.5px]" style={{ background: tint(d.count >= stats.mean ? a : "var(--ash)", 8) }}>
              <span className="text-pewter">{mmdd(d.date)}</span><span className="text-bone">{d.count}</span>
            </li>
          ))}
        </ul>
      </details>
    </Region>
  );
}

// ────────── Where they came from ──────────

export function Sources({ nl }: { nl: NewsletterData }) {
  const rows = sourceRows(nl.channels30d, nl.todayChannels);
  const a = ACCENT.sources;
  if (rows.length === 0) {
    return (
      <Region name="sources" accent={a} icon={Target} title="Where they came from" className="lg:col-span-4">
        <div className="text-[14px] text-ash">No signups in the last 30 days carried a channel.</div>
      </Region>
    );
  }
  const total = rows.reduce((s, r) => s + r.count, 0);
  const maxRow = rows[0]!.count;
  return (
    <Region name="sources" accent={a} icon={Target} title="Where they came from" meta="last 30 days" className="lg:col-span-4">
      <div className="flex flex-wrap items-center gap-5 min-w-0">
        <Donut centre={whole(total)} sub="signups" label={rows.map((r) => r.name + " " + r.count).join(", ")}
          parts={rows.map((r, i) => ({ key: r.key, value: r.count, color: sourceColor(i), label: r.name + " " + r.count + " (" + Math.round(r.share) + "%)" }))} />
        <p className="text-[13.5px] text-ash leading-snug min-w-0 flex-1 basis-[150px]">
          <span className="font-semibold text-bone">{rows[0]!.name}</span> brought <span className="font-mono text-bone">{Math.round(rows[0]!.share)}%</span> of the month's new subscribers.
        </p>
      </div>
      <ul className="flex flex-col gap-2.5 min-w-0">
        {rows.map((r, i) => (
          <li key={r.key} data-source={r.key} className="flex flex-col gap-1 min-w-0">
            <div className="flex items-baseline gap-2 min-w-0">
              <span aria-hidden className="w-2.5 h-2.5 rounded-[2px] shrink-0 self-center" style={{ background: sourceColor(i) }} />
              <span className="text-[13.5px] font-semibold text-bone min-w-0" title={r.key}>{r.name}</span>
              <span className="ml-auto font-mono text-[12.5px] text-bone whitespace-nowrap">{whole(r.count)}</span>
              <span className="font-mono text-[12.5px] text-pewter whitespace-nowrap w-[38px] text-right">{Math.round(r.share)}%</span>
            </div>
            <Meter value={r.count} max={maxRow} color={sourceColor(i)} height={5} />
          </li>
        ))}
      </ul>
      {nl.newToday > 0 && Object.keys(nl.todayChannels).length > 0 && (
        <div className="mt-auto pt-3 border-t border-[color:var(--line-1)] flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] text-ash leading-snug min-w-0">
          <span className="font-semibold text-bone">Today:</span>
          {todayRows(nl.todayChannels).map((r) => <span key={r.key} className="whitespace-nowrap">{r.name} <span className="font-mono text-bone">{r.count}</span></span>)}
        </div>
      )}
    </Region>
  );
}

// ────────── YouTube ──────────

const VIDEOS_OPEN = 3;

export function YoutubeCard({ yt, issue }: { yt: YoutubeData | null; issue?: SourceIssue }) {
  const a = ACCENT.youtube;
  if (!yt) {
    return (
      <Region name="youtube" accent={a} icon={Video} title="YouTube" className="lg:col-span-7">
        <SourceState source="youtube" issue={issue} what="subscribers, views and the latest videos" />
      </Region>
    );
  }
  const perVideo = yt.videoCount > 0 ? yt.totalViews / yt.videoCount : null;
  // Three videos stand open and the rest sit behind an expand, so the card keeps to the height of the cards beside it.
  const recent = yt.recentVideos.slice(0, VIDEOS_OPEN);
  const more = yt.recentVideos.slice(VIDEOS_OPEN);
  const maxViews = Math.max(1, ...yt.recentVideos.map((v) => v.views));
  const recentAvg = recent.length > 0 ? recent.reduce((s, v) => s + v.views, 0) / recent.length : null;
  const row = (v: YoutubeData["recentVideos"][number], i: number) => (
    <li key={i + v.title} data-video={i} className="grid gap-x-3 gap-y-1.5 min-w-0" style={{ gridTemplateColumns: "26px minmax(0,1fr)" }}>
      <span className="inline-flex items-center justify-center w-[26px] h-[26px] rounded-full font-mono text-[12.5px] font-semibold" style={{ background: tint(a, 16), color: a }}>{i + 1}</span>
      <div className="flex flex-col gap-1.5 min-w-0">
        <span className="text-[14px] font-semibold text-bone leading-snug">{v.title}</span>
        <div className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
          <Meter value={v.views} max={maxViews} color={a} height={6} />
          <span className="font-mono text-[12.5px] text-bone whitespace-nowrap">{whole(v.views)} views</span>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12.5px] text-pewter">
          <span>{whole(v.likes)} likes</span><span>{whole(v.comments)} comments</span>
        </div>
      </div>
    </li>
  );
  return (
    <Region name="youtube" accent={a} icon={Video} title="YouTube" meta="channel" className="lg:col-span-7">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 min-w-0">
        <div className="min-w-0">
          <div className="font-light text-[40px] leading-none text-halo tabular-nums">{compact(yt.subscribers)}</div>
          <div className="mt-1 text-[13.5px] font-semibold text-ash">subscribers</div>
        </div>
        <div className="grid grid-cols-3 gap-2 flex-1 min-w-[260px]">
          <Tile name="views" k="Views" v={compact(yt.totalViews)} color={a} />
          <Tile name="videos" k="Videos" v={whole(yt.videoCount)} color={a} />
          {perVideo !== null && <Tile name="per-video" k="Per video" v={compact(perVideo)} color={a} />}
        </div>
      </div>
      {recent.length > 0 ? (
        <div className="flex flex-col gap-3 min-w-0">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="text-[13.5px] font-semibold text-bone">Latest videos</span>
            {recentAvg !== null && <span className={MONO + " text-pewter"}>{compact(recentAvg)} views on average</span>}
          </div>
          <ol className="flex flex-col gap-3.5 min-w-0">{recent.map(row)}</ol>
          {more.length > 0 && (
            <details className="group min-w-0">
              <summary className="inline-flex items-center gap-1.5 cursor-pointer text-[13px] font-semibold text-ash hover:text-halo list-none [&::-webkit-details-marker]:hidden">
                <ChevronDown className="w-4 h-4 transition-transform -rotate-90 group-open:rotate-0" strokeWidth={1.8} />
                {more.length} more videos
              </summary>
              <ol className="mt-3 flex flex-col gap-3.5 min-w-0">{more.map((v, i) => row(v, i + VIDEOS_OPEN))}</ol>
            </details>
          )}
        </div>
      ) : (
        <div className="text-[13.5px] text-pewter">No recent videos were reported.</div>
      )}
    </Region>
  );
}

// ────────── Web traffic ──────────

export function WebCard({ web, issue }: { web: WebData | null; issue?: SourceIssue }) {
  const a = ACCENT.web;
  if (!web) {
    return (
      <Region name="web" accent={a} icon={Globe} title="Web traffic">
        <SourceState source="web" issue={issue} what="pageviews and visitors" />
      </Region>
    );
  }
  const days = rangeDays(web.range);
  const perVisitor = web.visitors > 0 ? web.pageviews / web.visitors : null;
  const max = Math.max(web.pageviews, web.visitors, 1);
  return (
    <Region name="web" accent={a} icon={Globe} title="Web traffic" meta={rangeWords(web.range)}>
      <div className="flex flex-col gap-2.5 min-w-0">
        {([["Pageviews", web.pageviews, a], ["Visitors", web.visitors, tint(a, 60)]] as const).map(([k, v, c]) => (
          <div key={k} className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "minmax(0,84px) minmax(0,1fr) auto" }}>
            <span className="text-[13px] font-semibold text-ash">{k}</span>
            <Meter value={v} max={max} color={c} height={10} name={k} />
            <span className="font-mono text-[15px] font-semibold text-halo whitespace-nowrap tabular-nums">{compact(v)}</span>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-3 gap-2 min-w-0">
        {days !== null && <Tile name="views-a-day" k="Per day" v={compact(web.pageviews / days)} sub="views" color={a} />}
        {days !== null && <Tile name="visitors-a-day" k="Per day" v={compact(web.visitors / days)} sub="visitors" color={a} />}
        {perVisitor !== null && <Tile name="pages-each" k="Per visit" v={perVisitor.toFixed(2)} sub="pages" color={a} />}
      </div>
      <div className="font-mono text-[12.5px] text-pewter">{whole(web.pageviews)} pageviews · {whole(web.visitors)} visitors</div>
    </Region>
  );
}

// ────────── Goals the audience feeds ──────────

/** A goal's id as a plain label: "G5" reads "Goal 5"; any other id stands as it is. Pure. */
export function goalLabel(id: string): string {
  const m = /^G(\d+)$/i.exec(id.trim());
  return m ? "Goal " + m[1] : id;
}

/** `campaignsOn`: whether this install has the Campaigns page, which the card links to for each goal's pace. */
export function AudienceGoals({ goals, campaignsOn = true }: { goals: GoalsData | null; campaignsOn?: boolean }) {
  const rows = audienceGoals(goals);
  if (rows.length === 0) return null;
  const a = ACCENT.goals;
  return (
    <Region name="goals" accent={a} icon={Target} title="Goals this feeds" meta={rows.length + (rows.length === 1 ? " goal" : " goals")}
      action={campaignsOn ? <Link href="/campaigns" className="inline-flex items-center gap-1 text-[13px] font-semibold text-ash hover:text-halo whitespace-nowrap">pace on Campaigns <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.8} /></Link> : undefined}>
      <ul className="flex flex-col gap-2 min-w-0">
        {rows.map((g, i) => (
          <li key={g.id} data-goal={g.id} className="grid items-start gap-x-3 min-w-0 rounded-md px-2.5 py-2" style={{ gridTemplateColumns: "auto minmax(0,1fr)", background: tint(sourceColor(i), 7), boxShadow: "inset 0 0 0 1px " + tint(sourceColor(i), 18) }}>
            <span className="text-[12px] font-semibold rounded px-1.5 leading-[20px] whitespace-nowrap" style={{ background: tint(sourceColor(i), 18), color: sourceColor(i) }}>{goalLabel(g.id)}</span>
            <span className="flex flex-col gap-1.5 min-w-0">
              <span className="text-[13.5px] text-bone leading-snug" title={g.text}>{goalStatement(g.text)}</span>
              {g.progress !== null && (
                <span data-goal-progress={g.progress} className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                  <Meter value={g.progress} max={100} color={sourceColor(i)} height={6} />
                  <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{g.progress}% there</span>
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Region>
  );
}

// ────────── Header and body ──────────

export function GrowthHeaderStats({ data }: { data: GrowthData }) {
  const nl = data.newsletter;
  const issues = sourceIssues(data.errors);
  const pips: Array<{ k: string; v: string; c: string }> = [];
  if (nl) {
    pips.push({ k: "subscribers", v: compact(nl.totalActive), c: ACCENT.newsletter });
    pips.push({ k: "30 days", v: "+" + whole(nl.new30d), c: ACCENT.signups });
    pips.push({ k: "open", v: pct(nl.openRate) + "%", c: ACCENT.health });
  }
  if (data.youtube) pips.push({ k: "YouTube", v: compact(data.youtube.subscribers), c: ACCENT.youtube });
  if (data.web) pips.push({ k: "web views", v: compact(data.web.pageviews), c: ACCENT.web });
  return (
    <div data-header-stats className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px] min-w-0">
      {pips.map((p) => (
        <span key={p.k} className="inline-flex items-center gap-1.5 whitespace-nowrap text-ash">
          <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: p.c }} />{p.k} <span className="font-semibold text-halo">{p.v}</span>
        </span>
      ))}
      {issues.length > 0 && (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap" style={{ color: "var(--warn)" }}>
          <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: "var(--warn)" }} />
          {issues.length === 1 ? "1 source needs attention" : issues.length + " sources need attention"}
        </span>
      )}
      {/* the stamp vouches for the reader's own numbers; a sample has none */}
      {data.generatedAt && !sampleOf(data) && <span className="text-pewter whitespace-nowrap">updated {fmtDateTime(data.generatedAt)}</span>}
    </div>
  );
}

/** The whole page under the header, from the route's data and the goals. */
export function GrowthBody({ data, goals, campaignsOn = true }: { data: GrowthData; goals: GoalsData | null; campaignsOn?: boolean }) {
  // A sampled audience draws inside the calm-sample scope (data-sampled), each card marked Sample in its own header.
  const sampled = !!sampleOf(data);
  return (
    <SampledCtx.Provider value={sampled}>
      <div data-sampled={sampled ? "true" : undefined} className="min-w-0"><GrowthSections data={data} goals={goals} campaignsOn={campaignsOn} /></div>
    </SampledCtx.Provider>
  );
}

function GrowthSections({ data, goals, campaignsOn }: { data: GrowthData; goals: GoalsData | null; campaignsOn: boolean }) {
  const nl = data.newsletter;
  const issues = sourceIssues(data.errors);
  const nothing = !nl && !data.youtube && !data.web;
  if (nothing && issues.length === 0) {
    return (
      <EmptyStateGuide
        section="Growth"
        description={data.reason ?? "No audience source is connected on this machine yet, so there are no newsletter, YouTube or web numbers to draw."}
        hideInterview
        daPromptExample="help me connect my newsletter, YouTube and web numbers"
      />
    );
  }
  const otherIssues = issues.filter((i) => i.source === "other" || (i.kind === "failed" && i.source === "newsletter" && nl));
  return (
    <div className="flex flex-col gap-6 min-w-0">
      {otherIssues.map((i, k) => <FeedFailed key={k} feed={i.source === "other" ? "One audience source" : SOURCE_LABEL[i.source as SourceKey]} still="Everything else on this page still shows." detail={i.reason} />)}
      {nl ? (
        <>
          <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
            <NewsletterHero nl={nl} />
            <div className="lg:col-span-4 flex flex-col gap-6 min-w-0 [&>section]:flex-1">
              <ListHealth nl={nl} />
              <TodayCard nl={nl} />
            </div>
          </div>
          <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
            <SignupBars nl={nl} />
            <Sources nl={nl} />
          </div>
        </>
      ) : (
        <Region name="newsletter" accent={ACCENT.newsletter} icon={Mail} title="Newsletter audience">
          <SourceState source="newsletter" issue={issueFor(issues, "newsletter")} what="subscribers, daily signups, channels and list health" />
        </Region>
      )}
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <YoutubeCard yt={data.youtube} issue={issueFor(issues, "youtube")} />
        <div className="lg:col-span-5 flex flex-col gap-6 min-w-0 [&>section]:flex-1">
          <WebCard web={data.web} issue={issueFor(issues, "web")} />
          <AudienceGoals goals={goals} campaignsOn={campaignsOn} />
        </div>
      </div>
    </div>
  );
}
