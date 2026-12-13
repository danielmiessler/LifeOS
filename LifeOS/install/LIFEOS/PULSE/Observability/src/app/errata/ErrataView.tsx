"use client";

// Pulse ISA F64: where every complaint stands. The drawing of /errata, kept apart from the page so a test renders it from
// a fixture. The data is Review's (modules/review.ts → /api/review/complaints, built by REVIEW/Journey.ts); this file only
// draws it and sends the principal's Fixed or Not fixed.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { MessageSquareWarning, Flame, Layers, ListChecks, Check, X, MessageCircle, Compass, CalendarRange } from "lucide-react";
import { useAsk } from "@/components/Ask";
import SampleMark from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { StartSession, useStarts, type LiveLaunch } from "@/components/StartSession";
import { Region, Capsule, QuietState, GOOD, WARN, BAD, QUIET, tint, fmt } from "@/app/atlas/atlasMarks";
import { columnHeight } from "@/app/review/ReviewViews";
import { plainError } from "@/app/today/sections";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime, fmtDayKeyParts } from "@/lib/time";
// The shapes /api/review/complaints answers with. They follow LIFEOS/REVIEW/Journey.ts (Stage, ComplaintRow, AngerDay,
// Journey) and modules/review.ts (ComplaintsPayload), written out here because importing either, even for types only,
// pulls the server's whole import graph into the dashboard build's type check. tests/errata-page.test.tsx assigns a
// Journey.ts value to these types, so a change there that these miss fails the test file's type check.
export type Stage = "new" | "answered" | "queued" | "working" | "applied" | "fixed" | "not-fixed" | "unanswered" | "closed";

export interface ComplaintRow {
  id: string;
  ts: string;
  kind: string;
  channel: string;
  frustration: number | null;
  /** The principal's own words, clipped by the server. */
  text: string;
  stage: Stage;
  commit: string | null;
  upgrade_id: string | null;
  upgrade_status: string | null;
  issue: string | null;
  verdict: "fixed" | "not-fixed" | null;
}

export interface AngerDay { day: string; complaints: number; angry: number; score: number }

export interface ComplaintsPayload {
  as_of: string;
  window_days: number;
  /** The window's first and last instants (Review ISA ISC-815). */
  since?: string;
  until?: string;
  total: number;
  totals: Record<Stage, number>;
  answered_rate: number | null;
  fixed_rate: number | null;
  anger: AngerDay[];
  rows: ComplaintRow[];
  /** The stages in reading order, each with the words it is shown under (Journey.ts STAGES and STAGE_LABEL). */
  stages: Array<{ stage: Stage; label: string }>;
  /** Set when the server's read failed; the rest is then an empty Journey. */
  error?: string;
}

/** The story of the window's primary problems (Review ISA ISC-816, LIFEOS/REVIEW/ComplaintStory.ts). */
export interface StoryProblem { title: string; detail: string; ids: string[] }
export interface Story { spec: string; key: string; at: string; rows: number; included?: number; summary: string; problems: StoryProblem[] }
export type StoryRead =
  | { state: "ready"; story: Story; stale: boolean }
  | { state: "building"; story?: Story }
  | { state: "failed"; error: string; story?: Story }
  | { state: "empty" };

/** The route /errata reads and the one its Fixed and Not fixed post to. */
export const COMPLAINTS_PATH = "/api/review/complaints";
export const STORY_PATH = "/api/review/complaints/story";

// ── the date range (Pulse ISA ISC-1315) ──────────────────────────────────────

/** The window the page shows: days back from now, or two calendar days, both whole. */
export type Range = { kind: "days"; days: number } | { kind: "dates"; from: string; to: string };
export const DEFAULT_DAYS = 30;
export const DEFAULT_RANGE: Range = { kind: "days", days: DEFAULT_DAYS };
export const PRESETS = [7, 30, 90] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s: string | null): s is string => !!s && DAY_RE.test(s) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;

