"use client";

/**
 * The This week card (Pulse ISA F69, ISC-1357): what is left of today's calendar, tomorrow's events and the dated matter
 * steps through seven days, in one time-ordered list grouped by day. It replaces the Agenda card; the day ring and the
 * Move card hold the shape of today, this holds what the week asks of him.
 *
 * It draws from props (`agenda` and `week` from /api/today) so a test renders it from fixtures. Each row is one line,
 * each day's heading says how far off it is, and over the cap every day keeps its first row before any day keeps a second,
 * so a deadline four days out is never hidden behind tomorrow's rows. A failed calendar read and a failed Matters read
 * each say so on their own line while the other still shows.
 */
import { useState } from "react";
import { CalendarDays } from "lucide-react";
import { countWord } from "@/lib/count-words";
import { fmtDayKeyParts, zonedDayKey, zonedMidnight } from "@/lib/time";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { ACCENT, Dot, Section, SectionHead, calendarAccents } from "./marks";
import { ErrorLine, FeedFailed, type Agenda, type Unavailable, type WeekStep } from "./sections";

export const WEEK_ACCENT = ACCENT.week;
/** Rows drawn before "Show more": the card's cap on Today (ISC-1348). */
export const WEEK_MAX = 10;
const DAY_MS = 86_400_000;

export interface WeekRow {
  id: string; kind: "event" | "step"; day: string; ms: number; time: string; title: string; sub: string | null;
  href: string | null; color: string;
  /** An event of today that is already over: kept, dimmed, when the card shows the whole of today. */
  past?: boolean;
}

/** The text with its first letter in capitals: every label on Today opens on a capital. */
export const capital = (t: string): string => t.replace(/^\p{Ll}/u, (c) => c.toUpperCase());

/** The calendar day after `key`, as a day key. */
export function addDay(key: string, n = 1): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** A step's moment: its time on its day, or the start of the day when it has no time. NaN for an unreadable `when`. */
export function stepMs(when: string): number {
  const m = when.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return NaN;
  return zonedMidnight(m[1]!) + (m[2] ? (+m[2] * 60 + +m[3]!) * 60_000 : 0);
}

/**
 * The card's rows in time order: today's events not yet over (with `keepPast`, the finished ones too, marked past),
 * today's all-day items first, tomorrow's events, and the dated steps. A day's date-only steps come before its timed
 * rows. Pure.
 */
export function weekRows(agenda: Agenda | null, week: WeekStep[] | null, now: number, keepPast = false): WeekRow[] {
  const rows: WeekRow[] = [];
  const today = agenda?.date ?? zonedDayKey(now);
  const cals = calendarAccents([...(agenda?.events ?? []), ...(agenda?.tomorrow ?? [])].map((e) => e.calendar));
  const colour = (cal: string | null) => cals.get(cal ?? "Calendar") ?? WEEK_ACCENT;
  for (const a of agenda?.allDay ?? []) {
    rows.push({ id: "all-" + a.title, kind: "event", day: today, ms: zonedMidnight(today), time: "All day", title: capital(a.title), sub: a.calendar && capital(a.calendar), href: null, color: colour(a.calendar) });
  }
  const pushEvent = (e: Agenda["events"][number], past = false) => {
    const ms = Date.parse(e.start);
    if (!Number.isFinite(ms)) return;
    rows.push({ id: "ev-" + e.id + (e.calendar ?? ""), kind: "event", day: zonedDayKey(ms), ms, time: e.startLabel, title: capital(e.title), sub: e.calendar && capital(e.calendar), href: e.link, color: colour(e.calendar), ...(past ? { past: true } : {}) });
  };
  for (const e of agenda?.events ?? []) {
    const over = !(Date.parse(e.end) > now);
    if (!over || keepPast) pushEvent(e, over);
  }
  for (const e of agenda?.tomorrow ?? []) pushEvent(e);
  for (const s of week ?? []) {
    const ms = stepMs(s.when);
    if (!Number.isFinite(ms)) continue;
    rows.push({
      id: "st-" + s.key + s.when + s.label, kind: "step", day: s.when.slice(0, 10), ms, time: s.when.length > 10 ? s.when.slice(11, 16) : "Due",
      title: capital(s.label), sub: capital(s.title), href: null, color: WEEK_ACCENT,
    });
  }
  return rows.sort((a, b) => a.ms - b.ms || (a.time === "All day" || a.time === "Due" ? -1 : 0) - (b.time === "All day" || b.time === "Due" ? -1 : 0));
}

