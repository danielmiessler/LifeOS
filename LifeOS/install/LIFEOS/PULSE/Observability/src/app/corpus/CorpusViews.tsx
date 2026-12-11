"use client";
// The views of /corpus (Pulse ISA F44, ISC-871): everything published on one ring, one row per channel,
// the index's health with its sync history, the search, and how each source is kept. Each view takes its data as
// props, so tests/glow-corpus.test.tsx renders them without a server; page.tsx reads /api/corpus, runs the search
// and mounts them. Colours are theme variables only (HALO-13): the series palette per channel, role tokens for state.
import { useState, type FormEvent, type ReactNode } from "react";
import {
  Activity, AtSign, Briefcase, Database, ExternalLink, FileText, History, Library, Mail, Mic, Package, PenLine, Radio, Search, Tags, Video,
  type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import { Button } from "@/components/ui/button";
import { tint } from "@/app/work/workPalette";
import { SERIES } from "@/lib/halo-series";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import {
  TONE_COLOR, age, agoWords, alarms, byKind, channelMeta, daysSince, fracYear, hitSummary, num, plural, projectedLabel, sentence, sharePct,
  stamp, statusWord, toneOf, yearSpan, type Channel, type CorpusData, type Run, type SearchView, type Theme, type ThemesView,
} from "./corpusData";

/** Each section's accent, so the four sections read apart. */
export const ACCENT = { body: SERIES[2], health: SERIES[3], search: SERIES[5], sources: SERIES[4], themes: SERIES[7] } as const;
/** How many sync runs the history lists before its expander. */
export const RUN_PREVIEW = 6;

const CHANNEL_ICON: Record<string, LucideIcon> = { video: Video, blog: PenLine, newsletter: Mail, linkedin: Briefcase, tweet: AtSign, podcast: Mic, article: FileText, project: Package };
const iconOf = (source: string) => CHANNEL_ICON[source] ?? Radio;

// ────────── Marks ──────────

/** A coloured section: a glass card with its accent along the top, a faint wash of it, and its heading. */
function Region({ name, accent, title, icon: Icon, meta, children, className }: {
  name: string; accent: string; title: ReactNode; icon: LucideIcon; meta?: ReactNode; children: ReactNode; className?: string;
}) {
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
function Ring({ part, whole, color, label, size, display, unit }: { part: number; whole: number; color: string; label: string; size: number; display: string; unit?: string }) {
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
      <text x={size / 2} y={size / 2 + 7} textAnchor="middle" fontSize={size >= 100 ? 22 : 15} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {display}{unit && <tspan fontSize={13} fill="var(--pewter)">{unit}</tspan>}
      </text>
    </svg>
  );
}

// ────────── Header ──────────

export function CorpusHeaderStats({ data, now }: { data: CorpusData; now: number }) {
  const complete = data.channels.filter((c) => c.scan?.status === "complete").length;
  const run = data.runs[0];
  const health = projectedLabel(data.projected, data.projectionTotal);
  return (
    <div className="flex flex-wrap items-center gap-2 min-w-0" data-header-stats>
      <Capsule color={ACCENT.health} dot>{health === "–" ? "index empty" : health + "% indexed"}</Capsule>
      <Capsule color={complete === data.channels.length ? "var(--ok)" : "var(--warn)"} dot>{complete} of {data.channels.length} sources synced</Capsule>
      {run && <Capsule color={TONE_COLOR[toneOf(run.status)]} dot>{run.word} {statusWord(run.status)} · {age(run.startedAt, now)}</Capsule>}
    </div>
  );
}

/** The page line: an alarm leads it, in flare, before the totals. */
export function CorpusSubtitle({ data }: { data: CorpusData | null }) {
  if (!data) return <>Everything published, indexed and searchable.</>;
  const { parts } = alarms(data);
  const totals = num(data.total) + " documents across " + data.channels.length + " sources.";
  return parts.length ? (
    <><span className="text-flare font-semibold">{parts.join(" · ")}.</span> {totals}</>
  ) : (
    <>Everything published, indexed and searchable. {totals}</>
  );
}

// ────────── Everything published ──────────

const RING = 320, C = RING / 2, SWEEP = 280;
const polar = (r: number, deg: number) => [C + r * Math.sin((deg * Math.PI) / 180), C - r * Math.cos((deg * Math.PI) / 180)] as const;
function arc(r: number, a0: number, a1: number): string {
  const [x0, y0] = polar(r, a0), [x1, y1] = polar(r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + " A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
}

/**
 * Each channel gets a track on the ring, with its arc spanning the first through latest year of publication,
 * a dot where it last published (ringed when that was this week), the year marks around the outside, the total inside.
 */
export function YearsRing({ channels, total, now }: { channels: Channel[]; total: number; now: number }) {
  const span = yearSpan(channels, now);
  const years = span.to + 1 - span.from;
  const angle = (y: number) => -SWEEP / 2 + (Math.max(0, Math.min(years, y - span.from)) / years) * SWEEP;
  const outer = 124, step = channels.length > 7 ? 60 / channels.length : 8.5;
  const marks = [span.from, ...Array.from({ length: 10 }, (_, i) => Math.ceil(span.from / 10) * 10 + i * 10).filter((y) => y > span.from + 2 && y < span.to - 2), span.to];
  const label = "Published from " + span.from + " to " + span.to + ": " + channels.map((c) => c.long + " since " + (c.oldest ? c.oldest.slice(0, 4) : "an unknown year")).join(", ");
  return (
    <svg data-years-ring={span.from + "-" + span.to} viewBox={"0 0 " + RING + " " + RING} className="w-full max-w-[320px] h-auto shrink-0 mx-auto" role="img" aria-label={label}>
      <title>{label}</title>
      {marks.map((y) => {
        const a = angle(y + (y === span.to ? 1 : 0));
        const [x1, y1] = polar(outer + 6, a), [x2, y2] = polar(outer + 11, a), [lx, ly] = polar(outer + 22, a);
        // Labels sit centred on their mark, so the leftmost and rightmost years stay inside the ring's box.
        return (
          <g key={y}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--pewter)" strokeWidth={1.2} />
            <text x={lx} y={ly + 4.5} textAnchor="middle" fontSize={13} fill="var(--ash)" fontFamily="var(--mono)">{y}</text>
          </g>
        );
      })}
      {channels.map((c, i) => {
        const r = outer - i * step;
        const a0 = fracYear(c.oldest), a1 = fracYear(c.newest);
        const d = daysSince(c.newest, now);
        return (
          <g key={c.source} data-track={c.source}>
            <path d={arc(r, -SWEEP / 2, SWEEP / 2)} fill="none" stroke={tint(c.accent, 22)} strokeWidth={5} strokeLinecap="round" />
            {a0 !== null && a1 !== null && (
              <path d={arc(r, angle(a0), Math.max(angle(a0) + 1.5, angle(a1)))} fill="none" stroke={c.accent} strokeWidth={5} strokeLinecap="round" />
            )}
            {a1 !== null && (() => {
              const [x, y] = polar(r, angle(a1));
              return (
                <>
                  {d !== null && d < 7 && <circle cx={x} cy={y} r={6} fill="none" stroke={tint(c.accent, 60)} strokeWidth={1.5} />}
                  <circle cx={x} cy={y} r={3.2} fill={c.accent} stroke="var(--midnight)" strokeWidth={1} />
                </>
              );
            })()}
          </g>
        );
      })}
      <text x={C} y={C - 6} textAnchor="middle" fontSize={27} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{num(total)}</text>
      <text x={C} y={C + 14} textAnchor="middle" fontSize={13} fill="var(--ash)">pieces published</text>
      <text x={C} y={C + 31} textAnchor="middle" fontSize={13} fill="var(--pewter)" fontFamily="var(--mono)">{years} years</text>
    </svg>
  );
}

/** One channel: its name, count and share, a bar of that share, then when it began and last published. It filters the search. */
function ChannelRow({ c, total, now, active, onPick, failed }: { c: Channel; total: number; now: number; active: boolean; onPick: (s: string) => void; failed: boolean }) {
  const Icon = iconOf(c.source);
  const d = daysSince(c.newest, now);
  const fresh = d !== null && d < 7;
  return (
    <li data-channel={c.source} className="min-w-0">
      <button type="button" aria-pressed={active} onClick={() => onPick(c.source)} title={"Search only " + c.long.toLowerCase()}
        className="w-full text-left flex flex-col gap-1 rounded-md px-2.5 py-1.5 cursor-pointer min-w-0 transition-colors"
        style={{ background: active ? tint(c.accent, 16) : "transparent", boxShadow: active ? "inset 0 0 0 1px " + tint(c.accent, 45) : undefined }}>
        <span className="flex items-baseline gap-2 min-w-0">
          <Icon className="w-4 h-4 shrink-0 self-center" strokeWidth={1.8} style={{ color: c.accent }} aria-hidden />
          <span className="text-[14px] font-semibold text-bone min-w-0">{c.long}</span>
          <span className="ml-auto font-mono text-[14px] text-halo tabular-nums whitespace-nowrap">{num(c.documents)}</span>
          <span className="font-mono text-[12px] text-pewter w-[38px] text-right whitespace-nowrap">{sharePct(c.documents, total)}</span>
        </span>
        <span className="block h-[5px] rounded-full overflow-hidden" style={{ background: tint(c.accent, 12) }} aria-hidden>
          <span className="block h-full rounded-full" style={{ width: "max(4px, " + (total ? (c.documents / total) * 100 : 0) + "%)", background: c.accent }} />
        </span>
        <span className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[12.5px] text-ash leading-snug">
          <span className="whitespace-nowrap">since {c.oldest ? c.oldest.slice(0, 4) : "an unknown year"}</span>
          <span className="whitespace-nowrap" style={{ color: fresh ? c.accent : undefined, fontWeight: fresh ? 600 : undefined }}>latest {agoWords(d)}</span>
          {c.undated > 0 && <span className="whitespace-nowrap text-pewter">{num(c.undated)} undated</span>}
          {failed && <span className="whitespace-nowrap font-semibold text-flare">scan failed</span>}
        </span>
      </button>
    </li>
  );
}

/** Where a day count sits on the recency axis: a log scale from today to two years and beyond, 0 to 1. Pure. */
export function recencyPos(days: number): number {
  return Math.max(0, Math.min(1, Math.log1p(Math.max(0, days)) / Math.log1p(730)));
}

/** Stacks dots that would touch into lanes, nearest-first, so every channel's dot stays visible. Pure. */
export function recencyLanes(xs: readonly number[], gap: number, lanes: number): number[] {
  const placed: Array<{ x: number; lane: number }> = [];
  return xs.map((x) => {
    let lane = 0;
    while (lane < lanes - 1 && placed.some((p) => p.lane === lane && Math.abs(p.x - x) < gap)) lane++;
    placed.push({ x, lane });
    return lane;
  });
}

const REC_W = 320, REC_PAD = 10;
const REC_TICKS: Array<[number, string]> = [[0, "today"], [7, "1 w"], [30, "1 mo"], [182, "6 mo"], [730, "2 y+"]];

/** How long since each channel last published: one dot per channel, in its colour, on a log axis from today to two years. */
export function RecencyStrip({ channels, now }: { channels: Channel[]; now: number }) {
  const dated = channels.map((c) => ({ c, d: daysSince(c.newest, now) })).filter((x): x is { c: Channel; d: number } => x.d !== null).sort((a, b) => a.d - b.d);
  const xOf = (d: number) => REC_PAD + recencyPos(d) * (REC_W - REC_PAD * 2);
  const lanes = recencyLanes(dated.map((x) => xOf(x.d)), 13, 4);
  const label = "How long since each channel last published: " + dated.map((x) => x.c.long + " " + agoWords(x.d)).join(", ");
  if (dated.length === 0) return <p className="text-[13px] text-ash">No channel has a dated piece yet.</p>;
  const REC_AXIS = 26 + Math.max(0, ...lanes) * 14;
  return (
    <svg data-recency={dated.length} viewBox={"0 0 " + REC_W + " " + (REC_AXIS + 22)} className="w-full max-w-[320px] h-auto" role="img" aria-label={label}>
      <title>{label}</title>
      <line x1={REC_PAD} y1={REC_AXIS} x2={REC_W - REC_PAD} y2={REC_AXIS} stroke="var(--line-2)" strokeWidth={1} />
      {REC_TICKS.map(([d, w], i) => {
        const x = xOf(d);
        return (
          <g key={w}>
            <line x1={x} y1={REC_AXIS - 4} x2={x} y2={REC_AXIS + 4} stroke="var(--pewter)" strokeWidth={1} />
            <text x={x} y={REC_AXIS + 18} textAnchor={i === 0 ? "start" : i === REC_TICKS.length - 1 ? "end" : "middle"} fontSize={12} fill="var(--pewter)" fontFamily="var(--mono)">{w}</text>
          </g>
        );
      })}
      {dated.map(({ c, d }, i) => {
        const x = xOf(d), y = REC_AXIS - 12 - lanes[i]! * 14;
        return (
          <g key={c.source} data-recent={c.source}>
            <title>{c.long + ": latest " + agoWords(d)}</title>
            <line x1={x} y1={y} x2={x} y2={REC_AXIS} stroke={tint(c.accent, 45)} strokeWidth={1} />
            {d < 7 && <circle cx={x} cy={y} r={8} fill="none" stroke={tint(c.accent, 55)} strokeWidth={1.2} />}
            <circle cx={x} cy={y} r={5} fill={c.accent} stroke="var(--midnight)" strokeWidth={1} />
          </g>
        );
      })}
    </svg>
  );
}

/** What kind of work the record holds: one bar split by kind, each with its count. */
function KindStrip({ channels, total }: { channels: Channel[]; total: number }) {
  const kinds = byKind(channels);
  return (
    <div className="flex flex-col gap-2" data-kinds>
      <div className="flex rounded-full overflow-hidden gap-px w-full h-[10px]" style={{ background: "var(--lead)" }} role="img"
        aria-label={kinds.map((k) => k.label + " " + num(k.documents)).join(", ")}>
        {kinds.map((k) => <span key={k.kind} data-kind={k.kind} style={{ width: "max(4px, " + (k.documents / Math.max(1, total)) * 100 + "%)", background: k.accent }} />)}
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        {kinds.map((k) => (
          <span key={k.kind} className="inline-flex items-baseline gap-1.5 text-[13px] text-ash whitespace-nowrap">
            <span aria-hidden className="w-[9px] h-[9px] rounded-[2px] self-center" style={{ background: k.accent }} />
            <span className="font-semibold text-bone">{k.label}</span>
            <span className="font-mono text-[12.5px]">{num(k.documents)}</span>
            <span className="font-mono text-[12px] text-pewter">{sharePct(k.documents, total)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

export function EverythingPublished({ data, now, source, onPick }: { data: CorpusData; now: number; source: string | null; onPick: (s: string | null) => void }) {
  const { failedScans } = alarms(data);
  const span = yearSpan(data.channels, now);
  const latest = [...data.channels].filter((c) => c.newest).sort((a, b) => (b.newest ?? "").localeCompare(a.newest ?? ""))[0];
  const week = data.channels.filter((c) => { const d = daysSince(c.newest, now); return d !== null && d < 7; });
  return (
    <Region name="body" accent={ACCENT.body} icon={Library} title="Everything published"
      meta={plural(data.channels.length, "channel") + " · since " + span.from}>
      <p className="text-[14px] leading-snug text-ash">
        {week.length} of {data.channels.length} channels published this week{latest ? <>; the newest piece is in {latest.long}, {agoWords(daysSince(latest.newest, now))}</> : null}.
        {" "}Pick a channel to search only it.
      </p>
      <div className="grid gap-6 grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)] items-start">
        <div className="flex flex-col gap-4 min-w-0">
          <YearsRing channels={data.channels} total={data.total} now={now} />
          <div className="flex flex-col gap-2 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">By kind of work</span>
            <KindStrip channels={data.channels} total={data.total} />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">How long since each channel last published</span>
            <RecencyStrip channels={data.channels} now={now} />
          </div>
        </div>
        <ul className="flex flex-col gap-1 min-w-0" aria-label="Channels">
          <li className="min-w-0">
            <button type="button" aria-pressed={source === null} onClick={() => onPick(null)}
              className="w-full text-left flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md px-2.5 py-1.5 cursor-pointer min-w-0"
              style={{ background: source === null ? tint("var(--halo)", 8) : "transparent", boxShadow: source === null ? "inset 0 0 0 1px var(--line-2)" : undefined }}>
              <Database className="w-4 h-4 shrink-0 self-center text-halo" strokeWidth={1.8} aria-hidden />
              <span className="text-[14px] font-bold text-halo">All channels</span>
              <span className="ml-auto font-mono text-[14px] text-halo tabular-nums">{num(data.total)}</span>
              {/* On a phone the note takes its own line under the row, so it never pushes the share past the screen's edge. */}
              {failedScans.length > 0 && <span className="max-sm:order-last max-sm:basis-full max-sm:pl-6 text-[12.5px] font-semibold text-flare whitespace-nowrap">{failedScans.length} of {data.channels.length} sources failed last scan</span>}
              <span className="font-mono text-[12px] text-pewter w-[38px] text-right">100%</span>
            </button>
          </li>
          {data.channels.map((c) => (
            <ChannelRow key={c.source} c={c} total={data.total} now={now} active={source === c.source} onPick={(s) => onPick(source === s ? null : s)} failed={failedScans.includes(c)} />
          ))}
        </ul>
      </div>
      {data.coverage.length > 0 && <p className="mt-auto text-[12.5px] text-pewter leading-snug">{data.coverage.join(". ")}.</p>}
    </Region>
  );
}

// ────────── Index health ──────────

/** The sync history as bars, oldest on the left: height is how long the run took, colour how it ended, its day under it. */
export function RunBars({ runs }: { runs: Run[] }) {
  const shown = [...runs].reverse();
  const max = Math.max(1, ...shown.map((r) => r.minutes ?? 0));
  const counts = { ok: 0, neutral: 0, warn: 0, err: 0 };
  for (const r of shown) counts[toneOf(r.status)]++;
  return (
    <div className="flex flex-col gap-1.5 min-w-0" data-run-bars={shown.length}>
      <div className="flex items-end gap-1.5 h-[64px]">
        {shown.map((r) => {
          const color = TONE_COLOR[toneOf(r.status)];
          const h = r.minutes ? Math.max(8, (r.minutes / max) * 64) : 8;
          return (
            <span key={r.id} data-run-bar={r.status} title={r.word + ", " + statusWord(r.status) + (r.minutes ? ", " + r.minutes + " min" : "")}
              className="flex-1 rounded-t-[3px] min-w-[8px]" style={{ height: h + "px", background: "linear-gradient(180deg, " + color + ", " + tint(color, 45) + ")" }}>
              <span className="sr-only">{r.word} {statusWord(r.status)}</span>
            </span>
          );
        })}
      </div>
      <div className="flex gap-1.5" aria-hidden>
        {shown.map((r) => <span key={r.id} className="flex-1 text-center font-mono text-[12px] text-pewter min-w-[8px]">{r.startedAt ? r.startedAt.slice(8, 10) : "–"}</span>)}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12.5px] text-ash">
        <span>Last {plural(shown.length, "sync")} · bar height is how long each took</span>
        {(["ok", "warn", "err", "neutral"] as const).filter((t) => counts[t]).map((t) => (
          <span key={t} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden className="w-[8px] h-[8px] rounded-[2px]" style={{ background: TONE_COLOR[t] }} />
            {counts[t]} {t === "ok" ? "complete" : t === "warn" ? "partial" : t === "err" ? "failed" : "running"}
          </span>
        ))}
      </div>
    </div>
  );
}

function RunRow({ r, now }: { r: Run; now: number }) {
  const color = TONE_COLOR[toneOf(r.status)];
  return (
    <li data-run={r.status} className="flex flex-col gap-0.5 py-1.5 border-b border-[color:var(--line-1)] min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
        <span className="text-[14px] font-semibold text-ash">{r.word}</span>
        <span className="ml-auto flex items-center gap-2.5 whitespace-nowrap">
          <Capsule color={color} dot>{statusWord(r.status)}</Capsule>
          {r.minutes !== null && <span className="font-mono text-[12px] text-pewter">{r.minutes} min</span>}
          <span className="font-mono text-[12px] text-pewter w-[64px] text-right" title={stamp(r.startedAt)}>{age(r.startedAt, now)}</span>
        </span>
      </div>
      {r.notes.length > 0 && <span className="text-[12.5px] leading-snug" style={{ color }}>{r.notes.join("; ")}.</span>}
    </li>
  );
}

export function IndexHealth({ data, now }: { data: CorpusData; now: number }) {
  const [open, setOpen] = useState(false);
  const label = projectedLabel(data.projected, data.projectionTotal);
  const other = data.projection.filter((p) => p.status !== "complete");
  const runs = open ? data.runs : data.runs.slice(0, RUN_PREVIEW);
  const lastRun = data.runs[0];
  return (
    <Region name="health" accent={ACCENT.health} icon={Activity} title="Index health"
      meta={data.projectionTotal ? num(data.projectionTotal) + " entries" : undefined}>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 min-w-0">
        <Ring part={data.projected} whole={data.projectionTotal} color={ACCENT.health} size={112} display={label} unit={label === "–" ? undefined : "%"}
          label={num(data.projected) + " of " + num(data.projectionTotal) + " embedded and verified"} />
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          <div className="text-[12.5px] font-semibold text-ash">Embedded and verified</div>
          <div className="font-mono tabular-nums text-halo text-[20px] leading-tight">{num(data.projected)} <span className="text-pewter text-[13px]">of {num(data.projectionTotal)}</span></div>
          <div className="flex flex-wrap gap-1.5 mt-1">
            {other.map((p) => <Capsule key={p.status} color={TONE_COLOR[toneOf(p.status)]} dot>{statusWord(p.status)} {num(p.count)}</Capsule>)}
            {!other.length && data.projectionTotal > 0 && <Capsule color="var(--ok)" dot>nothing outstanding</Capsule>}
          </div>
        </div>
      </div>
      {data.projectionTotal > 0 && (
        <div className="flex rounded-full overflow-hidden gap-px w-full h-[8px]" style={{ background: "var(--lead)" }} role="img" data-projection-bar
          aria-label={data.projection.map((p) => statusWord(p.status) + " " + num(p.count)).join(", ")}>
          {data.projection.map((p) => (
            <span key={p.status} style={{ width: "max(3px, " + (p.count / data.projectionTotal) * 100 + "%)", background: p.status === "complete" ? ACCENT.health : TONE_COLOR[toneOf(p.status)] }} />
          ))}
        </div>
      )}
      <div className="flex flex-col gap-2 pt-1">
        <span className="flex items-center gap-2 text-[12.5px] font-semibold text-pewter"><History className="w-3.5 h-3.5" strokeWidth={1.8} aria-hidden />Recent syncs</span>
        {data.runs.length ? <RunBars runs={data.runs} /> : <p className="text-[14px] text-ash">No syncs have run yet.</p>}
      </div>
      {data.runs.length > 0 && (
        <ul className="flex flex-col min-w-0" aria-label="Recent syncs">
          {runs.map((r) => <RunRow key={r.id} r={r} now={now} />)}
        </ul>
      )}
      {data.runs.length > RUN_PREVIEW && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="self-start text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">
          {open ? "Show the latest " + RUN_PREVIEW : "Show all " + data.runs.length + " syncs"}
        </button>
      )}
      <div className="mt-auto flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12px] text-pewter">
        <span className="whitespace-nowrap">Read {age(data.fetchedAt, now)}</span>
        {lastRun && <span className="whitespace-nowrap">last run {stamp(lastRun.startedAt)}</span>}
        {data.host && <span className="break-all">from {data.host}</span>}
      </div>
    </Region>
  );
}

// ────────── Search ──────────

/** Where the hits sit on the record's years: one dot per year that has any, sized by how many. */
function HitYears({ years, from, to }: { years: Array<{ year: number; n: number }>; from: number; to: number }) {
  if (!years.length) return null;
  const max = Math.max(...years.map((y) => y.n));
  const span = Math.max(1, to + 1 - from);
  return (
    <div className="flex flex-col gap-1 min-w-0" data-hit-years>
      <div className="relative h-[18px] mx-[9px]" role="img" aria-label={"Matches by year: " + years.map((y) => y.year + " " + y.n).join(", ")}>
        <span aria-hidden className="absolute left-0 right-0 top-[8px] h-[2px] rounded-full" style={{ background: "var(--lead)" }} />
        {years.map((y) => {
          const s = 6 + (y.n / max) * 10;
          return <span key={y.year} aria-hidden className="absolute rounded-full" style={{ left: ((y.year + 0.5 - from) / span) * 100 + "%", top: 9 - s / 2, width: s, height: s, marginLeft: -s / 2, background: ACCENT.search, boxShadow: "0 0 0 2px var(--midnight)" }} />;
        })}
      </div>
      <div className="flex justify-between font-mono text-[12px] text-pewter" aria-hidden><span>{from}</span><span>{to}</span></div>
    </div>
  );
}

export interface SearchControls {
  query: string; setQuery: (q: string) => void; onSubmit: () => void; searching: boolean; asked: string | null;
}

export function SearchPanel({ data, now, source, onPick, result, controls, sample }: {
  data: CorpusData; now: number; source: string | null; onPick: (s: string | null) => void; result: SearchView | null; controls: SearchControls;
  /** Set when the record is the shipped sample: there is nothing real to search, so the search waits under the mark. */
  sample?: SampleTag | null;
}) {
  const order = data.channels.map((c) => c.source);
  const span = yearSpan(data.channels, now);
  const scope = source ? data.channels.find((c) => c.source === source) : null;
  const sum = result ? hitSummary(result.hits, order) : null;
  const submit = (e: FormEvent) => { e.preventDefault(); controls.onSubmit(); };
  return (
    <Region name="search" accent={ACCENT.search} icon={Search} title="Search everything published"
      meta={scope ? scope.short + " only" : "all " + data.channels.length + " channels"}>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Search in">
        <FilterChip label="All" n={data.total} color="var(--halo)" active={source === null} onClick={() => onPick(null)} />
        {data.channels.map((c) => <FilterChip key={c.source} label={c.short} n={c.documents} color={c.accent} active={source === c.source} onClick={() => onPick(source === c.source ? null : c.source)} />)}
      </div>
      <form onSubmit={submit} className="flex flex-wrap sm:flex-nowrap gap-3 items-end">
        <input value={controls.query} onChange={(e) => controls.setQuery(e.target.value)} placeholder="What have I said about…" maxLength={500} aria-label="Search the corpus"
          className="flex-1 min-w-0 w-full bg-transparent border-0 border-b border-line-2 px-0.5 py-2 text-[16px] font-medium text-halo placeholder:text-pewter focus:outline-none focus:border-[color:var(--halo)] transition-colors" />
        <Button type="submit" disabled={!!sample || controls.searching || !controls.query.trim()}>{controls.searching ? "Searching…" : "Search"}</Button>
      </form>

      {sample && (
        <div data-sample-search className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-[13.5px] text-ash leading-snug">This record is a sample, so there is nothing real to search yet. Once your published work is connected, the search finds by words and by meaning across all of it.</p>
          <SampleMark sample={sample} />
        </div>
      )}

      {!result && !sample && (
        <p className="text-[13.5px] text-ash leading-snug">
          Finds by words and by meaning across {scope ? num(scope.documents) + " " + scope.long.toLowerCase() : "all " + num(data.total) + " pieces"}, newest and oldest alike.
        </p>
      )}

      {result?.error && (
        <FeedContext.Provider value={{ onRetry: controls.onSubmit, retrying: controls.searching }}>
          <FeedFailed feed="This search" still="The record above still shows; try again or use other words." detail={plainError(result.error) || undefined} />
        </FeedContext.Provider>
      )}

      {result && !result.error && result.hits.length === 0 && (
        <div data-no-matches className="flex flex-col gap-1 rounded-md px-3 py-2.5" style={{ background: tint(ACCENT.search, 7), boxShadow: "inset 3px 0 0 " + ACCENT.search }}>
          <span className="text-[14px] font-semibold text-bone">No matches{controls.asked ? " for “" + controls.asked + "”" : ""}</span>
          <span className="text-[13px] text-ash leading-snug">A failed or partial retrieval is never evidence of absence; try other words.</span>
        </div>
      )}

      {result && sum && result.hits.length > 0 && (
        <div className="flex flex-col gap-3 min-w-0">
          <div className="grid gap-x-8 gap-y-3 grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end rounded-md px-3 py-2.5" style={{ background: tint(ACCENT.search, 6) }} data-hit-summary>
            <div className="flex flex-col gap-1.5 min-w-0">
              <span className="text-[14px] font-semibold text-bone">{plural(result.hits.length, "match", "matches")}{controls.asked ? " for “" + controls.asked + "”" : ""}</span>
              <div className="flex rounded-full overflow-hidden gap-px h-[8px]" style={{ background: "var(--lead)" }} aria-hidden>
                {sum.bySource.map((s) => <span key={s.source} style={{ width: (s.n / result.hits.length) * 100 + "%", background: channelMeta(s.source).accent }} />)}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12.5px] text-ash">
                {sum.bySource.map((s) => (
                  <span key={s.source} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <span aria-hidden className="w-[8px] h-[8px] rounded-[2px]" style={{ background: channelMeta(s.source).accent }} />
                    {s.source === "unknown" ? "No channel" : channelMeta(s.source).short} <span className="font-mono text-pewter">{s.n}</span>
                  </span>
                ))}
              </div>
            </div>
            <HitYears years={sum.years} from={span.from} to={span.to} />
          </div>
          {result.partial && (
            <p className="text-[13px] font-semibold text-warn leading-snug">Partial retrieval{result.partialWhy ? " (" + result.partialWhy + ")" : ""}; more may exist.</p>
          )}
          <ul className="flex flex-col gap-2 min-w-0">
            {result.hits.map((h, i) => <HitRow key={h.url + "-" + i} h={h} />)}
          </ul>
        </div>
      )}
    </Region>
  );
}

function FilterChip({ label, n, color, active, onClick }: { label: string; n: number; color: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 min-h-[30px] text-[12.5px] font-semibold whitespace-nowrap cursor-pointer transition-colors"
      style={{ color: active ? color : "var(--ash)", background: active ? tint(color, 16) : "transparent", boxShadow: "inset 0 0 0 1px " + (active ? tint(color, 50) : "var(--line-2)") }}>
      <span aria-hidden className="w-[7px] h-[7px] rounded-full" style={{ background: color }} />
      {label}
      <span className="font-mono font-normal text-pewter">{num(n)}</span>
    </button>
  );
}

function HitRow({ h }: { h: { title: string; url: string; date: string | null; source: string | null; excerpt: string; attribution: string } }) {
  const m = h.source ? channelMeta(h.source) : null;
  const accent = m?.accent ?? "var(--ash)";
  const Icon = h.source ? iconOf(h.source) : Radio;
  return (
    <li data-hit className="rounded-md px-3 py-2.5 flex flex-col gap-1.5 min-w-0" style={{ background: tint(accent, 6), boxShadow: "inset 3px 0 0 " + accent }}>
      <a href={h.url} target="_blank" rel="noreferrer" className="text-[15.5px] font-bold leading-snug text-halo hover:underline break-words min-w-0">
        {h.title}<ExternalLink className="inline-block w-3.5 h-3.5 ml-1.5 -mt-0.5 text-pewter" aria-hidden />
      </a>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        {m && <span className="inline-flex items-center gap-1 text-[12.5px] font-semibold" style={{ color: accent }}><Icon className="w-3.5 h-3.5" strokeWidth={1.8} aria-hidden />{m.short}</span>}
        <span className="font-mono text-[12px] text-pewter tabular-nums whitespace-nowrap">{h.date ? h.date.slice(0, 10) : "undated"}</span>
        {h.attribution !== "principal" && <Capsule color="var(--warn)">attribution {h.attribution}</Capsule>}
      </div>
      {h.excerpt && <p className="text-[14px] font-medium text-bone leading-snug break-words max-w-4xl">{h.excerpt}</p>}
    </li>
  );
}

// ────────── Themes ──────────

/** Each theme's own colour, cycling the series that read as data (the text tone and the alarm red are left out). */
const THEME_SERIES = [SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7], SERIES[0]];
/** How many theme tiles a phone shows before its expander; from xl up every tile shows. */
export const THEME_PREVIEW = 6;

/** Documents per year as small bars across the record's whole span, so every theme reads on the same years. */
function YearSpark({ years, from, to, color, label }: { years: Array<{ year: number; n: number }>; from: number; to: number; color: string; label: string }) {
  const max = Math.max(1, ...years.map((y) => y.n));
  const by = new Map(years.map((y) => [y.year, y.n]));
  const span = Array.from({ length: to + 1 - from }, (_, i) => from + i);
  return (
    <div className="flex items-end gap-[2px] h-[30px] min-w-0" role="img" aria-label={label} data-year-spark>
      {span.map((y) => {
        const n = by.get(y) ?? 0;
        return <span key={y} className="flex-1 rounded-t-[2px] min-w-[2px]" style={{ height: n ? Math.max(3, (n / max) * 30) + "px" : "2px", background: n ? color : "var(--lead)" }} />;
      })}
    </div>
  );
}

function ThemeTile({ t, i, max, total, from, to, now, hiddenOnPhone }: { t: Theme; i: number; max: number; total: number; from: number; to: number; now: number; hiddenOnPhone: boolean }) {
  const color = t.error ? "var(--pewter)" : THEME_SERIES[i % THEME_SERIES.length]!;
  const peak = t.years.reduce((b, y) => (y.n > b.n ? y : b), { year: 0, n: 0 });
  return (
    <li data-theme={t.term} className={(hiddenOnPhone ? "hidden xl:flex" : "flex") + " flex-col gap-1.5 rounded-md px-3 py-2.5 min-w-0"}
      style={{ background: tint(color, 7), boxShadow: "inset 3px 0 0 " + color }}>
      <div className="flex items-baseline gap-x-2 min-w-0">
        <span className="text-[14.5px] font-bold text-bone min-w-0 break-words">{t.label}</span>
        {!t.error && (
          <span className="ml-auto flex items-baseline gap-2 whitespace-nowrap">
            <span className="font-mono text-[14px] text-halo tabular-nums">{num(t.documents)}</span>
            <span className="font-mono text-[12px] text-pewter">{sharePct(t.documents, total)}</span>
          </span>
        )}
      </div>
      {t.error ? (
        <p className="text-[13px] text-warn leading-snug">Not counted this time; the corpus service did not answer for this word. It is asked again within ten minutes.</p>
      ) : (
        <>
          <span className="block h-[5px] rounded-full overflow-hidden" style={{ background: tint(color, 12) }} aria-hidden>
            <span className="block h-full rounded-full" style={{ width: "max(4px, " + (t.documents / Math.max(1, max)) * 100 + "%)", background: color }} />
          </span>
          <span className="text-[12.5px] text-ash leading-snug">documents that mention “{t.term}”{t.partial ? " (partial count)" : ""}</span>
          <YearSpark years={t.years} from={from} to={to} color={color}
            label={"Documents that mention " + t.term + " by year: " + t.years.map((y) => y.year + " " + y.n).join(", ")} />
          <span className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[12.5px] text-ash leading-snug">
            <span className="whitespace-nowrap">since {t.first ? t.first.slice(0, 4) : "an unknown year"}</span>
            <span className="whitespace-nowrap">latest {agoWords(daysSince(t.latest, now))}</span>
            <span className="whitespace-nowrap font-semibold" style={{ color }}>{num(t.lastYear)} in the last 12 months</span>
            {peak.n > 0 && <span className="whitespace-nowrap text-pewter">most in {peak.year}</span>}
          </span>
        </>
      )}
    </li>
  );
}

export function Themes({ view, data, now, retry, sample }: {
  view: ThemesView | null; data: CorpusData; now: number; retry?: { onRetry: () => void; retrying: boolean; checkedAt: string | null };
  /** Set when the counts are the shipped sample's: they draw under its mark. */
  sample?: SampleTag | null;
}) {
  const [open, setOpen] = useState(false);
  const span = yearSpan(data.channels, now);
  const ok = view?.kind === "ok" ? view : null;
  const counted = ok ? ok.themes.filter((t) => !t.error) : [];
  const max = Math.max(1, ...counted.map((t) => t.documents));
  const undated = counted.reduce((n, t) => n + t.undated, 0);
  return (
    <Region name="themes" accent={ACCENT.themes} icon={Tags} title="Themes"
      meta={ok ? plural(counted.length, "word") + " · across all " + num(data.total) : undefined}>
      <p className="text-[14px] leading-snug text-ash">
        How many documents in the whole record mention each word, and in which years. These count mentions, not tagged topics: a document
        counts under every word it contains, and a word also counts inside longer ones, so “design” includes every “redesign”.
      </p>
      {sample && ok && <SampleMark sample={sample} />}
      {!view && <p className="text-[14px] text-ash">Counting each theme across the whole record…</p>}
      {view?.kind === "unconfigured" && <p className="text-[14px] text-ash">Theme counts come from the same corpus service, which this install does not have.</p>}
      {view?.kind === "unset" && <p className="text-[14px] text-ash">No theme words are listed yet. List the words you want counted in the Corpus settings, and each one is counted across the whole record.</p>}
      {view?.kind === "failed" && (
        <FeedContext.Provider value={retry ?? {}}>
          <FeedFailed feed="The theme counts" still="Everything else on this page still shows; only this band waits for the counts." detail={plainError(view.detail) || undefined} />
        </FeedContext.Provider>
      )}
      {ok && (
        <>
          <ul className="grid gap-3 grid-cols-1 md:grid-cols-2 xl:grid-cols-3 min-w-0">
            {ok.themes.map((t, i) => (
              <ThemeTile key={t.term} t={t} i={i} max={max} total={data.total} from={span.from} to={span.to} now={now} hiddenOnPhone={!open && i >= THEME_PREVIEW} />
            ))}
          </ul>
          {ok.themes.length > THEME_PREVIEW && (
            <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
              className="xl:hidden self-start text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">
              {open ? "Show the first " + THEME_PREVIEW : "Show all " + ok.themes.length + " themes"}
            </button>
          )}
          <div className="mt-auto flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12px] text-pewter">
            <span className="whitespace-nowrap">bars run {span.from} to {span.to}</span>
            {undated > 0 && <span>{num(undated)} undated mentions count in the totals but not on the bars</span>}
            <span className="whitespace-nowrap">counted {age(ok.fetchedAt, now)} · refreshed every 6 hours</span>
          </div>
        </>
      )}
    </Region>
  );
}

// ────────── How each source is kept ──────────

function SourceCard({ c, now, tweetsWithMetrics, metricsAt }: { c: Channel; now: number; tweetsWithMetrics: number | null; metricsAt: string | null }) {
  const Icon = iconOf(c.source);
  const scan = c.scan;
  const tone = scan ? toneOf(scan.status) : null;
  const color = tone ? TONE_COLOR[tone] : "var(--pewter)";
  return (
    <li data-source={c.source} className="rounded-md px-3 py-2.5 flex flex-col gap-1.5 min-w-0" style={{ background: tint(c.accent, 7), boxShadow: "inset 3px 0 0 " + c.accent }}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <Icon className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: c.accent }} aria-hidden />
        <span className="text-[14.5px] font-bold text-bone">{c.long}</span>
        <span className="ml-auto">{scan ? <Capsule color={color} dot>{statusWord(scan.status)}</Capsule> : <Capsule color="var(--pewter)">never scanned</Capsule>}</span>
      </div>
      <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-[12.5px] text-ash">
        <span className="whitespace-nowrap text-halo">{num(c.documents)} pieces</span>
        {scan && <span className="whitespace-nowrap" title={stamp(scan.updatedAt)}>synced {age(scan.updatedAt, now)}</span>}
        {c.source === "tweet" && tweetsWithMetrics !== null && <span className="whitespace-nowrap">{num(tweetsWithMetrics)} with engagement{metricsAt ? " · read " + age(metricsAt, now) : ""}</span>}
      </div>
      {scan?.error ? (
        <p className="text-[13px] font-semibold text-flare leading-snug">{plainError(scan.error) || "The last scan failed."}</p>
      ) : scan && scan.scope.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-[12.5px] text-ash leading-snug">
          {scan.scope.map((s, i) => (
            <li key={i} className="flex gap-1.5 min-w-0"><span aria-hidden className="mt-[7px] w-[4px] h-[4px] rounded-full shrink-0" style={{ background: tint(c.accent, 70) }} /><span className="flex-1 min-w-0 break-words">{s}</span></li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function HowSourcesAreKept({ data, now }: { data: CorpusData; now: number }) {
  const complete = data.channels.filter((c) => c.scan?.status === "complete").length;
  const { failedScans } = alarms(data);
  const newest = data.channels.map((c) => c.scan?.updatedAt ?? "").filter(Boolean).sort().at(-1) ?? null;
  return (
    <Region name="sources" accent={ACCENT.sources} icon={Database} title="How each source is kept"
      meta={complete + " of " + data.channels.length + " synced complete"}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex gap-1" role="img" aria-label={complete + " of " + data.channels.length + " sources scanned complete" + (failedScans.length ? ", " + failedScans.length + " failed" : "")}>
          {data.channels.map((c) => <span key={c.source} className="w-[18px] h-[8px] rounded-[2px]" style={{ background: c.scan ? TONE_COLOR[toneOf(c.scan.status)] : "var(--lead)" }} />)}
        </div>
        <span className="text-[13.5px] text-ash">
          {complete} of {data.channels.length} sources scanned complete{failedScans.length ? <span className="text-flare font-semibold">, {failedScans.length} failed</span> : null}
          {newest ? " · newest sync " + age(newest, now) : ""}
        </span>
      </div>
      <ul className="grid gap-3 grid-cols-1 md:grid-cols-2 xl:grid-cols-4 min-w-0">
        {data.channels.map((c) => <SourceCard key={c.source} c={c} now={now} tweetsWithMetrics={data.tweetsWithMetrics} metricsAt={data.metricsAt} />)}
      </ul>
    </Region>
  );
}

/** A section's card while the corpus is read, or when it cannot be: the plain line in the section's own colours. */
export function CorpusShell({ children }: { children: ReactNode }) {
  return <Region name="body" accent={ACCENT.body} icon={Library} title="Everything published">{children}</Region>;
}