/** A local calendar day as YYYY-MM-DD. Pure given its input. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

/** The range an address asks for; anything malformed reads as the default. Pure. */
export function parseRange(search: string): Range {
  const q = new URLSearchParams(search);
  const from = q.get("from"), to = q.get("to");
  if (realDay(from) && realDay(to)) return from <= to ? { kind: "dates", from, to } : { kind: "dates", from: to, to: from };
  const days = Number(q.get("days"));
  return Number.isInteger(days) && days >= 1 && days <= 365 ? { kind: "days", days } : DEFAULT_RANGE;
}

/** The query string a range reads with, and the one the address carries; empty for the default. Pure. */
export function rangeQuery(r: Range): string {
  if (r.kind === "dates") return "?from=" + r.from + "&to=" + r.to;
  return r.days === DEFAULT_DAYS ? "" : "?days=" + r.days;
}

/** The range in words for a sentence: "in the last 30 days" or "from 5 Nov to 5 Dec". Pure. */
export function rangePhrase(r: Range): string {
  if (r.kind === "days") return `in the last ${r.days} days`;
  const d = (k: string) => fmtDayKeyParts(k, { day: "numeric", month: "short" });
  return r.from === r.to ? `on ${d(r.from)}` : `from ${d(r.from)} to ${d(r.to)}`;
}

/** The From and To a range shows in the picker: a days range is drawn as the calendar days it covers. Pure. */
export function rangeDays(r: Range, now: number): { from: string; to: string } {
  if (r.kind === "dates") return { from: r.from, to: r.to };
  return { from: localDay(now - r.days * 86_400_000), to: localDay(now) };
}

/**
 * Presets and two calendar days. A From after To swaps them, so the range is never empty. `now` is null until the page has
 * read the clock after mount: the page is prerendered at build time, so a days range draws its calendar days only then
 * (a first render that read the clock drew the build's days and failed hydration, React error #418).
 */
export function RangePicker({ range, now, onChange }: { range: Range; now: number | null; onChange: (r: Range) => void }) {
  const { from, to } = range.kind === "dates" || now !== null ? rangeDays(range, now ?? 0) : { from: "", to: "" };
  const today = now === null ? undefined : localDay(now);
  const pick = (f: string, t: string) => { if (realDay(f) && realDay(t)) onChange(f <= t ? { kind: "dates", from: f, to: t } : { kind: "dates", from: t, to: f }); };
  const chip = "inline-flex items-center min-h-[34px] px-3 rounded-md text-[13px] font-semibold cursor-pointer";
  return (
    <div data-range-picker role="group" aria-label="Date range" className="flex flex-wrap items-center gap-2 min-w-0">
      <CalendarRange size={15} className="text-pewter shrink-0" aria-hidden />
      {PRESETS.map((n) => {
        const on = range.kind === "days" && range.days === n;
        return (
          <button key={n} type="button" data-range-preset={n} aria-pressed={on} onClick={() => onChange({ kind: "days", days: n })}
            className={chip + (on ? " text-halo" : " text-ash hover:text-halo")} style={{ boxShadow: "inset 0 0 0 1px " + (on ? "var(--hand)" : "var(--line-2)") }}>
            {n} days
          </button>
        );
      })}
      <label className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ash">
        From
        <DayField edge="from" value={from} max={today} onPick={(v) => pick(v, to)} />
      </label>
      <label className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ash">
        To
        <DayField edge="to" value={to} max={today} onPick={(v) => pick(from, v)} />
      </label>
    </div>
  );
}

/**
 * One calendar day of the range, shown as words ("6 Nov 2026") so it reads the same in every locale: a browser's own date
 * field writes 06/11/2026, which is June in one country and November in the next. The native field lies transparent over
 * the words, so a tap still opens the browser's picker and the keyboard still edits it.
 */