/** "Today", "Tomorrow", then how far off: "Tue 8 Dec · in 2 days". */
export function dayHeading(day: string, today: string): string {
  if (day === today) return "Today";
  if (day === addDay(today)) return "Tomorrow";
  const away = Math.round((Date.parse(day + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / DAY_MS);
  const date = fmtDayKeyParts(day, { weekday: "short", day: "numeric", month: "short" }, day);
  return Number.isFinite(away) ? `${date} · in ${away} days` : date;
}

/**
 * The rows kept when there are more than `max`: every day keeps its first row before any day keeps a second, then its
 * second before any its third, and so on, earliest days first within a round. They stay in time order. Pure.
 */
export function capRows(rows: WeekRow[], max = WEEK_MAX): WeekRow[] {
  if (rows.length <= max) return rows;
  const byDay = new Map<string, WeekRow[]>();
  for (const r of rows) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  const kept = new Set<WeekRow>();
  for (let round = 0; kept.size < max; round++) {
    let any = false;
    for (const list of byDay.values()) {
      const r = list[round];
      if (!r) continue;
      any = true;
      if (kept.size < max) kept.add(r);
    }
    if (!any) break;
  }
  return rows.filter((r) => kept.has(r));
}

export interface WeekCardProps {
  agenda: Agenda | null; week: WeekStep[] | null;
  /** The payload's `errors.calendar`. */
  calendarError?: string;
  /** The payload's `errors.matters`: the reason a null `week` could not be read. */
  weekError?: string;
  /** The payload's `unavailable.calendar`: a calendar this install does not have. */
  calendarUnavailable?: Unavailable;
  /** The calendar's and the week's sample tags; the card carries one mark. */
  sample?: SampleTag | null;
  weekSample?: SampleTag | null; now?: number; className?: string;
  /** On Today the dated steps are drawn in the On task band (Pulse ISA ISC-1385): the card is then Calendar, with events only. */
  calendarOnly?: boolean;
}

export function WeekCard({ agenda, week: weekIn, calendarError, weekError: weekErrorIn, calendarUnavailable: unavailable, sample: calSample, weekSample: weekSampleIn, now = Date.now(), className, calendarOnly = false }: WeekCardProps) {
  const week = calendarOnly ? [] : weekIn;
  const weekError = calendarOnly ? undefined : weekErrorIn;
  const weekSample = calendarOnly ? null : weekSampleIn;
  const sample = calSample ?? weekSample ?? null;
  const [all, setAll] = useState(false);
  const rows = weekRows(agenda, week, now, calendarOnly);
  const shown = all ? rows : capRows(rows);
  const more = rows.length - shown.length;
  const today = agenda?.date ?? zonedDayKey(now);
  const events = rows.filter((r) => r.kind === "event").length;
  const steps = rows.length - events;
  const failed = !!calendarError || !!weekError || week === null;
  let days: Array<{ day: string; rows: WeekRow[] }> = [];
  for (const r of shown) {
    const last = days[days.length - 1];
    if (last && last.day === r.day) last.rows.push(r); else days.push({ day: r.day, rows: [r] });
  }
  // As Calendar the card always shows today and tomorrow, each under its heading, with or without events (ISC-1397).
  if (calendarOnly && agenda && !calendarError) {
    const two = [today, addDay(today)];
    days = [...two.map((day) => days.find((d) => d.day === day) ?? { day, rows: [] }), ...days.filter((d) => !two.includes(d.day))];
  }
  return (
    <Section name="week" accent={WEEK_ACCENT} id="today-week" sampled={!!sample} className={className}>
      <SectionHead
        title={calendarOnly ? "Calendar" : "This week"}
        icon={CalendarDays}
        accent={WEEK_ACCENT}
        meta={rows.length ? <span className="text-[11px] whitespace-nowrap">{countWord(events, "event")}{calendarOnly ? "" : " · " + countWord(steps, "step")}</span> : undefined}
        actions={sample ? <SampleMark sample={sample} compact /> : undefined}
      />
      <ErrorLine msg={calendarError} feed="Calendar" />
      {weekError ? <ErrorLine msg={weekError} feed="Matters" /> : week === null && <FeedFailed feed="Matters" />}
      {unavailable && !calendarError && <div data-testid="not-set-up" className="text-ash text-[14px]">{unavailable.title}{unavailable.message ? `. ${unavailable.message}` : ""}</div>}
      {rows.length === 0 && !failed && !unavailable && !calendarOnly && <div className="text-ash text-[14px]">Nothing on the calendar or in your matters this week.</div>}
      {days.length > 0 && (
        <div className="flex flex-col gap-1 min-w-0">
          {days.map(({ day, rows: list }) => (
            <div key={day} data-day={day} className="flex flex-col min-w-0">
              <div className="text-[12.5px] leading-4 font-semibold text-pewter">{dayHeading(day, today)}</div>
              {list.length === 0 && <div data-day-empty className="text-[13.5px] leading-5 text-ash">{day === today ? "Nothing on the calendar today." : "Nothing on the calendar."}</div>}
              <ul className="flex flex-col">
                {list.map((r) => {
                  const inner = (
                    <>
                      <span className="font-mono text-[13px] text-bone whitespace-nowrap">{r.time}</span>
                      <Dot color={r.color} />
                      {/* One line, clipped: a dimmed title that cannot get its eight characters wraps below the line and is cut, so it never shows as an orphan. The label is not a clipping box (an ellipsis on a box sized to its own text trips under fractional zoom); a label longer than the row is cut by this wrapper and fades out at the right edge. */}
                      <span className="min-w-0 h-5 overflow-hidden flex flex-wrap items-baseline gap-x-2 [mask-image:linear-gradient(to_right,black_calc(100%-28px),transparent)]">
                        <span data-row-title="" className="whitespace-nowrap text-[14px] leading-5 font-semibold text-bone shrink-0 max-w-full" title={r.title}>{r.title}</span>
                        {r.sub && <span data-row-sub="" className="truncate text-[12.5px] text-pewter min-w-0 shrink grow basis-[8ch]" title={r.sub}>{r.sub}</span>}
                      </span>
                    </>
                  );
                  const cls = "grid grid-cols-[58px_10px_minmax(0,1fr)] items-center gap-x-2.5 py-px min-w-0";
                  return (
                    <li key={r.id} data-row={r.kind} {...(r.past ? { "data-past": "", style: { opacity: 0.5 } } : {})}>
                      {r.href ? <a href={r.href} target="_blank" rel="noreferrer" className={cls + " hover:text-halo"}>{inner}</a> : <div className={cls}>{inner}</div>}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
      {more > 0 && (
        <button type="button" data-show-more onClick={() => setAll(true)} className="self-start text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">
          Show {more} more
        </button>
      )}
    </Section>
  );
}
