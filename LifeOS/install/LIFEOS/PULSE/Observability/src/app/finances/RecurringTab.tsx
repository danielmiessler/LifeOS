"use client";
/**
 * Recurring tab — MRR / ARR over the whole history by category (Products, Newsletter, Sponsorships, Other), with
 * per-category toggles and a screenshot view that drops the working notes so the chart can be posted.
 * Data: GET /api/life/finances/recurring → LIFEOS/USER/FINANCES/recurring.json, built by the USER recurring-revenue tool.
 * The four category ids are that file's contract; a machine without the file draws the quiet "not built yet" state.
 */
import { useEffect, useMemo, useState } from "react";
import { CalendarRange, Camera, Info, Repeat } from "lucide-react";
import { ApiError, useApi } from "@/lib/api";
import { notSetUp, sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { SERIES } from "@/lib/halo-series";
import { QuietState, Region, RegionHead, SegmentBar, Tile, plainText, type Part } from "./FinanceViews";
import { TabBar, type TabSpec } from "@/components/ui/chrome";
import { tint } from "@/app/work/workPalette";
import { monthsBetween, shiftMonth, type MonthRange } from "./financeRange";

export type RecurringCategory = "products" | "newsletter" | "sponsorships" | "other";
export interface RecurringMonth {
  month: string;
  partial: boolean;
  mrr: Record<RecurringCategory, number | null>;
  products: Record<string, number>;
}
export interface RecurringDay {
  day: string;
  mrr: Record<RecurringCategory, number | null>;
  smooth: { sponsorships: number | null; other: number | null };
}
/** One product's trials (Pulse ISA F65, ISC-1308): in trial now, their renewal MRR, started lately, and ended trials by outcome. */
export interface TrialStats { in_trial: number; mrr: number; started_30d: number; converted_30d: number; canceled_30d: number; converted_12m: number; canceled_12m: number }
export interface RecurringTrials { products: number; newsletter: number; count: number; by_product: Record<string, number>; as_of: string; detail?: Record<string, TrialStats>; started_by_month?: Record<string, Record<string, number>> }
export interface RecurringData {
  updated: string;
  start: string;
  current_month: string;
  books_from: string | null;
  categories: { id: RecurringCategory; label: string; basis: string }[];
  months: RecurringMonth[];
  days?: RecurringDay[];
  trials?: RecurringTrials;
  live_subscription_mrr: { as_of: string; list_mrr: number; net_mrr: number } | null;
  checks: { stripe_subscriptions_t12: number; books_subscriptions_t12: number };
  /** false when no recurring revenue history has been built on this install; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
}

export const CATS: RecurringCategory[] = ["products", "newsletter", "sponsorships", "other"];
const LABEL: Record<RecurringCategory, string> = { products: "Products", newsletter: "Newsletter", sponsorships: "Sponsorships", other: "Other" };
// The four steps of the Halo text ladder: one palette, four readable tones.
// Neighbours in the stack alternate light and mid so any two adjacent lines read apart.
const TONE: Record<RecurringCategory, string> = { products: SERIES[2], newsletter: SERIES[5], sponsorships: SERIES[1], other: SERIES[3] };
const LUMPY: RecurringCategory[] = ["sponsorships", "other"];

type Metric = "mrr" | "arr";
type Range = "all" | "3y" | "1y" | "6m" | "3m" | "1m" | "1w";
/** Ranges drawn by day; the rest by month. */
const DAILY: Record<string, number> = { "6m": 182, "3m": 91, "1m": 30, "1w": 7 };
const METRIC_TABS: TabSpec<Metric>[] = [{ id: "mrr", label: "MRR" }, { id: "arr", label: "ARR" }];
const RANGE_TABS: TabSpec<Range>[] = [
  { id: "all", label: "All time" }, { id: "3y", label: "3 Years" }, { id: "1y", label: "12 Months" },
  { id: "6m", label: "6 Months" }, { id: "3m", label: "3 Months" }, { id: "1m", label: "1 Month" }, { id: "1w", label: "1 Week" },
];

interface Prefs { metric: Metric; range: Range; on: Record<RecurringCategory, boolean>; smooth: boolean; shot: boolean; trials: boolean }
const DEFAULT_PREFS: Prefs = { metric: "mrr", range: "all", on: { products: true, newsletter: true, sponsorships: true, other: true }, smooth: false, shot: false, trials: false };
const PREFS_KEY = "pulse.finances.recurring.v1";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const shortMonth = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} '${ym.slice(2, 4)}`;

export function money(n: number): string {
  const a = Math.abs(n), s = n < 0 ? "-" : "";
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e4) return `${s}$${Math.round(a / 1e3)}K`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(1)}K`;
  return `${s}$${Math.round(a)}`;
}

const shortDay = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
export const dayName = (d: string) => `${shortDay(d)}, ${d.slice(0, 4)}`;
export const isDaily = (r: Range) => r in DAILY;

/**
 * The series the chart draws. Monthly ranges: complete months only, starting where every selected category
 * has data, lumpy categories optionally a trailing three-month average. Daily ranges (6M, 3M, 1M, 1W): one
 * row per day ending yesterday; subscriptions are the MRR active that day, sponsorships and other the
 * trailing 30 days booked (90-day monthly average when smoothed). ARR scales by 12. With trials on, the
 * selected subscription lines' trial MRR is added to the latest row as its own segment.
 */
export function buildSeries(data: RecurringData, p: Pick<Prefs, "metric" | "range" | "on" | "smooth"> & { trials?: boolean; span?: Pick<MonthRange, "from" | "to"> | null }) {
  const selected = CATS.filter((c) => p.on[c]);
  const k = p.metric === "arr" ? 12 : 1;
  // The page's date filter: six months or fewer draw by day (when the daily history reaches back that far), longer by month.
  const spanMonths = p.span ? monthsBetween(p.span.from, p.span.to).length : 0;
  const daily = p.span ? spanMonths <= 6 && (data.days ?? []).length > 0 && (data.days ?? [])[0]!.day.slice(0, 7) <= p.span.from : isDaily(p.range);
  const src: { key: string; label: string; mrr: Record<RecurringCategory, number | null>; smooth?: RecurringDay["smooth"] }[] = daily
    ? (data.days ?? []).map((d) => ({ key: d.day, label: shortDay(d.day), mrr: d.mrr, smooth: d.smooth }))
    : data.months.filter((m) => !m.partial).map((m) => ({ key: m.month, label: shortMonth(m.month), mrr: m.mrr }));
  const valueAt = (i: number, c: RecurringCategory): number | null => {
    const v = src[i].mrr[c];
    if (v === null) return null;
    if (!(p.smooth && LUMPY.includes(c))) return v;
    if (daily) return src[i].smooth?.[c as "sponsorships" | "other"] ?? null;
    const w = [i - 2, i - 1, i].filter((j) => j >= 0).map((j) => src[j].mrr[c]).filter((x): x is number => x !== null);
    return w.reduce((a, b) => a + b, 0) / w.length;
  };
  const rows = src.map((s, i) => {
    const row: Record<string, number | string | boolean> = { month: s.key, label: s.label };
    let total = 0, known = true;
    for (const c of selected) {
      const v = valueAt(i, c);
      if (v === null) { known = false; continue; }
      row[c] = Math.round(v * k);
      total += v * k;
    }
    row.total = Math.round(total);
    row.known = known;
    return row;
  });
  const firstKnown = rows.findIndex((r) => r.known);
  let out = firstKnown < 0 ? [] : rows.slice(firstKnown);
  if (p.span) {
    const { from, to } = p.span;
    out = out.filter((r) => { const m = String(r.month).slice(0, 7); return m >= from && m <= to; });
  } else {
    if (daily) out = out.slice(-DAILY[p.range]);
    if (p.range === "3y") out = out.slice(-36);
    if (p.range === "1y") out = out.slice(-12);
  }
  const trialSubs = (p.on.products ? data.trials?.products ?? 0 : 0) + (p.on.newsletter ? data.trials?.newsletter ?? 0 : 0);
  const trial = p.trials && trialSubs > 0 ? Math.round(trialSubs * k) : 0;
  if (trial && out.length) {
    const last = { ...out[out.length - 1] };
    last.trial = trial;
    last.total = Number(last.total) + trial;
    out = [...out.slice(0, -1), last];
  }
  return { rows: out, selected, daily, trial, droppedForBooks: !daily && firstKnown > 0 ? rows[firstKnown].month as string : null };
}

function loadPrefs(): Prefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const p = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null");
    return p ? { ...DEFAULT_PREFS, ...p, on: { ...DEFAULT_PREFS.on, ...(p.on ?? {}) } } : DEFAULT_PREFS;
  } catch { return DEFAULT_PREFS; }
}


function Chip({ on, onClick, children, tone, testid }: { on: boolean; onClick: () => void; children: React.ReactNode; tone?: string; testid?: string }) {
  const c = tone ?? "var(--halo)";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      data-testid={testid}
      className={"inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold transition-colors cursor-pointer " + (on ? "text-halo" : "text-pewter hover:text-ash")}
      style={on ? { background: tint(c, 16), boxShadow: "inset 0 0 0 1px " + tint(c, 45) } : { boxShadow: "inset 0 0 0 1px var(--line-1)" }}
    >
      {tone && <span className="w-2.5 h-2.5 rounded-full" style={{ background: on ? tone : "transparent", boxShadow: "inset 0 0 0 1.5px " + tone }} />}
      {children}
    </button>
  );
}

const ACC = { controls: SERIES[7], chart: SERIES[2], years: SERIES[4], notes: SERIES[1] };

export function RecurringTab({ range = null }: { range?: MonthRange | null }) {
  const { data, error } = useApi<RecurringData>("/api/life/finances/recurring", { retry: false });
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  const [notesOpen, setNotesOpen] = useState(false);
  useEffect(() => { setPrefs(loadPrefs()); }, []);
  const update = (patch: Partial<Prefs>) => setPrefs((p) => {
    const next = { ...p, ...patch };
    try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch {}
    return next;
  });
  const toggle = (c: RecurringCategory) => {
    const on = { ...prefs.on, [c]: !prefs.on[c] };
    if (!CATS.some((x) => on[x])) return; // keep at least one series
    update({ on });
  };
  const preset = (which: "all" | "subs") => update({ on: which === "all" ? { products: true, newsletter: true, sponsorships: true, other: true } : { products: true, newsletter: true, sponsorships: false, other: false } });

  const span = range ? { from: range.from, to: range.to } : null;
  // Never built and no shipped sample over it: the quiet state. The sample draws as data under its mark (Pulse ISA F67).
  const series = useMemo(() => (data && !notSetUp(data) ? buildSeries(data, { ...prefs, span }) : null), [data, prefs, span?.from, span?.to]);
  // Year over year compares the range's last month with the same month a year before, wherever that falls.
  const fullMonthly = useMemo(() => (data && !notSetUp(data) ? buildSeries(data, { ...prefs, range: "all", trials: false }).rows : []), [data, prefs]);

  if (error) {
    return (
      <QuietState name="recurring" accent="var(--warn)" icon={Repeat} title="Recurring revenue"
        words={"The recurring revenue feed could not be read" + (error instanceof ApiError ? " (the Pulse server answered " + error.status + ")" : "") + ". The other finance tabs still show; reloading the page asks again."} />
    );
  }
  if (!data) return <div className="p-6 text-[14px] text-ash">Loading recurring revenue…</div>;
  if (notSetUp(data) || !series) {
    return (
      <QuietState name="recurring" accent={ACC.chart} icon={Repeat} title="Recurring revenue"
        words={data.reason ?? "No recurring revenue history is built yet. Once the subscription and books history is gathered, monthly and yearly recurring revenue draw here."} />
    );
  }

  const { rows, selected, droppedForBooks, daily, trial } = series;
  const sample = sampleOf(data);
  const last = rows[rows.length - 1];
  const nameOf = (key: string) => (key.length === 10 ? dayName(key) : monthName(key));
  const yearAgo = !daily && last ? fullMonthly.find((r) => r.month === shiftMonth(String(last.month), -12)) ?? null : null;
  const trialAvailable = (prefs.on.products || prefs.on.newsletter) && (data.trials?.count ?? 0) > 0;
  const trialMrr = (prefs.on.products ? data.trials?.products ?? 0 : 0) + (prefs.on.newsletter ? data.trials?.newsletter ?? 0 : 0);
  const rangeChange = daily && rows.length > 1 && Number(rows[0].total) > 0 ? ((Number(last.total) - Number(rows[0].total)) / Number(rows[0].total)) * 100 : null;
  const first = rows[0];
  const unit = prefs.metric === "arr" ? "ARR" : "MRR";
  const allSubs = selected.every((c) => c === "products" || c === "newsletter");
  const title = selected.length === CATS.length ? "Total " + unit : selected.map((c) => LABEL[c]).join(" + ") + " " + unit;
  const yoy = yearAgo && Number(yearAgo.total) > 0 ? ((Number(last.total) - Number(yearAgo.total)) / Number(yearAgo.total)) * 100 : null;
  const sinceStart = first && Number(first.total) > 0 && rows.length > 1 ? Number(last.total) / Number(first.total) : null;
  const signed = (x: number, digits: number) => (x >= 0 ? "+" : "") + x.toFixed(digits) + "%";
  const mix: Part[] = last ? selected.map((c) => ({ key: c, label: LABEL[c] + " " + money(Number(last[c] ?? 0)), value: Number(last[c] ?? 0), color: TONE[c] })) : [];
  const stripe = data.checks.stripe_subscriptions_t12, books = data.checks.books_subscriptions_t12;
  const checkMax = Math.max(1, stripe, books);
  const notes: string[] = [
    "MRR for Sponsorships and Other is that month's booked revenue. They are not subscriptions, so they swing month to month" + (prefs.smooth ? "; smoothed here to a trailing three-month average" : "") + ". On the daily ranges (6 months and shorter) each day shows the subscriptions active that day, and Sponsorships and Other are the trailing 30 days booked.",
    ...(data.trials ? ["Trials: " + data.trials.count + " subscriptions are in a trial now, worth " + money(data.trials.products + data.trials.newsletter) + " a month at list price if every one converts. The toggle adds them to the latest bar; it is a projection, not revenue."] : []),
    ...(droppedForBooks ? ["The chart starts at " + monthName(droppedForBooks) + ", the first month the books cover every selected line. Before that only the subscription billing records are known."] : []),
    monthName(data.current_month) + " is still open and is left out. Built " + data.updated.slice(0, 10) + ".",
  ];

  return (
    <div className="flex flex-col gap-6" data-testid="recurring-tab">
      {sample && <div className="flex justify-end min-w-0"><SampleMark sample={sample} compact /></div>}
      {!prefs.shot && (
        <Region name="recurring-controls" accent={ACC.controls}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <TabBar tabs={METRIC_TABS} active={prefs.metric} onChange={(m) => update({ metric: m })} className="!mb-0" />
              {!range && <TabBar tabs={RANGE_TABS} active={prefs.range} onChange={(r) => update({ range: r })} className="!mb-0" />}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {CATS.map((c) => (
                <Chip key={c} on={prefs.on[c]} onClick={() => toggle(c)} tone={TONE[c]} testid={"recurring-toggle-" + c}>{LABEL[c]}</Chip>
              ))}
              <span className="w-px h-6 bg-line-2 mx-1" />
              <Chip on={allSubs} onClick={() => preset("subs")} testid="recurring-preset-subs">Subscriptions only</Chip>
              <Chip on={selected.length === CATS.length} onClick={() => preset("all")}>Everything</Chip>
              <Chip on={prefs.smooth} onClick={() => update({ smooth: !prefs.smooth })}>3-month average for lumpy lines</Chip>
              {trialAvailable && (
                <Chip on={prefs.trials} onClick={() => update({ trials: !prefs.trials })} tone="var(--halo)" testid="recurring-trials">
                  Trials convert <span className="font-mono text-pewter" data-sensitive>{data.trials!.count} · +{money(trialMrr)}</span>
                </Chip>
              )}
              <Chip on={false} onClick={() => update({ shot: true })} testid="recurring-shot"><Camera className="w-3.5 h-3.5" /> Screenshot view</Chip>
            </div>
          </div>
        </Region>
      )}

      <Region name="recurring" accent={ACC.chart}>
        <div onClick={prefs.shot ? () => update({ shot: false }) : undefined} title={prefs.shot ? "Click to leave screenshot view" : undefined} className={prefs.shot ? "cursor-pointer" : undefined}>
          <RegionHead icon={Repeat} title={title} accent={ACC.chart}
            meta={rows.length ? nameOf(first.month as string) + " – " + nameOf(last.month as string) + (trial ? " · with trials" : "") : undefined} />
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <Tile k={"Latest " + unit} v={last ? money(Number(last.total)) : "—"} c={ACC.chart}
              sub={last ? nameOf(last.month as string) + (trial ? " · incl. " + money(trial) + " in trial" : "") : undefined} />
            {daily ? (
              <Tile k={first ? "Since " + nameOf(first.month as string) : "Over this range"} v={rangeChange === null ? "—" : signed(rangeChange, 1)} c={rangeChange !== null && rangeChange < 0 ? "var(--warn)" : SERIES[5]} />
            ) : (
              <Tile k="Year over year" v={yoy === null ? "—" : signed(yoy, 0)} c={yoy !== null && yoy < 0 ? "var(--warn)" : SERIES[5]} />
            )}
            {daily || trial ? (
              <Tile k="In trial now" v={data.trials ? money(trialMrr * (prefs.metric === "arr" ? 12 : 1)) : "—"} c={SERIES[4]} sub={data.trials ? data.trials.count + " trials, if they convert" : undefined} />
            ) : (
              <Tile k={first ? "Since " + nameOf(first.month as string) : "Since start"} v={sinceStart === null ? "—" : sinceStart.toFixed(1) + "×"} c={SERIES[4]} />
            )}
            <Tile k={prefs.metric === "arr" ? "MRR equivalent" : "ARR equivalent"} v={last ? money(prefs.metric === "arr" ? Number(last.total) / 12 : Number(last.total) * 12) : "—"} c={SERIES[1]} />
          </div>
          {mix.length > 1 && (
            <div className="mb-4 min-w-0" data-sensitive>
              <div className="text-[12.5px] font-semibold text-pewter mb-1.5">The latest {daily ? "day" : "month"} by line</div>
              <SegmentBar name="recurring-mix" parts={mix} label={"Latest " + unit + " by line: " + mix.map((p) => p.label).join(", ")} height={10} />
            </div>
          )}
          <div className="w-full" data-sensitive data-testid="recurring-chart">
            <StackedBars rows={rows} selected={selected} trial={trial} nameOf={nameOf} />
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 mt-3">
            {selected.map((c) => (
              <span key={c} className="inline-flex items-center gap-2 text-[12.5px] font-semibold text-ash">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ background: TONE[c] }} />
                {LABEL[c]}
                <span className="font-mono" style={{ color: TONE[c] }} data-sensitive>{last && last[c] !== undefined ? money(Number(last[c])) : "—"}</span>
              </span>
            ))}
            {trial > 0 && (
              <span className="inline-flex items-center gap-2 text-[12.5px] font-semibold text-ash">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ background: tint("var(--halo)", 22), boxShadow: "inset 0 0 0 1px var(--halo)" }} />
                In trial, if they convert
                <span className="font-mono text-pewter" data-sensitive>{money(trial)}</span>
              </span>
            )}
          </div>
        </div>
      </Region>

      {!prefs.shot && (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-6 items-stretch">
          <Region name="recurring-years" accent={ACC.years}>
            <RegionHead icon={CalendarRange} title="By year" accent={ACC.years} meta={unit + " in December, or the latest month"} />
            <YearTable data={data} prefs={{ ...prefs, trials: false }} />
          </Region>
          <Region name="recurring-notes" accent={ACC.notes}>
            <RegionHead icon={Info} title="How these are counted" accent={ACC.notes} />
            <ul className="flex flex-col gap-2">
              {data.categories.map((c) => (
                <li key={c.id} className="flex items-start gap-2 min-w-0">
                  <span aria-hidden className="w-2.5 h-2.5 rounded-sm mt-1 shrink-0" style={{ background: TONE[c.id] ?? "var(--pewter)" }} />
                  <span className="text-[13px] text-ash min-w-0 flex-1"><span className="font-semibold text-bone">{c.label}</span> {plainText(c.basis)}.</span>
                </li>
              ))}
            </ul>
            {data.live_subscription_mrr && (
              <div className="mt-4 grid grid-cols-2 gap-3">
                <Tile k="Live subscription MRR, net" v={money(data.live_subscription_mrr.net_mrr)} c={TONE.products} />
                <Tile k="At list price" v={money(data.live_subscription_mrr.list_mrr)} c={SERIES[4]} />
              </div>
            )}
            <div className="mt-4 min-w-0" data-sensitive>
              <div className="text-[12.5px] font-semibold text-pewter mb-1.5">Cross-check, last 12 months of subscriptions</div>
              {([["Billing", stripe, TONE.products], ["Books", books, SERIES[1]]] as const).map(([k, v, c]) => (
                <div key={k} className="flex items-center gap-3 mb-1.5 min-w-0">
                  <span className="text-[13px] font-semibold text-bone w-14 shrink-0">{k}</span>
                  <div className="flex-1 h-[6px] rounded-full min-w-[40px]" style={{ background: "var(--lead)" }}>
                    <div className="h-full rounded-full" style={{ width: (v / checkMax) * 100 + "%", background: c }} />
                  </div>
                  <span className="font-mono text-[12.5px] w-16 text-right shrink-0" style={{ color: c }}>{money(v)}</span>
                </div>
              ))}
            </div>
            <button type="button" aria-expanded={notesOpen} onClick={() => setNotesOpen(!notesOpen)}
              className="mt-3 inline-flex items-center gap-1 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)]">
              {notesOpen ? "Hide the notes" : "Show " + notes.length + " notes on how the lines are read"}
            </button>

          </Region>
        </div>
      )}
      {!prefs.shot && notesOpen && (
        <Region name="recurring-notes-open" accent={ACC.notes}>
          <ul className="flex flex-col gap-1.5 xl:columns-2 xl:block gap-x-10 [&>li]:break-inside-avoid [&>li]:mb-1.5">
            {notes.map((n, i) => (
              <li key={i} className="flex gap-2 text-[13px] text-ash min-w-0"><span aria-hidden className="w-1.5 h-1.5 rounded-full mt-[7px] shrink-0" style={{ background: ACC.notes }} /><span className="min-w-0 flex-1">{n}</span></li>
            ))}
          </ul>
        </Region>
      )}
    </div>
  );
}

function YearTable({ data, prefs }: { data: RecurringData; prefs: Prefs }) {
  const { rows, selected } = buildSeries(data, { ...prefs, range: "all", trials: false });
  const byYear = new Map<string, Record<string, number | string | boolean>>();
  for (const r of rows) byYear.set(String(r.month).slice(0, 4), r); // the last month seen in each year
  const years = [...byYear.entries()];
  const max = Math.max(1, ...years.map(([, r]) => Number(r.total)));
  const firstYear = years[0], lastYear = years[years.length - 1], prevYear = years[years.length - 2];
  const change = prevYear && Number(prevYear[1].total) > 0 && lastYear ? ((Number(lastYear[1].total) - Number(prevYear[1].total)) / Number(prevYear[1].total)) * 100 : null;
  const best = years.reduce<[string, Record<string, number | string | boolean>] | null>((b, y) => (!b || Number(y[1].total) > Number(b[1].total) ? y : b), null);
  return (
    <div className="flex flex-col" data-sensitive>
      {firstYear && lastYear && (
        <div className="grid grid-cols-3 gap-3 mb-3" data-year-summary>
          <Tile k={"First year · " + firstYear[0]} v={money(Number(firstYear[1].total))} c={SERIES[7]} />
          <Tile k={"Best year · " + (best ? best[0] : "—")} v={best ? money(Number(best[1].total)) : "—"} c={SERIES[4]} />
          <Tile k={"Latest vs " + (prevYear ? prevYear[0] : "—")} v={change === null ? "—" : (change >= 0 ? "+" : "") + change.toFixed(0) + "%"} c={change !== null && change < 0 ? "var(--warn)" : TONE.products} />
        </div>
      )}
      {years.map(([y, r]) => (
        <div key={y} data-year={y} className="py-2 border-b border-line-1 last:border-b-0 min-w-0">
          <div className="flex items-baseline gap-3 min-w-0">
            <span className="font-mono text-[13px] text-bone w-24 shrink-0">{y}{String(r.month).slice(5) !== "12" ? " (" + MONTHS[Number(String(r.month).slice(5)) - 1] + ")" : ""}</span>
            <span className="flex-1 min-w-0 font-mono text-[12.5px] leading-[20px]">
              {selected.map((c) => (
                <span key={c}><span className="text-pewter">{LABEL[c]} </span><span style={{ color: TONE[c] }}>{r[c] === undefined ? "—" : money(Number(r[c]))}</span>{"   "}</span>
              ))}
            </span>
            <span className="font-mono text-[14px] text-halo shrink-0">{money(Number(r.total))}</span>
          </div>
          <div className="mt-1.5 flex h-[6px] rounded-full overflow-hidden gap-px" style={{ width: (Number(r.total) / max) * 100 + "%", background: "var(--lead)" }} aria-hidden>
            {selected.map((c) => (Number(r[c] ?? 0) > 0 ? <span key={c} style={{ flex: Number(r[c]), background: TONE[c] }} /> : null))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The recurring revenue chart drawn in the page itself: one stacked bar per month or day, each line in its colour and as
 * tall as its share, a dashed trial cap on the newest bar. Bars and labels size to the card, so a phone draws it at its
 * own width rather than shrinking a desktop drawing.
 */
export function StackedBars({ rows, selected, trial, nameOf }: { rows: Record<string, number | string | boolean>[]; selected: RecurringCategory[]; trial: number; nameOf: (key: string) => string }) {
  if (rows.length === 0) return null;
  const H = 260;
  // The scale tops out at a round figure (1, 2, 2.5 or 5 times a power of ten), so the ticks read as round amounts.
  const top = Math.max(1, ...rows.map((r) => Number(r.total)));
  const step = 10 ** Math.floor(Math.log10(top / 4));
  const unitStep = [1, 2, 2.5, 5, 10].map((m) => m * step).find((s) => s * 4 >= top) ?? step * 10;
  const max = unitStep * 4;
  const ticks = [1, 2, 3, 4].map((k) => k * unitStep);
  const n = rows.length;
  const pick = (count: number) => Array.from(new Set(Array.from({ length: count }, (_, k) => Math.round((k * (n - 1)) / Math.max(1, count - 1)))));
  const gap = n > 60 ? 0 : n > 24 ? 1 : 3;
  const xLabels = (idx: number[], cls: string) => (
    <div className={"relative h-5 mt-1 " + cls}>
      {idx.map((i) => (
        <span key={i} className="absolute top-0 font-mono text-[12px] text-pewter whitespace-nowrap"
          style={i === 0 ? { left: 0 } : i === n - 1 ? { right: 0 } : { left: ((i + 0.5) / n) * 100 + "%", transform: "translateX(-50%)" }}>
          {String(rows[i]!.label)}
        </span>
      ))}
    </div>
  );
  return (
    <div data-stacked-bars={n} className="min-w-0">
      <div className="flex gap-2 min-w-0">
        <div className="relative w-12 shrink-0" style={{ height: H }} aria-hidden>
          {ticks.map((t) => (
            <span key={t} className="absolute right-0 font-mono text-[12px] text-pewter whitespace-nowrap" style={{ bottom: (t / max) * H - 8 }}>{money(t)}</span>
          ))}
        </div>
        <div className="relative flex-1 min-w-0 flex items-end border-b border-line-2" style={{ height: H, gap }} role="img"
          aria-label={"Recurring revenue by " + (String(rows[0]!.month).length === 10 ? "day" : "month") + ", " + nameOf(String(rows[0]!.month)) + " to " + nameOf(String(rows[n - 1]!.month))}>
          {ticks.map((t) => <span key={t} aria-hidden className="absolute left-0 right-0 h-px" style={{ bottom: (t / max) * H, background: "var(--line-1)" }} />)}
          {rows.map((r, i) => {
            const t = Number(r.trial ?? 0);
            return (
              <div key={String(r.month)} className="relative flex-1 min-w-0 flex flex-col-reverse" style={{ height: (Number(r.total) / max) * H }}
                title={nameOf(String(r.month)) + " · " + money(Number(r.total)) + " · " + selected.map((c) => LABEL[c] + " " + money(Number(r[c] ?? 0))).join(", ") + (t ? " · in trial " + money(t) : "")}>
                {selected.map((c) => (Number(r[c] ?? 0) > 0 ? <span key={c} style={{ flex: Number(r[c]), background: TONE[c] }} /> : null))}
                {t > 0 && i === n - 1 && <span style={{ flex: t, background: tint("var(--halo)", 22), boxShadow: "inset 0 0 0 1px var(--halo)" }} />}
              </div>
            );
          })}
        </div>
      </div>
      <div className="ml-14">
        {xLabels(pick(6), "hidden md:block")}
        {xLabels(pick(3), "md:hidden")}
      </div>
    </div>
  );
}