function DayField({ edge, value, max, onPick }: { edge: "from" | "to"; value: string; max: string | undefined; onPick: (day: string) => void }) {
  return (
    <span className="relative inline-flex items-center min-h-[34px] rounded-md px-2 text-[13.5px] text-bone font-mono whitespace-nowrap focus-within:text-halo" style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
      <span aria-hidden>{value ? fmtDayKeyParts(value, { day: "numeric", month: "short", year: "numeric" }) : "…"}</span>
      <input type="date" {...{ ["data-range-" + edge]: "" }} value={value} max={max} onChange={(e) => onPick(e.target.value)}
        onClick={(e) => { try { e.currentTarget.showPicker(); } catch { /* the field still takes typed dates when the browser refuses a picker */ } }}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer [color-scheme:dark]" />
    </span>
  );
}

export const VERDICT_PATH = "/api/review/complaints/verdict";

/** Each stage's colour: settled well in the good tone, a fix that did not hold in the alarm tone, unanswered in warning. */
export const STAGE_COLOR: Record<Stage, string> = {
  new: SERIES[0], answered: SERIES[4], queued: SERIES[1], working: SERIES[3], applied: SERIES[5],
  fixed: GOOD, "not-fixed": BAD, unanswered: WARN, closed: QUIET,
};

const pct = (n: number) => Math.round(n * 100) + "%";

/** The answered and fixed shares as one plain sentence; null when the window holds no complaint. Pure. */
export function shareSentence(p: Pick<ComplaintsPayload, "total" | "window_days" | "answered_rate" | "fixed_rate">, phrase = `in the last ${p.window_days} days`, sample = false): string | null {
  if (!p.total) return null;
  // a sample's complaints are invented, never "yours"; the page's "Sample ·" already says so, so the count says it once (Pulse ISA F67)
  const many = sample ? (p.total === 1 ? "1 complaint" : `${fmt(p.total)} complaints`) : p.total === 1 ? "your 1 complaint" : `your ${fmt(p.total)} complaints`;
  const answered = p.answered_rate === null ? "none were followed by work" : `${pct(p.answered_rate)} ${p.total === 1 ? "was" : "were"} followed by work or a fix on record`;
  const fixed = p.fixed_rate === null ? "none are fixed" : `${pct(p.fixed_rate)} ${p.total === 1 ? "is" : "are"} fixed`;
  return `Of ${many} ${phrase}, ${answered} and ${fixed}.`;
}

/** How many complaints the list shows before Show more. */
export const PAGE_ROWS = 30;

