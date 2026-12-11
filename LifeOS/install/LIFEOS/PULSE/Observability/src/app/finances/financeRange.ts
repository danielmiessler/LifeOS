/**
 * The date filter every Finances tab follows (Pulse ISA F66). One choice, a preset or a custom pair of months, resolves
 * to an inclusive span of calendar months; each tab totals what it has for those months. Pure: no React, no fetch, so
 * the tests and the tabs share one meaning of "this range".
 */

export type RangePreset = "mtd" | "last" | "3m" | "6m" | "ytd" | "12m" | "ly" | "all" | "custom";
export interface RangeChoice { preset: RangePreset; from?: string; to?: string }
export interface MonthRange {
  from: string;
  to: string;
  months: string[];
  /** The span ends in the month still running, so its last month is partial. */
  partial: boolean;
  /** "Dec 2025 – Nov 2026" or "Nov 2026". */
  label: string;
}

export const RANGE_PRESETS: { id: RangePreset; label: string }[] = [
  { id: "mtd", label: "This month" },
  { id: "last", label: "Last month" },
  { id: "3m", label: "3 months" },
  { id: "6m", label: "6 months" },
  { id: "ytd", label: "This year" },
  { id: "12m", label: "12 months" },
  { id: "ly", label: "Last year" },
  { id: "all", label: "All" },
  { id: "custom", label: "Custom" },
];
export const DEFAULT_RANGE: RangeChoice = { preset: "12m" };
export const RANGE_KEY = "pulse.finances.range.v1";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const isYm = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

/** The calendar month of a date in the reader's own zone. */
export function monthOf(d: Date): string {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
export function shiftMonth(ym: string, n: number): string {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12), mm = ((m % 12) + 12) % 12;
  return yy + "-" + String(mm + 1).padStart(2, "0");
}
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m = shiftMonth(m, 1)) out.push(m);
  return out;
}
export function rangeMonthName(ym: string): string {
  return MON[Number(ym.slice(5, 7)) - 1] + " " + ym.slice(0, 4);
}

/**
 * Resolve a choice against today. Presets in whole months ("3 months", "12 months", "Last year") end with the last
 * complete month; "This month", "This year" and "All" run through the month in progress. Custom months are clamped
 * to what exists and put in order. `earliest` is the first month any source holds. With no source history, All shows
 * the current month.
 */
export function resolveRange(choice: RangeChoice, now: Date = new Date(), earliest?: string): MonthRange {
  const current = monthOf(now), last = shiftMonth(current, -1);
  const y = current.slice(0, 4);
  let from: string, to: string;
  switch (choice.preset) {
    case "mtd": from = to = current; break;
    case "last": from = to = last; break;
    case "3m": from = shiftMonth(last, -2); to = last; break;
    case "6m": from = shiftMonth(last, -5); to = last; break;
    case "ytd": from = y + "-01"; to = current; break;
    case "ly": from = Number(y) - 1 + "-01"; to = Number(y) - 1 + "-12"; break;
    case "all": from = earliest ?? current; to = current; break;
    case "custom": {
      const a = isYm(choice.from) ? choice.from : shiftMonth(last, -11);
      const b = isYm(choice.to) ? choice.to : last;
      [from, to] = a <= b ? [a, b] : [b, a];
      if (to > current) to = current;
      if (from > to) from = to;
      break;
    }
    default: from = shiftMonth(last, -11); to = last;
  }
  if (choice.preset === "12m") { from = shiftMonth(last, -11); to = last; }
  if (earliest && from < earliest && choice.preset !== "ly") from = earliest > to ? to : earliest;
  const months = monthsBetween(from, to);
  return { from, to, months, partial: to === current, label: from === to ? rangeMonthName(from) : rangeMonthName(from) + " – " + rangeMonthName(to) };
}

export const inRange = (ym: string, r: Pick<MonthRange, "from" | "to">) => ym >= r.from && ym <= r.to;

/** Read a saved choice; anything unreadable is the default. */
export function parseRangeChoice(raw: string | null): RangeChoice {
  try {
    const v = JSON.parse(raw ?? "null");
    if (v && RANGE_PRESETS.some((p) => p.id === v.preset)) return { preset: v.preset, from: isYm(v.from) ? v.from : undefined, to: isYm(v.to) ? v.to : undefined };
  } catch {}
  return DEFAULT_RANGE;
}

