"use client";
// The drawn parts of /performance (Pulse ISA F44, ISC-1038): daily cost as coloured columns, where the money goes by
// token kind and by model, tool failures per day and per tool, and the Anthropic guard's windows, spend and call sites.
// Each view takes its data as props, so tests/glow-performance.test.tsx renders them without a server. Theme colours only.
import type { ReactNode } from "react";
import { BarRow, Donut, Legend, QuietState, Ring, SegmentBar, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { HaloDial as RingDial, Radial, DialLabel, P, arc } from "@/app/risk/HaloDial";
import { countWord, noun } from "@/lib/count-words";

/** Format a percentage with at most two decimal places. Pure. */
export function pct(v: number): string {
  return (Number.isFinite(v) ? Number(v.toFixed(2)) : 0) + "%";
}

/**
 * A path as the page shows it: no home folder and no config-root folder in front ("LIFEOS/TOOLS/X.ts", not
 * "~/.claude/LIFEOS/TOOLS/X.ts"), since neither belongs on a page (ISC-830). Pure.
 */
export function sitePath(p: string): string {
  return p.trim().replace(/^~\//, "").replace(/^\/(?:Users|home)\/[^/]+\//, "").replace(/^\.claude\//, "");
}

/**
 * A guard alert in plain words. The tracker writes its alerts for a terminal ("billing scan INCOMPLETE (1 rg run(s)
 * failed; …)"); the page says what each means instead, and keeps the raw line behind a disclosure. A line this does not
 * recognise is shown cleaned of paths. Pure.
 */
export function alertWords(raw: string): string {
  const s = raw.trim();
  if (/billing scan incomplete/i.test(s)) return "The billing scan didn't finish, so the bypass count can't be trusted.";
  const spend = /API spend this month:\s*\$([\d.,]+)\s*\(threshold \$([\d.,]+)\)/i.exec(s);
  if (spend) return "API spend this month is $" + spend[1] + ", over the $" + spend[2] + " threshold.";
  const fresh = /(\d+) NEW API-risk call site\(s\) since baseline/i.exec(s);
  if (fresh) return fresh[1] + " new call " + (fresh[1] === "1" ? "site" : "sites") + " that could bill the API since the last baseline.";
  const bypass = /(\d+) call site\(s\) classified as BYPASS/i.exec(s);
  if (bypass) return bypass[1] + " call " + (bypass[1] === "1" ? "site bypasses" : "sites bypass") + " the subscription guard: review and patch " + (bypass[1] === "1" ? "it." : "them.");
  return plainPaths(s);
}

/** Free text with any config-root folder dropped from the paths it names (".claude/LIFEOS/USER" reads "LIFEOS/USER"). Pure. */
export function plainPaths(s: string): string {
  return s.replace(/(^|[\s(:'"])(?:~\/|\/(?:Users|home)\/[^\s/]+\/)?\.claude\//g, "$1");
}

export function money(n: number): string {
  if (n >= 1000) return "$" + (n / 1000).toFixed(1) + "K";
  if (n >= 0.01 || n === 0) return "$" + n.toFixed(2);
  return "$" + n.toFixed(4);
}

/** A model id as a short family name with its version ("Opus 5.5", "Fable 5.2"). Pure. */
export function modelName(m: string): string {
  const fam = /(opus|sonnet|haiku|fable)/i.exec(m)?.[1];
  if (!fam) return m.slice(0, 20);
  const v = new RegExp(fam + "-(\\d+)(?:-(\\d))?(?!\\d)", "i").exec(m);
  const name = fam.charAt(0).toUpperCase() + fam.slice(1).toLowerCase();
  return v ? name + " " + v[1] + (v[2] ? "." + v[2] : "") : name;
}

const FAMILY_COLOR: Record<string, string> = { Opus: SERIES[4], Fable: SERIES[0], Sonnet: SERIES[1], Haiku: SERIES[2] };
/** Generic size names (the shipped sample's model-large, model-medium, model-small) in calm series colours, so invented spend
 *  never reads as an alarm (Pulse ISA F67). Named families keep their colours. */
const SIZE_COLOR: Array<[RegExp, string]> = [[/\blarge\b/i, SERIES[4]], [/\bmedium\b/i, SERIES[1]], [/\bsmall\b/i, SERIES[2]]];
export const modelColor = (m: string): string => FAMILY_COLOR[modelName(m).split(" ")[0]!] ?? SIZE_COLOR.find(([re]) => re.test(m))?.[1] ?? SERIES[6];

/** Cost by model as parts: the largest few by name, the rest as one "other". Pure. */
export function modelParts(byModel: ReadonlyArray<{ model: string; cost: number }>, keep = 4): Part[] {
  const sorted = [...byModel].sort((a, b) => b.cost - a.cost);
  const head = sorted.slice(0, keep).map((m, i) => ({ key: m.model, label: modelName(m.model), value: Math.round(m.cost * 100) / 100, color: i === 0 ? modelColor(m.model) : modelColor(m.model) }));
  const rest = sorted.slice(keep).reduce((n, m) => n + m.cost, 0);
  return rest > 0 ? [...head, { key: "other", label: "other models", value: Math.round(rest * 100) / 100, color: QUIET }] : head;
}

/** The cost by token kind, as parts of the whole. Pure. */
export function breakdownParts(b: { input: number; output: number; cacheWrite: number; cacheRead: number }): Part[] {
  return [
    { key: "cacheWrite", label: "cache write", value: b.cacheWrite, color: SERIES[4] },
    { key: "cacheRead", label: "cache read", value: b.cacheRead, color: SERIES[3] },
    { key: "output", label: "output", value: b.output, color: SERIES[0] },
    { key: "input", label: "input", value: b.input, color: SERIES[1] },
  ];
}

const shortDay = (d: string) => { const t = Date.parse(d + "T12:00:00"); return Number.isNaN(t) ? d : new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" }); };

/**
 * Days as coloured columns on one scale: each its value's height, the dearest day in the warning tone, today in the hand
 * colour, a dashed line at the window's average, and the first, middle and last days named under them.
 */
export function DayColumns({ days, format, name, height = 150, alarm }: {
  days: ReadonlyArray<{ day: string; value: number; note?: string }>; format: (n: number) => string; name: string; height?: number; alarm?: (v: number) => boolean;
}) {
  if (days.length === 0) return <QuietState title="No days recorded yet" body="The columns start with the first recorded day." />;
  const max = Math.max(...days.map((d) => d.value), 0) || 1;
  const avg = days.reduce((n, d) => n + d.value, 0) / days.length;
  const peak = days.reduce((a, d) => (d.value > a.value ? d : a), days[0]!);
  const mid = Math.floor((days.length - 1) / 2);
  return (
    <div data-day-columns={name} className="flex flex-col gap-1.5 min-w-0">
      <div className="relative min-w-0" style={{ height }} role="img" aria-label={days.map((d) => d.day + " " + format(d.value)).join(", ")}>
        <span aria-hidden className="absolute left-0 right-0 border-t border-dashed" style={{ bottom: (avg / max) * 100 + "%", borderColor: tint(SERIES[3], 60) }} />
        <div className={"absolute inset-0 flex items-end " + (days.length > 40 ? "gap-px" : "gap-[3px]")}>
          {days.map((d, i) => {
            const last = i === days.length - 1;
            const bad = alarm?.(d.value) ?? false;
            const c = bad ? BAD : d === peak ? WARN : last ? "var(--hand)" : SERIES[0];
            return <span key={i} title={shortDay(d.day) + ": " + format(d.value) + (d.note ? " · " + d.note : "")} className="flex-1 min-w-px rounded-t-[2px]" style={{ height: Math.max(2, (d.value / max) * 100) + "%", background: last || bad || d === peak ? c : tint(c, 70) }} />;
          })}
        </div>
      </div>
      <div className="flex justify-between font-mono text-[12px] text-pewter"><span>{shortDay(days[0]!.day)}</span><span className="hidden sm:inline">{shortDay(days[mid]!.day)}</span><span>{shortDay(days[days.length - 1]!.day)}</span></div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] min-w-0">
        {[{ k: "peak", w: "highest, " + shortDay(peak.day), v: format(peak.value), c: WARN }, { k: "avg", w: "average", v: format(avg), c: tint(SERIES[3], 60) }, { k: "last", w: "latest", v: format(days[days.length - 1]!.value), c: "var(--hand)" }].map((x) => (
          <li key={x.k} className="inline-flex items-center gap-1.5 whitespace-nowrap"><span aria-hidden className="w-2.5 h-2.5 rounded-[3px]" style={{ background: x.c }} /><span className="text-ash">{x.w}</span><span className="font-mono text-bone">{x.v}</span></li>
        ))}
      </ul>
    </div>
  );
}

/** Where the money goes by token kind: a donut with the total inside and its legend. */
export function SpendDonut({ parts, total, name, sub }: { parts: Part[]; total: number; name: string; sub: string }) {
  const live = parts.filter((p) => p.value > 0);
  if (live.length === 0) return <QuietState title="No spend recorded" body="Costs appear here once sessions run in this window." />;
  const lead = live.reduce((a, p) => (p.value > a.value ? p : a));
  return (
    <div data-spend-donut={name} className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0">
      {/* The centre names the largest part's share, not the total: the total is drawn once, in the cost dial. */}
      <Donut name={name} parts={live} size={150} thickness={18} centre={Math.round((lead.value / Math.max(total, 0.01)) * 100) + "%"} sub={lead.label} label={sub + ": " + live.map((p) => p.label + " " + money(p.value)).join(", ")} />
      <ul className="flex flex-col gap-1.5 min-w-0 flex-1">
        {live.map((p) => (
          <li key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 text-[13px] min-w-0">
            <span aria-hidden className="w-2.5 h-2.5 rounded-[3px]" style={{ background: p.color }} />
            <span className="text-bone min-w-0 break-words">{p.label}</span>
            <span className="font-mono text-[12.5px] text-halo">{money(p.value)}</span>
            <span className="font-mono text-[12px] text-pewter w-[38px] text-right">{Math.round((p.value / Math.max(total, 0.01)) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const rateTone = (r: number) => (r >= 5 ? BAD : r >= 2 ? WARN : GOOD);

/**
 * Days of tool calls: each day's failure rate as a column in a tone set by the rate, its rate above it and its date and
 * failure count under it, a dashed line at the window's average, and the failures per day as a short second row of
 * columns. Every day is named, so no separate list repeats them.
 */
export function FailureDays({ days }: { days: ReadonlyArray<{ day: string; rate: number; failures: number; total: number }> }) {
  if (days.length === 0) return <QuietState title="No days recorded yet" body="The columns start with the first recorded day." />;
  const maxRate = Math.max(...days.map((d) => d.rate), 0) || 1;
  const maxFail = Math.max(1, ...days.map((d) => d.failures));
  const avg = days.reduce((n, d) => n + d.rate, 0) / days.length;
  const peak = days.reduce((a, d) => (d.rate > a.rate ? d : a), days[0]!);
  const last = days[days.length - 1]!;
  const cols = { gridTemplateColumns: "repeat(" + days.length + ", minmax(0, 1fr))" };
  const say = (d: { day: string; rate: number; failures: number; total: number }) => shortDay(d.day) + ": " + pct(d.rate) + " failed, " + fmt(d.failures) + " of " + fmt(d.total) + " calls";
  return (
    <div data-failure-days className="flex flex-col gap-2 min-w-0">
      <div className="relative min-w-0" style={{ height: 140 }} role="img" aria-label={days.map(say).join("; ")}>
        <span aria-hidden className="absolute left-0 right-0 border-t border-dashed" style={{ bottom: (avg / maxRate) * 94 + "%", borderColor: tint(SERIES[3], 60) }} />
        <div className="absolute inset-0 grid items-end gap-[6px]" style={cols}>
          {days.map((d) => {
            const c = rateTone(d.rate);
            const lead = d === last || d === peak;
            return (
              <div key={d.day} title={say(d)} className="flex flex-col items-stretch justify-end h-full min-w-0">
                <span className="rounded-t-[3px]" style={{ height: Math.max(2, (d.rate / maxRate) * 94) + "%", background: lead ? c : tint(c, 62), boxShadow: d === last ? "inset 0 0 0 1px var(--hand)" : undefined }} />
              </div>
            );
          })}
        </div>
      </div>
      <div className="grid gap-[6px] min-w-0" style={cols}>
        {days.map((d) => (
          <div key={d.day} className="flex flex-col items-center min-w-0 leading-tight gap-0.5">
            <span className="font-mono text-[12.5px] tabular-nums" style={{ color: d === last || d === peak ? rateTone(d.rate) : "var(--bone)" }}>{pct(d.rate)}</span>
            <span className={"font-mono text-[12px] " + (d === last ? "text-hand" : "text-pewter")}>{shortDay(d.day)}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5 min-w-0 pt-1">
        <span className="text-[12.5px] font-semibold text-pewter">Failures per day</span>
        <div className="grid items-end gap-[6px] min-w-0" style={{ ...cols, height: 44 }} role="img" aria-label={"Failures per day: " + days.map((d) => shortDay(d.day) + " " + fmt(d.failures)).join(", ")}>
          {days.map((d) => (
            <span key={d.day} title={say(d)} className="rounded-t-[2px]" style={{ height: Math.max(4, (d.failures / maxFail) * 100) + "%", background: tint(SERIES[4], d === last ? 90 : 55) }} />
          ))}
        </div>
        <div className="grid gap-[6px] min-w-0" style={cols}>
          {days.map((d) => <span key={d.day} className="font-mono text-[12px] text-bone text-center tabular-nums">{fmt(d.failures)}</span>)}
        </div>
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] min-w-0 pt-1">
        {[{ k: "peak", w: "highest, " + shortDay(peak.day), v: pct(peak.rate), c: rateTone(peak.rate) }, { k: "avg", w: "average", v: pct(avg), c: tint(SERIES[3], 60) }, { k: "last", w: "latest", v: pct(last.rate), c: "var(--hand)" }].map((x) => (
          <li key={x.k} className="inline-flex items-center gap-1.5 whitespace-nowrap"><span aria-hidden className="w-2.5 h-2.5 rounded-[3px]" style={{ background: x.c }} /><span className="text-ash">{x.w}</span><span className="font-mono text-bone">{x.v}</span></li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Tools by failure rate: a bar each in a tone set by its rate, failures and calls in words beside it, the rate at its
 * end; then the failures themselves as one bar shared out by tool, so the busiest failer reads as well as the worst rate.
 */
export function ToolRates({ tools }: { tools: ReadonlyArray<{ tool: string; failures: number; calls: number; failureRate: number }> }) {
  const live = tools.filter((t) => t.failures > 0);
  if (live.length === 0) return <QuietState tone="good" title="No tool has failed" body="Every recorded tool call succeeded." />;
  const max = Math.max(1, ...live.map((t) => t.failureRate));
  const tone = (r: number) => (r >= 5 ? BAD : r >= 2 ? WARN : SERIES[3]);
  const byCount = [...live].sort((a, b) => b.failures - a.failures);
  const share: Part[] = [...byCount.slice(0, 4).map((t, i) => ({ key: t.tool, label: t.tool, value: t.failures, color: SERIES[(i * 2 + 1) % SERIES.length]! })),
    ...(byCount.length > 4 ? [{ key: "other", label: "the other " + (byCount.length - 4), value: byCount.slice(4).reduce((n, t) => n + t.failures, 0), color: QUIET }] : [])];
  return (
    <div data-tool-rates className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-col min-w-0">
        {live.map((t) => (
          <div key={t.tool} title={t.tool + ": " + fmt(t.failures) + " failures in " + fmt(t.calls) + " calls, " + pct(t.failureRate)} className="grid items-center gap-x-3 py-1 min-w-0 grid-cols-[minmax(0,1.3fr)_minmax(48px,1fr)_auto]">
            <span className="min-w-0 text-[13px] text-bone leading-snug break-words">{t.tool}<span className="text-pewter"> · {fmt(t.failures)} of {fmt(t.calls)}</span></span>
            <span aria-hidden className="h-[7px] rounded-full overflow-hidden self-center" style={{ background: "var(--lead)" }}>
              <span className="block h-full rounded-full" style={{ width: Math.max(3, (t.failureRate / max) * 100) + "%", background: tone(t.failureRate) }} />
            </span>
            <span className="font-mono text-[12.5px] text-halo text-right tabular-nums w-[52px]">{pct(t.failureRate)}</span>
          </div>
        ))}
        <Legend className="mt-2" parts={[{ key: "a", label: "5% or more", value: live.filter((t) => t.failureRate >= 5).length, color: BAD }, { key: "b", label: "2 to 5%", value: live.filter((t) => t.failureRate >= 2 && t.failureRate < 5).length, color: WARN }, { key: "c", label: "under 2%", value: live.filter((t) => t.failureRate < 2).length, color: SERIES[3] }]} />
      </div>
      <div className="flex flex-col gap-2 min-w-0 pt-3 border-t border-line-1">
        <span className="text-[12.5px] font-semibold text-pewter">Share of all failures</span>
        <SegmentBar name="failure-share" parts={share} height={12} label={"Failures by tool: " + share.map((p) => p.label + " " + fmt(p.value)).join(", ")} />
        <Legend parts={share} />
      </div>
    </div>
  );
}

/** A bounded share (a subscription window) as a ring in a tone set by how close it is to the cap, or a plain no-reading state. */
export function WindowRing({ pct, label, size = 96 }: { pct: number | null; label: string; size?: number }) {
  const c = pct === null ? QUIET : pct >= 90 ? BAD : pct >= 80 ? WARN : GOOD;
  return (
    <div className="flex items-center gap-3 min-w-0">
      <Ring pct={pct} color={c} size={size} label={label + (pct === null ? ": no reading" : ": " + pct + "% used")} />
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-bone">{label}</div>
        <div className="text-[12.5px] leading-snug" style={{ color: pct === null ? "var(--pewter)" : c }}>{pct === null ? "no reading in the last sample" : pct >= 80 ? "approaching the cap" : "healthy"}</div>
      </div>
    </div>
  );
}

export interface SiteLine { path: string; line: number | null; cls: string; reason: string }
/** A call-site line from the guard's snapshot ("path:12 (bypass) — reason") split into its parts, home and config-root folders dropped. Pure. */
export function parseSiteLine(s: string): SiteLine {
  const m = /^(.*?):(\d+) \((\w+)\)\s*[—-]\s*(.*)$/.exec(s.trim());
  if (!m) return { path: sitePath(s), line: null, cls: "unknown", reason: "" };
  return { path: sitePath(m[1]!), line: Number(m[2]), cls: m[3]!, reason: m[4]! };
}

/** Call sites by class as a donut: bypass in the alarm tone, guarded in green. */
export function SiteDonut({ bypass, legit, unknown = 0 }: { bypass: number; legit: number; unknown?: number }) {
  const parts: Part[] = [
    { key: "bypass", label: "bypass the guard", value: bypass, color: BAD },
    { key: "unknown", label: "unclassified", value: unknown, color: WARN },
    { key: "legit", label: "guarded or harmless", value: legit, color: GOOD },
  ].filter((p) => p.value > 0);
  if (parts.length === 0) return <QuietState title="No call sites measured" body="The guard's scan has not counted any call sites yet." />;
  const total = bypass + legit + unknown;
  return (
    <div data-site-donut className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0">
      <Donut name="call-sites" parts={parts} size={140} thickness={16} centre={fmt(total)} sub="call sites" label={"Call sites: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} className="sm:flex-col" />
    </div>
  );
}

/** A labelled small heading line for a sub-part of a region. */
export function Sub({ children }: { children: ReactNode }) {
  return <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;
}

export { SegmentBar };

/**
 * The cost dial: the window's days around the ring, today at twelve under the hand and the days turning
 * counter-clockwise behind it. Each day a radial bar as long as its cost against the dearest day, in the series colour,
 * the dearest day in the warning tone; a faint ring marks the daily average. The total sits in the middle.
 */
export function CostDial({ days, total, format }: { days: ReadonlyArray<{ day: string; value: number }>; total: number; format: (n: number) => string }) {
  const n = days.length;
  if (n === 0) return <QuietState title="No days recorded yet" body="The dial draws from the first recorded day." />;
  const max = Math.max(...days.map((d) => d.value), 0) || 1;
  const avg = days.reduce((s, d) => s + d.value, 0) / n;
  const step = 300 / Math.max(1, n - 1);
  const peakI = days.reduce((b, d, i) => (d.value > days[b]!.value ? i : b), 0);
  const L = (v: number) => 6 + 34 * Math.sqrt(v / max);
  return (
    // the dial leaves a margin on each side for its week labels, which hang outside the ring (F67 wave 7: "29 Nov" touched the screen edge at 1440)
    <RingDial hand className="w-[80%] sm:w-[82%]" label={"Cost per day over " + n + " days, today at twelve: " + format(total) + " in all, the dearest day " + format(max)}
      value={format(total)} caption={"over " + countWord(n, "day")} sub={"avg " + format(avg) + " a day"}>
      <path d={arc(156 + L(avg), 0, 359.99)} fill="none" stroke={SERIES[3]} strokeOpacity={0.45} strokeWidth={1} strokeDasharray="3 4" />
      {days.map((d, i) => {
        const back = n - 1 - i;
        const phi = -back * step;
        const c = i === peakI ? WARN : back === 0 ? "var(--hand)" : SERIES[0];
        return (
          <g key={d.day}>
            <title>{d.day + ": " + format(d.value)}</title>
            <Radial phi={phi} r0={156} r1={156 + L(d.value)} stroke={c} width={back === 0 || i === peakI ? 5 : 4} opacity={back === 0 || i === peakI ? 1 : 0.8} />
          </g>
        );
      })}
      {days.map((d, i) => ({ d, back: n - 1 - i })).filter(({ back }) => back > 0 && back % 7 === 0).map(({ d, back }) => (
        <DialLabel key={d.day} phi={-back * step} r={206} mono fill="var(--pewter)" weight={400}>{(() => { const t = Date.parse(d.day + "T12:00:00"); return Number.isNaN(t) ? d.day : new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" }); })()}</DialLabel>
      ))}
      {(() => { const [x, y] = P(156 + L(days[peakI]!.value) + 10, -(n - 1 - peakI) * step); return <circle cx={x} cy={y} r={3.4} fill={WARN} />; })()}
    </RingDial>
  );
}

/**
 * The guard's dial: concentric arcs of 300° for the 7-day and 5-hour windows (share used) and for the call sites that are
 * guarded, each in a tone set by how close it is to trouble, with the week's share in the middle.
 */
export function GuardDial({ sevenDay, fiveHour, guardedPct }: { sevenDay: number | null; fiveHour: number | null; guardedPct: number | null }) {
  const rings = [
    { key: "7d", label: "7-day window used", v: sevenDay, c: sevenDay === null ? QUIET : sevenDay >= 90 ? BAD : sevenDay >= 80 ? WARN : GOOD, r: 196 },
    { key: "5h", label: "5-hour window used", v: fiveHour, c: fiveHour === null ? QUIET : fiveHour >= 90 ? BAD : fiveHour >= 80 ? WARN : GOOD, r: 176 },
    { key: "g", label: "call sites guarded", v: guardedPct, c: guardedPct === null ? QUIET : guardedPct >= 95 ? GOOD : guardedPct >= 70 ? WARN : BAD, r: 156 },
  ];
  return (
    <div data-guard-dial className="flex flex-col items-center gap-3 min-w-0">
      <RingDial ring={false} className="w-[86%] sm:w-full max-w-[320px]" label={rings.map((r) => r.label + " " + (r.v === null ? "no reading" : r.v + "%")).join(", ")}
        value={sevenDay === null ? "–" : sevenDay + "%"} caption="of the week used" sub={fiveHour === null ? "no 5-hour reading" : fiveHour + "% of 5 hours"}>
        {rings.map((r) => (
          <g key={r.key}>
            <path d={arc(r.r, -150, 150)} fill="none" stroke="var(--lead)" strokeWidth={11} strokeLinecap="round" />
            {r.v !== null && r.v > 0 && <path d={arc(r.r, -150, -150 + 3 * Math.min(100, r.v))} fill="none" stroke={r.c} strokeWidth={11} strokeLinecap="round"><title>{r.label + " " + r.v + "%"}</title></path>}
          </g>
        ))}
      </RingDial>
      <Legend parts={rings.map((r) => ({ key: r.key, label: r.label, value: r.v ?? 0, color: r.c }))} className="justify-center" />
    </div>
  );
}