/** Rows newest first, at one stage or all of them. Pure. */
export function rowsAt(rows: readonly ComplaintRow[], stage: Stage | "all"): ComplaintRow[] {
  return rows.filter((r) => stage === "all" || r.stage === stage).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/**
 * The payload after the principal's verdict on one row: the row moves to fixed or not fixed with that verdict, and the
 * stage totals move with it. Unchanged when no row has that id. The shares are left for the next read to recompute. Pure.
 */
export function applyVerdict(p: ComplaintsPayload, id: string, fixed: boolean): ComplaintsPayload {
  const row = p.rows.find((r) => r.id === id);
  if (!row) return p;
  const stage: Stage = fixed ? "fixed" : "not-fixed";
  const totals = { ...p.totals };
  if (row.stage !== stage) {
    totals[row.stage] = Math.max(0, (totals[row.stage] ?? 0) - 1);
    totals[stage] = (totals[stage] ?? 0) + 1;
  }
  return { ...p, totals, rows: p.rows.map((r) => (r.id === id ? { ...r, stage, verdict: fixed ? "fixed" : "not-fixed" } : r)) };
}

export type Send = (path: string, body: { id: string; fixed: boolean }) => Promise<unknown>;

/** The principal's Fixed or Not fixed on one row, sent to Review, which records it through setVerdict. */
export async function sendVerdict(row: Pick<ComplaintRow, "id">, fixed: boolean, send: Send): Promise<void> {
  await send(VERDICT_PATH, { id: row.id, fixed });
}

/** How long ago, in words: "just now", "12 min ago", "5 h ago", "3 days ago". Pure. */
export function ageText(ts: string, now: number): string {
  const mins = Math.floor((now - Date.parse(ts)) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** A row's kind in plain words: "feature-request" reads "Requested change". Pure. */
export function kindWord(kind: string): string {
  if (kind === "feature-request") return "Requested change";
  const w = kind.replace(/[-_]+/g, " ").trim();
  return w ? w.charAt(0).toUpperCase() + w.slice(1) : "Complaint";
}

/** The anger series as small columns by day: each as tall as that day's summed frustration, alarm-toned on a day with an angry
 *  complaint. `calm`: a sample's series (Pulse ISA F67) draws in one series tone and names its busiest day, never anger. */
export function AngerBars({ anger, height = 72, calm = false }: { anger: readonly AngerDay[]; height?: number; calm?: boolean }) {
  if (!anger.length) return <p className="text-[13.5px] text-ash">No complaints on any day in this window.</p>;
  const max = Math.max(1, ...anger.map((d) => d.score));
  const worst = [...anger].sort((a, b) => b.score - a.score || b.day.localeCompare(a.day))[0]!;
  const label = (d: AngerDay) => fmtDayKeyParts(d.day, { day: "numeric", month: "short" });
  const said = (d: AngerDay) => `${label(d)}: ${d.complaints} complaint${d.complaints === 1 ? "" : "s"}, ${d.angry} angry, frustration ${d.score}`;
  return (
    <div data-anger className="flex flex-col gap-1.5 min-w-0">
      <div role="img" aria-label={"Frustration by day. " + anger.map(said).join("; ")}
        className="flex items-end gap-[2px] min-w-0 border-b border-line-2" style={{ height }}>
        {anger.map((d) => {
          const c = d.angry > 0 && !calm ? BAD : SERIES[0];
          return (
            <span key={d.day} data-day={d.day} title={said(d)} className="flex-1 min-w-0 rounded-t-[3px]"
              style={{ height: columnHeight(d.score, max, height), background: "linear-gradient(180deg, " + c + ", " + tint(c, 45) + ")" }} />
          );
        })}
      </div>
      <div className="flex justify-between gap-2 font-mono text-[12px] text-pewter">
        <span>{label(anger[0]!)}</span>
        {anger.length > 1 && <span>{label(anger[anger.length - 1]!)}</span>}
      </div>
      <p className="text-[13px] text-ash">
        {calm
          ? <>The busiest day was {label(worst)}: {worst.complaints} complaint{worst.complaints === 1 ? "" : "s"}.</>
          : <>The worst day was {label(worst)}: {worst.complaints} complaint{worst.complaints === 1 ? "" : "s"}, {worst.angry} of them angry.</>}
      </p>
    </div>
  );
}

/** The stage totals as one row of counts in reading order; each one filters the list below, and All shows every row. */
export function StageTotals({ data, active, onPick, sampled = false }: { data: ComplaintsPayload; active: Stage | "all"; onPick: (s: Stage | "all") => void;
  /** A sample (Pulse ISA F67) leaves out the stages it holds none of, so a first look shows no row of faint zeros. */
  sampled?: boolean }) {
  const cell = "flex flex-col items-start gap-0.5 min-w-[84px] rounded-md px-2.5 py-1.5 text-left cursor-pointer";
  return (
    <div data-stage-totals role="group" aria-label="Show complaints at one stage" className="flex flex-wrap gap-2 min-w-0">
      <button type="button" data-stage-filter="all" aria-pressed={active === "all"} onClick={() => onPick("all")} className={cell}
        style={{ boxShadow: "inset 0 0 0 1px " + (active === "all" ? "var(--hand)" : "var(--line-2)") }}>
        <span className="font-mono text-[18px] leading-none text-halo tabular-nums">{fmt(data.total)}</span>
        <span className="text-[12px] font-semibold text-ash">All</span>
      </button>
      {data.stages.filter(({ stage }) => !sampled || (data.totals[stage] ?? 0) > 0).map(({ stage, label }) => {
        const n = data.totals[stage] ?? 0;
        const c = sampled ? SAMPLE_STAGE_COLOR[stage] : STAGE_COLOR[stage];
        return (
          <button key={stage} type="button" data-stage-filter={stage} aria-pressed={active === stage} onClick={() => onPick(stage)} className={cell}
            style={{ background: n ? tint(c, 10) : undefined, boxShadow: "inset 0 0 0 1px " + (active === stage ? "var(--hand)" : n ? tint(c, 35) : "var(--line-1)") }}>
            <span className="font-mono text-[18px] leading-none tabular-nums" style={{ color: n ? c : "var(--pewter)" }}>{fmt(n)}</span>
            <span className="text-[12px] font-semibold text-ash whitespace-nowrap">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * What a sample row's stage says in words where the reader's own row would name its record (Pulse ISA F67): a sample has
 * no record id or commit to show, so it reads as plain progress instead of a machine token or "Nothing answers it yet".
 */
const SAMPLE_ANSWER: Record<Stage, string> = {
  new: "Read at the next daily review",
  answered: "Followed up in the same session",
  queued: "A fix is proposed and waiting for review",
  working: "A fix is being built",
  applied: "A fix is in place and being watched",
  fixed: "Fixed, and it held",
  "not-fixed": "The fix did not hold",
  unanswered: "Waiting for a reply",
  closed: "Closed: no change was needed",
};

/** A sample's stage colours: the same readable series tones, with the closed stage legible rather than faint. */
const SAMPLE_STAGE_COLOR: Record<Stage, string> = { ...STAGE_COLOR, closed: "var(--ash)" };

/** What a row answers to: the fix record it points to, else the commit its session made after it. */
function RowLink({ row, sampled = false }: { row: ComplaintRow; sampled?: boolean }) {
  if (sampled) return <span className="text-[13px] font-semibold text-bone">{SAMPLE_ANSWER[row.stage]}</span>;
  if (row.upgrade_id) {
    return (
      <Link href="/review" className="inline-flex items-baseline gap-1.5 text-[13px] font-semibold text-bone hover:text-halo min-w-0">
        Its fix record{row.upgrade_status ? ", " + row.upgrade_status.replace(/[-_]+/g, " ") : ""}
        <span className="font-mono text-[11.5px] font-normal text-pewter truncate max-w-[14rem]">{row.issue ? "Work card " + row.issue : row.upgrade_id}</span>
      </Link>
    );
  }
  if (row.commit) {
    return (
      <span className="inline-flex items-baseline gap-1.5 text-[13px] font-semibold text-bone min-w-0">
        A change landed after it
        <span className="font-mono text-[11.5px] font-normal text-pewter">{row.commit.slice(0, 12)}</span>
      </span>
    );
  }
  return <span className="text-[13px] text-pewter">Nothing answers it yet</span>;
}

// ── the story of the range (Pulse ISA ISC-1316) ──────────────────────────────

/** The range's primary problems: a few sentences, then each problem with its count; a tap filters the list to it. */
/** `pageSampled`: the page header already carries the sample's action, so a sampled story shows the compact mark alone. */
export function StoryPanel({ read, picked, onPick, pageSampled = false }: { read: StoryRead | undefined; picked: string | null; onPick: (p: StoryProblem | null) => void; pageSampled?: boolean }) {
  const story = read && "story" in read ? read.story : undefined;
  // A story never written answers the shipped sample (Pulse ISA F67): it draws under its own mark, whatever the rest of
  // the page holds, so an invented story is never read as the reader's (ISC-1325, ISC-1326).
  const sample = sampleOf(read);
  const note = !read ? "Reading the complaints in this range…"
    : read.state === "building" ? "Writing the story of this range from your complaints. It takes about a minute, and the rest of the page is already here."
    : read.state === "failed" ? "The story could not be written just now" + (plainError(read.error) ? ": " + plainError(read.error) : ".")
    : read.state === "ready" && read.stale ? "Updating with the newest complaints."
    : null;
  if (read?.state === "empty") return null;
  return (
    <Region name="story" accent={SERIES[2]} icon={<Compass size={15} />} title="Our primary problems" meta={story ? (story.included !== undefined && story.included < story.rows ? `newest ${fmt(story.included)} of ${fmt(story.rows)} read` : fmt(story.rows) + " complaints read") : undefined}
      actions={sample ? <SampleMark sample={sample} compact={pageSampled} /> : undefined}>
      <div data-story data-sensitive className="flex flex-col gap-3 min-w-0">
        {story && <p className="text-[15px] leading-relaxed text-bone max-w-[80ch]">{story.summary}</p>}
        {story && story.problems.length > 0 && (
          <ol className="flex flex-col gap-1.5 min-w-0" aria-label="The primary problems, worst first">
            {story.problems.map((p, i) => {
              const on = picked === p.title;
              return (
                <li key={p.title} className="min-w-0">
                  <button type="button" data-problem={i} aria-pressed={on} onClick={() => onPick(on ? null : p)}
                    title={on ? "Show every complaint again" : "Show only the complaints behind this"}
                    className="w-full text-left flex items-start gap-3 rounded-md px-3 py-2 cursor-pointer min-w-0"
                    style={{ background: on ? tint(SERIES[2], 16) : undefined, boxShadow: "inset 0 0 0 1px " + (on ? "var(--hand)" : "var(--line-1)") }}>
                    <span className="font-mono text-[18px] leading-none tabular-nums pt-0.5 shrink-0" style={{ color: SERIES[2] }}>{fmt(p.ids.length)}</span>
                    <span className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-[14px] font-semibold text-halo break-words">{p.title}</span>
                      {p.detail && <span className="text-[13px] text-ash break-words">{p.detail}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
        {note && <p className={"text-[13px] " + (read?.state === "failed" ? "text-flare" : "text-pewter")}>{note}</p>}
      </div>
    </Region>
  );
}

/** Ask about one complaint, or start a Rex session that works it (Pulse ISA ISC-1317, Work ISA ISC-271). */
export function RowActions({ row, starts }: { row: ComplaintRow; starts?: LiveLaunch[] }) {
  const { openAsk, daName } = useAsk();
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-row-actions={row.id}>
      <button type="button" data-ask={"erratum:" + row.id}
        onClick={(e) => { e.stopPropagation(); openAsk({ kind: "erratum", id: row.id, label: row.text.slice(0, 120), start: { kind: "erratum", id: row.id } }); }}
        aria-label={"Ask " + daName + " about " + row.id} title={"Ask " + daName + " about this complaint"}
        className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-md text-[13px] font-semibold text-ash hover:text-halo cursor-pointer"
        style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        <MessageCircle size={13} />Ask
      </button>
      <StartSession kind="erratum" id={row.id} starts={starts} label="Work on this" />
    </span>
  );
}

export function ComplaintItem({ row, label, now, busy, error, onVerdict, starts, sampled = false }: {
  row: ComplaintRow; label: string; now: number; busy: string | null; error?: string; onVerdict: (row: ComplaintRow, fixed: boolean) => void; starts?: LiveLaunch[];
  /** A sample row (Pulse ISA F67): drawn in full, with no Ask, session or verdict, since it is no one's complaint. */
  sampled?: boolean;
}) {
  const c = sampled ? SAMPLE_STAGE_COLOR[row.stage] : STAGE_COLOR[row.stage];
  const btn = "inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-md text-[13px] font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default";
  const lit = (on: boolean, tone: string) => (on ? { background: tint(tone, 22), color: "var(--halo)", boxShadow: "inset 0 0 0 1px " + tint(tone, 55) } : { boxShadow: "inset 0 0 0 1px var(--line-2)" });
  return (
    <li data-row={row.id} data-stage={row.stage} className="flex flex-col gap-2 py-3.5 border-t border-line-1 first:border-t-0 min-w-0">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
        <Capsule color={c}>{label}</Capsule>
        <span className="text-[13px] font-semibold text-ash">{kindWord(row.kind)}</span>
        <span className="font-mono text-[12px] text-pewter" title={fmtDateTime(row.ts)}>{ageText(row.ts, now)} · {fmtDateTime(row.ts)}</span>
      </div>
      <p className="text-[14.5px] leading-snug text-bone break-words">{row.text}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
        <RowLink row={row} sampled={sampled} />
        {!sampled && <div className="flex flex-wrap items-center gap-2 ml-auto">
          <RowActions row={row} starts={starts} />
          <button type="button" data-verdict="fixed" aria-pressed={row.verdict === "fixed"} disabled={busy !== null} onClick={() => onVerdict(row, true)}
            className={btn + (row.verdict === "fixed" ? "" : " text-ash hover:text-halo")} style={lit(row.verdict === "fixed", GOOD)}>
            <Check size={13} />{busy === row.id + ":fixed" ? "Saving…" : "Fixed"}
          </button>
          <button type="button" data-verdict="not-fixed" aria-pressed={row.verdict === "not-fixed"} disabled={busy !== null} onClick={() => onVerdict(row, false)}
            className={btn + (row.verdict === "not-fixed" ? "" : " text-ash hover:text-halo")} style={lit(row.verdict === "not-fixed", BAD)}>
            <X size={13} />{busy === row.id + ":not-fixed" ? "Saving…" : "Not fixed"}
          </button>
        </div>}
      </div>
      {/* A sample row's id is no one's record, so it is not shown (Pulse ISA F67). */}
      {!sampled && <span className="font-mono text-[11.5px] text-pewter break-all">{row.id}</span>}
      {error && <p role="alert" className="text-[13px] text-flare break-words">{error}</p>}
    </li>
  );
}

/**
 * Everything under the page heading: what went wrong with the read, if anything; the empty state when no complaint is
 * recorded; otherwise the anger series, the stage totals (which filter) and the rows, newest first.
 */
export function ErrataView({ data, now, busy, rowErrors = {}, onVerdict, initialStage = "all", story, range = DEFAULT_RANGE, sampled = false, sample = null, checks }: {
  data: ComplaintsPayload; now: number; busy: string | null; rowErrors?: Record<string, string>;
  onVerdict: (row: ComplaintRow, fixed: boolean) => void; initialStage?: Stage | "all";
  /** The range's story; undefined while it is read. */
  story?: StoryRead; range?: Range;
  /** The shipped sample (Pulse ISA F67): every row drawn, none of them acted on. */
  sampled?: boolean;
  /** The sample's tag, for the compact mark in each card's header (the page header carries its one action). */
  sample?: SampleTag | null;
  /** Whether complaints became checks (Pulse ISA ISC-1483), drawn under where they stand. */
  checks?: ReactNode;
}) {
  const mark = sample ? <SampleMark sample={sample} compact /> : undefined;
  const [stage, setStageRaw] = useState<Stage | "all">(initialStage);
  // A tapped problem narrows the list to the complaints behind it.
  const [focus, setFocusRaw] = useState<StoryProblem | null>(null);
  const starts = useStarts();
  // The list opens on one screenful and grows on request, so a month of complaints never makes a page hundreds of screens long.
  const [limit, setLimit] = useState(PAGE_ROWS);
  const setStage = (s: Stage | "all") => { setStageRaw(s); setLimit(PAGE_ROWS); };
  const setFocus = (p: StoryProblem | null) => { setFocusRaw(p); setLimit(PAGE_ROWS); };
  const labels = Object.fromEntries(data.stages.map((s) => [s.stage, s.label])) as Record<Stage, string>;
  const focusIds = focus ? new Set(focus.ids) : null;
  const shown = rowsAt(data.rows, stage).filter((r) => !focusIds || focusIds.has(r.id));
  const failed = data.error ? (
    <QuietState tone="warn" icon={<MessageSquareWarning className="w-4 h-4" />} title="The complaint record could not be read just now"
      body={plainError(data.error) || "Its reason was written in system terms, so it is not shown here."} />
  ) : null;
  if (!data.total) {
    return (
      <div className="flex flex-col gap-6 min-w-0">
        {failed}
        {!data.error && (
          <QuietState icon={<MessageSquareWarning className="w-4 h-4" />} title={`No complaints are recorded ${range.kind === "days" ? `in the last ${data.window_days} days` : rangePhrase(range)}`}
            body="Each complaint, correction and change you ask for lands here, with where it stands." />
        )}
      </div>
    );
  }
  return (
    <div data-sampled={sampled ? "" : undefined} className="flex flex-col gap-6 min-w-0">
      {failed}
      <StoryPanel read={story} picked={focus?.title ?? null} onPick={setFocus} pageSampled={sampled} />
      <div className="grid gap-6 grid-cols-1 lg:grid-cols-2 min-w-0">
        <Region name="anger" accent={sampled ? SERIES[0] : BAD} icon={<Flame size={15} />} title={sampled ? "Complaints, day by day" : "How angry, day by day"} meta={data.anger.length + " days"} actions={mark}>
          <AngerBars anger={data.anger} calm={sampled} />
        </Region>
        <Region name="stages" accent={SERIES[1]} icon={<Layers size={15} />} title="Where they stand" meta={fmt(data.total) + " in all"} actions={mark}>
          <StageTotals data={data} active={stage} onPick={setStage} sampled={sampled} />
        </Region>
      </div>
      {checks}
      <Region name="rows" accent={SERIES[0]} icon={<ListChecks size={15} />} title="Every complaint, newest first"
        meta={(stage === "all" ? fmt(shown.length) : `${fmt(shown.length)} ${labels[stage]?.toLowerCase() ?? ""}`) + (focus ? " · " + focus.title : "")}
        actions={focus || mark ? (<>
          {mark}
          {focus && <button type="button" data-clear-focus onClick={() => setFocus(null)} className="text-[13px] font-semibold text-bone underline underline-offset-2 cursor-pointer">Show every complaint</button>}
        </>) : undefined}>
        {shown.length === 0 ? (
          <p className="text-[13.5px] text-ash">None at this stage.{" "}
            <button type="button" onClick={() => setStage("all")} className="font-semibold text-bone underline underline-offset-2 cursor-pointer">Show all</button>
          </p>
        ) : (
          <>
            {/* A sample's short rows run in two columns on a wide screen, so the card holds no bare strip beside them. */}
            <ul className={sampled ? "grid grid-cols-1 xl:grid-cols-2 gap-x-10 min-w-0 xl:[&>li:nth-child(2)]:border-t-0" : "flex flex-col min-w-0"}>
              {shown.slice(0, limit).map((r) => (
                <ComplaintItem key={r.id} row={r} label={labels[r.stage] ?? r.stage} now={now} busy={busy} error={rowErrors[r.id]} onVerdict={onVerdict} starts={starts.data?.launches} sampled={sampled} />
              ))}
            </ul>
            {shown.length > limit && (
              <button type="button" data-more onClick={() => setLimit(limit + PAGE_ROWS)}
                className="mt-3 self-start rounded-lg border border-white/10 px-3.5 min-h-[44px] text-[13.5px] font-semibold text-bone hover:text-halo cursor-pointer">
                Show {Math.min(PAGE_ROWS, shown.length - limit)} more of {fmt(shown.length - limit)}
              </button>
            )}
          </>
        )}
      </Region>
    </div>
  );
}