/** "12 months" style count for a span, saying when its last month is still running. */
export function rangeSpan(r: MonthRange): string {
  const n = r.months.length;
  return n + (n === 1 ? " month" : " months") + (r.partial ? ", the last still running" : "");
}

// ─── Totals over a range ───

export interface IncomeHistoryMonth { month: string; source?: string; partial?: boolean; total: number; by_stream: Record<string, number> }
/** Income by stream over the range, largest first; `covered` counts the range's months the history holds. */
export function incomeIn(history: IncomeHistoryMonth[], r: MonthRange) {
  const by: Record<string, number> = {};
  let covered = 0;
  for (const m of history) {
    if (!inRange(m.month, r)) continue;
    covered++;
    for (const [k, v] of Object.entries(m.by_stream ?? {})) by[k] = (by[k] ?? 0) + (Number(v) || 0);
  }
  const streams = Object.entries(by).filter(([, v]) => Math.round(v) !== 0).map(([label, v]) => ({ label, total: Math.round(v) })).sort((a, b) => b.total - a.total);
  const total = streams.reduce((s, x) => s + x.total, 0);
  return { streams, total, covered, perMonth: covered ? total / covered : 0 };
}

export interface BooksMonth { month: string; partial?: boolean; income: number; outbound: number; net: number; expenses?: Record<string, number> }
/** The books over the range: income, expenses and net summed, and expenses by account, largest first. */
export function booksIn(history: BooksMonth[], r: MonthRange) {
  const months = history.filter((m) => inRange(m.month, r));
  const acc: Record<string, number> = {};
  for (const m of months) for (const [k, v] of Object.entries(m.expenses ?? {})) acc[k] = (acc[k] ?? 0) + (Number(v) || 0);
  const totals = months.reduce((s, m) => ({ income: s.income + m.income, outbound: s.outbound + m.outbound, net: s.net + m.net }), { income: 0, outbound: 0, net: 0 });
  const accounts = Object.entries(acc).filter(([, v]) => Math.round(v) !== 0).map(([label, v]) => ({ label, total: Math.round(v) })).sort((a, b) => b.total - a.total);
  return { months, accounts, ...totals, perMonth: months.length ? totals.outbound / months.length : 0 };
}

/** Subscription starts and ends over the range, per product and in all. */
export function movesIn(byMonth: Record<string, Record<string, { started: number; ended: number }>> | undefined, r: Pick<MonthRange, "from" | "to">, skip: (p: string) => boolean = () => false) {
  const by: Record<string, { started: number; ended: number }> = {};
  for (const [ym, prods] of Object.entries(byMonth ?? {})) {
    if (!inRange(ym, r)) continue;
    for (const [p, v] of Object.entries(prods)) {
      const s = (by[p] ??= { started: 0, ended: 0 });
      s.started += v.started; s.ended += v.ended;
    }
  }
  const total = Object.entries(by).filter(([p]) => !skip(p)).reduce((s, [, v]) => ({ started: s.started + v.started, ended: s.ended + v.ended }), { started: 0, ended: 0 });
  return { by, total };
}

/**
 * The page's headline over a range: income a month from the income history, spending a month from the books, the net
 * between them, and the spending accounts largest first. Null when either history is missing, so the headline keeps
 * its whole-year figures.
 */
export function headlineIn(income: IncomeHistoryMonth[] | null | undefined, books: BooksMonth[] | null | undefined, r: MonthRange, taxRate: number) {
  if (!income?.length || !books?.length) return null;
  const inc = incomeIn(income, r), out = booksIn(books, r);
  if (!inc.covered || !out.months.length) return null;
  const incomeMonthly = inc.perMonth, outMonthly = out.perMonth, netMonthly = incomeMonthly - outMonthly;
  return { incomeMonthly, incomeTotal: inc.total, outMonthly, outTotal: out.outbound, netMonthly, netPostMonthly: netMonthly * (1 - taxRate), accounts: out.accounts.map((a) => ({ label: a.label, monthly: a.total / out.months.length })), months: out.months };
}

/** The first month any of the given series holds a non-zero value; the "All" preset starts there. */
export function earliestMonth(...series: { month: string; value: number }[][]): string | null {
  let best: string | null = null;
  for (const s of series) for (const p of s) if (p.value !== 0 && (best === null || p.month < best)) best = p.month;
  return best;
}
