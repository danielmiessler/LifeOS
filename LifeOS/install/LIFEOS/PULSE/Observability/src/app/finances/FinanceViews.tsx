"use client";
// The views of /finances (Pulse ISA, ISC-836): the month ring and its readouts, then the Income, Expenses, Overall and
// Plan tabs, each section drawn as marks (rings, donuts, segment bars, bars, pips, capsules) in theme colours with its
// own accent, in the family /life draws. Every view takes its data as props, so tests/glow-finances.test.tsx renders
// them without a server; page.tsx is the thin reader that fetches, routes the tabs and mounts them.
// Colours are theme variables only (HALO-13): the series palette for accents and data, flare and warn for alarms, the
// ink ladder for text. Money in reads green, money out amber, the net teal (the Finances accent /life gives this page).
import { useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDownCircle,
  ArrowLeftRight,
  ArrowUpCircle,
  BookOpen,
  Briefcase,
  CircleDollarSign,
  CreditCard,
  Cpu,
  DollarSign,
  Globe,
  Home,
  Landmark,
  Layers,
  Lock,
  Mail,
  Mic,
  PieChart,
  PiggyBank,
  Receipt,
  Repeat,
  Scale,
  Scissors,
  Server,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  Trophy,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { Rectangle, Sankey, Tooltip } from "recharts";
import { FreshnessIndicator, type FreshnessData } from "@/components/FreshnessIndicator";
import SampleMark from "@/components/SampleMark";
import { useFinanceSample } from "./financeSample";
import { Panel, TabBar, type TabSpec } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { fmtDateParts } from "@/lib/time";
import { tint } from "@/app/work/workPalette";
import { OwedCard, type OwedSummaryData } from "./OwedCard";
import { incomeStats } from "./incomeStats";
import { booksIn, headlineIn, incomeIn, inRange, rangeSpan, type BooksMonth, type IncomeHistoryMonth, type MonthRange } from "./financeRange";

// ─── Types matching the /api/life/finances v2 envelope ───

export interface Section {
  heading: string;
  body: string;
}
export interface Stream {
  label: string;
  annual: number;
}

export interface ResolvedLine {
  id: string;
  name: string;
  scope: string;
  monthly_usd: number;
  annual_usd: number;
  source: "collector" | "manual" | "unconfigured";
  cadence: string;
  tags?: string[];
  notes?: string;
  collector?: string;
}

export interface TrendPoint {
  month: string;
  income: number;
  outbound: number;
  net: number;
}

export interface InsightLine {
  display: string;
  monthly_usd: number;
  annual_usd: number;
  current_monthly_usd?: number;
  lapsed?: boolean;
  observed_usd: number;
  cadence: string;
  confidence: "high" | "medium" | "low";
  scope: string;
  tags: string[];
  active_months: number;
  charge_count: number;
  last_seen: string;
  reason?: string;
}

export interface AiSummary {
  total_annualized: number;
  observed: InsightLine[];
  unattributed_buckets: InsightLine[];
  ledger_blind_spots: { vendor: string; item: string; monthly_usd: number | null }[];
}

export interface SpendInsights {
  top_bills: InsightLine[];
  top_ai_services: InsightLine[];
  top_infrastructure_services: InsightLine[];
  cut_candidates: InsightLine[];
  by_category: { category: string; annual_usd: number; merchants: number }[];
  total_annualized: number;
  ai_summary?: AiSummary;
  statement_spend: {
    generated_at: string | null;
    record_count: number;
    jsonl_path: string;
    tool: string;
  };
}

// An operator-side sponsorship report writes the sponsorships file. Bookings are not revenue: they draw beside the
// income numbers and are never summed into them.
export interface SponsorshipMonth {
  month: string;
  gross: number;
  deals: number;
  accounts: string[];
  by_product: Record<string, number>;
}
export interface SponsorshipDeal {
  close_date: string;
  account: string;
  product: string;
  quantity: number;
  unit_price: number;
  total: number;
}
export interface SponsorshipArRow {
  sponsorship: string;
  status: string;
  gross: number;
  commission: number;
  net: number;
  due_date: string;
  overdue: boolean;
}
export interface Sponsorships {
  updated: string;
  agency: string;
  commission_rate: number;
  summary: {
    latest_month: string;
    latest_month_gross: number;
    latest_month_deals: number;
    latest_month_net_est: number;
    trailing_months: number;
    trailing_gross: number;
    trailing_avg_per_month: number;
    months_missing: string[];
    first_month: string;
  };
  months: SponsorshipMonth[];
  by_product: Record<string, { gross: number; deals: number; avg_unit_price: number }>;
  top_accounts: { account: string; gross: number }[];
  latest_month_deals: SponsorshipDeal[];
  ar: {
    report_date: string;
    totals: { gross: number; commission: number; net: number; count: number };
    overdue: { count: number; gross: number; net: number };
    rows: SponsorshipArRow[];
  } | null;
}

// Reconciled spend snapshot: one number every surface shares, with the gaps it could not close shown beside it.
export interface CfoSummary {
  generated_at: string;
  totals: {
    monthly_known: number;
    annual_known: number;
    obligations_monthly: number;
    monthly_with_obligations: number;
    by_basis: Record<string, number>;
    known_count: number;
    pending_count: number;
    stale_count: number;
  };
  discrepancies: { collector: string; ledger_monthly: number; collected_monthly: number; pct: number; members: string[] }[];
  unledgered: { merchant: string; display: string; monthly_avg_usd: number; last_seen: string }[];
  unledgered_count: number;
  ai: { monthly_dollars: number; subscription_value_30d_usd: number | null; overage_month_usd: number } | null;
  delta: { compared_to: string | null; change_pct: number | null } | null;
  sources: { id: string; status: string; as_of: string | null; detail?: string }[];
  alerts: { id: string; severity: string; title: string }[];
  breakdown?: {
    buckets: { name: string; monthly_usd: number; unknown: string[]; items: { id: string; monthly_usd: number | null }[]; note?: string }[];
    monthly_total: number;
    outside_ledger_monthly: number;
  } | null;
  breakdown_not_counted_monthly?: number;
}

export interface FinancesDataV2 {
  version?: number;
  /** false when no finance source is set up on this install; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
  income?: {
    streams: Stream[];
    annual: number;
    monthly: number;
    mrr_monthly: number;
    mrr_annual: number;
    /** Every month by stream, for the date filter; null or absent before the income builder writes it. */
    history?: IncomeHistoryMonth[] | null;
  };
  sponsorships?: Sponsorships | null;
  outbound?: {
    vendors: ResolvedLine[];
    obligations: ResolvedLine[];
    other: ResolvedLine[];
    annual: number;
    monthly: number;
    vendors_annual: number;
    obligations_annual: number;
    other_annual: number;
  };
  overall?: {
    net_pre_tax_annual: number;
    net_pre_tax_monthly: number;
    net_post_tax_annual: number;
    net_post_tax_monthly: number;
    effective_tax_rate: number;
    trend: TrendPoint[];
    /** What the net subtracts a year, and whether it is the books' spend or the ledger's rate. */
    outbound_annual?: number;
    outbound_basis?: "books" | "ledger";
    /** Every month the books hold, with expenses by account, for the date filter. */
    history?: { file: string; months: BooksMonth[] } | null;
  };
  collector_status?: {
    configured_vendors: number;
    active_collectors: string[];
    jsonl_path: string;
  };
  cfo?: CfoSummary | null;
  // Owed to you (Recover.ts summary): absent when the CFO tool is not installed, null when it failed.
  recovery?: OwedSummaryData | null;
  insights?: SpendInsights;
  currency?: string;
  // v1 legacy fields (still populated)
  accounts?: Section[];
  goals?: Section[];
  expenses?: Section[];
  investments?: Section[];
  // The investments file's "accounts are closed" notice; the card labels its figures as historical when present.
  investments_closed?: { notice: string; closedOn: string | null } | null;
  taxes?: Section[];
  overview?: Section[];
  plan?: {
    present: boolean;
    flywheel: { n: number; stage: string; text: string }[];
    targets: { headers: string[]; rows: string[][] } | null;
    sections: Section[];
  };
  incomeStreams?: Stream[];
  expenseCategories?: Stream[];
  annualIncome?: number;
  annualExpenses?: number;
  monthlyIncome?: number;
  monthlyExpenses?: number;
  net?: number;
  freshness?: FreshnessData;
  freshness_per_card?: {
    income?: FreshnessData;
    outbound?: FreshnessData;
    overall?: FreshnessData;
    accounts?: FreshnessData;
    investments?: FreshnessData;
    taxes?: FreshnessData;
    plan?: FreshnessData;
    sponsorships?: FreshnessData | null;
  };
}

// ─── Formatting ───

// Deterministic symbols for the currencies LifeOS ships sample data for, checked first so the default ("USD" when
// [principal].currency is unset) resolves to the exact literal this page always used, independent of the server's
// ICU/locale environment. Any other ISO 4217 code falls through to Intl as a best-effort lookup.
// ported from public PR #1777 and public PR #1801
const CURRENCY_SYMBOL_FALLBACK: Record<string, string> = { USD: "$", JPY: "¥", EUR: "€", GBP: "£" };

function resolveCurrencySymbol(currency: string): string {
  const known = CURRENCY_SYMBOL_FALLBACK[currency.toUpperCase()];
  if (known) return known;
  try {
    const parts = new Intl.NumberFormat(undefined, { style: "currency", currency }).formatToParts(0);
    return parts.find((p) => p.type === "currency")?.value ?? currency;
  } catch {
    return currency;
  }
}

// Module-level rather than component state: fmtHero is also called from SankeyNode, a plain function recharts invokes
// directly (not a component in the tree), so it has no access to hooks or props. Defaults to "$", the literal every
// version of this page has rendered.
let currencySymbol = "$";

export function setCurrency(currency: string | undefined | null): void {
  currencySymbol = resolveCurrencySymbol(currency || "USD");
}

export function fmtHero(amount: number | null | undefined): string {
  const n = Number(amount) || 0;
  // Threshold on magnitude, not the signed value, so a negative net reads "-$2.1M" beside a sibling "$2.1M".
  // ported from public PR #1778
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return sign + currencySymbol + (abs / 1_000_000).toFixed(1) + "M";
  if (abs >= 10_000) return sign + currencySymbol + Math.round(abs / 1000) + "K";
  if (abs >= 1_000) {
    const k = abs / 1000;
    return sign + currencySymbol + (k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)) + "K";
  }
  return sign + currencySymbol + Math.round(abs).toLocaleString();
}

export function fmtExact(amount: number | null | undefined): string {
  const n = Number(amount) || 0;
  return currencySymbol + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

function fmtPct(rate: number | null | undefined): string {
  const n = Number(rate) || 0;
  return (n * 100).toFixed(1) + "%";
}

/** "2026-11" → "Nov 2026". Calendar keys carry no zone, so they anchor at noon UTC. */
export function monthLabel(ym: string): string {
  return /^\d{4}-\d{2}$/.test(ym) ? fmtDateParts(ym + "-15T12:00:00Z", { month: "short", year: "numeric" }) : ym;
}
/** "2026-11" → "Nov"; anything else passes through unchanged. */
function monthShort(ym: string): string {
  return /^\d{4}-\d{2}$/.test(ym) ? fmtDateParts(ym + "-15T12:00:00Z", { month: "short" }) : ym;
}
function shortDate(iso: string): string {
  return fmtDateParts(iso + "T12:00:00Z", { month: "short", day: "numeric" });
}
/** Days in a "YYYY-MM" month; 30 when the label is not a month. */
function monthDays(ym: string): number {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate() : 30;
}

/**
 * Text from the finance files as a reader should see it: no backticks, no file names ending in .md, and no home or
 * absolute paths (a path reads as its folder or file name). The files are written for the system as much as for the
 * reader; the page draws the words, not the plumbing.
 */
function pathName(p: string): string {
  const trimmed = p.replace(/[.,;:]+$/, "");
  const segs = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
  const last = segs[segs.length - 1] ?? "";
  if (/[{}]/.test(last)) return "the " + last.replace(/[{}]/g, "").split(",").join(", ") + " folders";
  const isFile = !trimmed.endsWith("/") && /\.[A-Za-z0-9]{1,5}$/.test(last) && !last.startsWith(".");
  const name = last.replace(/\.(?:md|ts|tsx|js|py)$/i, "");
  return isFile ? name : "the " + name + " folder";
}
const HOME_OR_ABS_PATH = /(?:~\/|\/(?:Users|opt|private|var|home)\/)[^\s\x60'")\]]*/g;
// A relative path written into a note ("Statements/Acme/", "Tools/Report.ts", "LIFEOS/MEMORY/…/note.md"): segments joined by
// slashes that end in a slash or a file extension. A web address (a dot in its first segment) and a ratio or a pair of
// words ("PDF/CSV", "gains/losses", "300/month") are left alone.
const RELATIVE_PATH = /(?<![\w/:.~])(?:[A-Za-z_][\w-]*\/)+(?:[\w{},.-]*\.(?:md|ts|tsx|js|json|jsonl|yaml|yml|py|sh)\b|(?![\w{]))/g;
// The finance notes name each other by file ("Per TAXES", "in INVESTMENTS"): read as the notes they are.
const FILE_WORD = /\b(ACCOUNTS|INVESTMENTS|TAXES|EXPENSES|GOALS|OVERVIEW)\b/g;
const noteWord = (w: string) => w.charAt(0) + w.slice(1).toLowerCase() + " notes";
/** A line that tells the reader how to change the file, not something about money. */
const EDIT_INSTRUCTION = /\b(?:edit|update|change) this (?:file|page|model)\b|\b[\w-]+\.(?:jsonl?|ya?ml)\b|\bregenerate with\b/i;

export function plainText(s: string): string {
  return s
    .replace(/\x60([^\x60\n]+)\x60/g, (_m, inner: string) => (inner.includes("/") ? pathName(inner) : inner.replace(/\.md\b/gi, "")))
    .replace(HOME_OR_ABS_PATH, (p) => pathName(p))
    .replace(RELATIVE_PATH, (p) => pathName(p).replace(/-(?!\d)|(?<!\d)-/g, " "))
    .replace(/\b([\w-]+)\.(?:md|ts|tsx|js|py)\b/g, "$1")
    .replace(/\b(prior|earlier)\s+(ACCOUNTS|INVESTMENTS|TAXES|EXPENSES|GOALS|OVERVIEW)\b/gi, (_m, when: string, w: string) => (/^[A-Z]/.test(when) ? "The " : "the ") + when.toLowerCase() + " " + noteWord(w))
    .replace(/\b(?:Per|per|in|In|See|see|also in)\s+(ACCOUNTS|INVESTMENTS|TAXES|EXPENSES|GOALS|OVERVIEW)\b/g, (m, w: string) => m.slice(0, m.length - w.length) + "the " + noteWord(w))
    .replace(FILE_WORD, (w) => noteWord(w))
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, (w) => w.toLowerCase().replace(/_/g, " "))
    .split("\n")
    .map((line) => (EDIT_INSTRUCTION.test(line) ? line.split(/(?<=[.!?])\s+/).filter((sen) => !EDIT_INSTRUCTION.test(sen) && !/^\(no rebuild\)\.?$/i.test(sen)).join(" ") : line))
    .filter((line, i, all) => !(line.trim() === "" && EDIT_INSTRUCTION.test(s.split("\n")[i] ?? "")) && !(/^\s*[-*]\s*$/.test(line) && EDIT_INSTRUCTION.test(s.split("\n")[i] ?? "")))
    .join("\n")
    .replace(/\x60/g, "");
}

/**
 * An expense line's note says how its amount is known ("statement: statement: Globex", "invoice: cfo:api+invoices (2031-10)").
 * Read the basis as words and the source tokens as the sources they name.
 */
const BASIS: Record<string, string> = {
  statement: "Read from statements",
  invoice: "Billed by invoice",
  api: "Read from the vendor's own reporting",
  manual: "Set by hand",
  unknown: "No source for the amount yet",
};
const SOURCE_WORD_OF: Record<string, string> = { api: "the vendor's reporting", invoices: "invoices", invoice: "invoices", statements: "statements", statement: "statements" };
export function plainNote(note: string): string {
  const m = /^\s*([a-z]+):\s*([\s\S]*)$/.exec(note);
  if (!m || !BASIS[m[1]!.toLowerCase()]) return plainText(note);
  const raw = m[2]!.replace(/^(?:statement:\s*)+/i, "").trim();
  // A note that names its sources ("cfo:api+invoices (2031-10)") reads as where the figure came from.
  const sources = /^cfo:([a-z+]+)\s*([\s\S]*)$/i.exec(raw);
  if (sources) return "From " + sources[1]!.split("+").map((x) => SOURCE_WORD_OF[x.toLowerCase()] ?? x).join(" and ") + (sources[2] ? " " + plainText(sources[2]) : "");
  return BASIS[m[1]!.toLowerCase()]! + (raw ? ": " + plainText(raw) : "");
}

// ─── Colour: accents and meanings ───

/** Money in, money out and what is left. */
export const IN = SERIES[2];
export const OUT = SERIES[3];
export const NET = SERIES[5];
/** Each section's accent (series 0 is the body-text tone and 6 reads as an alarm, so neither marks a section). */
export const ACCENT = {
  month: SERIES[5],
  income: SERIES[2],
  owed: SERIES[4],
  sponsorship: SERIES[1],
  breakdown: SERIES[3],
  reconciled: SERIES[1],
  expenses: SERIES[3],
  vendors: SERIES[3],
  obligations: SERIES[4],
  other: SERIES[7],
  categories: SERIES[5],
  bills: SERIES[3],
  ai: SERIES[4],
  infrastructure: SERIES[1],
  cut: "var(--warn)",
  net: SERIES[5],
  trend: SERIES[2],
  flow: SERIES[5],
  accounts: SERIES[1],
  investments: SERIES[4],
  goals: SERIES[2],
  taxes: SERIES[3],
  about: SERIES[5],
  flywheel: SERIES[4],
  targets: SERIES[2],
  plan: SERIES[7],
} as const;
const CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export const cycle = (i: number) => CYCLE[((i % CYCLE.length) + CYCLE.length) % CYCLE.length]!;

const CAPTION = "font-sans text-[12.5px] font-semibold text-pewter";
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// ─── Marks ───

/** A coloured section: one glass card with an accent line along its top and a faint wash of the accent. */
export function Region({ name, accent, children, className, column = false }: { name: string; accent: string; children: ReactNode; className?: string; column?: boolean }) {
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className={"h-full relative overflow-hidden" + (column ? " flex flex-col" : "")}
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {children}
      </Panel>
    </section>
  );
}

/** A section's heading row: the icon in a chip of the accent, the title, a mono meta, actions at the right. */
export function RegionHead({ icon: Icon, title, accent, meta, actions }: { icon: LucideIcon; title: ReactNode; accent: string; meta?: ReactNode; actions?: ReactNode }) {
  // A card drawn from the shipped sample says so in its own header (Pulse ISA F67); the page's action stands once above.
  const sample = useFinanceSample();
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 mb-3 min-w-0">
      <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
        <Icon className="w-4 h-4" strokeWidth={1.8} />
      </span>
      <h2 className="font-sans text-[17px] leading-[22px] font-bold text-halo min-w-0 flex-auto">{title}</h2>
      {sample && <SampleMark sample={sample} compact />}
      {meta && <span className={"font-mono text-[12px] text-pewter" + (actions ? "" : " ml-auto")}>{meta}</span>}
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2 min-w-0">{actions}</div>}
    </div>
  );
}

/** A card's freshness pill, which vouches for the reader's own data; a sampled card has none, its header says Sample. */
function CardFreshness({ freshness }: { freshness?: FreshnessData | null }) {
  const sample = useFinanceSample();
  return sample ? null : <FreshnessIndicator freshness={freshness ?? undefined} />;
}

/** A capsule in a colour: the word in the colour on a faint wash of it. */
export function Capsule({ color, children, title, wrap = false }: { color: string; children: ReactNode; title?: string; wrap?: boolean }) {
  return (
    <span
      title={title}
      data-capsule
      className={"inline-flex items-center gap-1.5 px-2 py-px text-[12px] font-semibold leading-[18px] " + (wrap ? "rounded-[9px] max-w-full min-w-0 [overflow-wrap:anywhere]" : "whitespace-nowrap shrink-0 rounded-full")}
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

export interface Part { key: string; label: string; value: number; color: string }

/** A whole as one bar of segments, each in its colour and as wide as its share. */
export function SegmentBar({ parts, label, name, height = 10 }: { parts: Part[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-px w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label} style={{ width: (p.value / Math.max(1, total)) * 100 + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** The legend under a segment bar or donut: a swatch, the name, the figure. */
function Legend({ parts, fmt, className }: { parts: Part[]; fmt: (v: number) => string; className?: string }) {
  return (
    <ul className={"flex flex-wrap gap-x-4 gap-y-1 min-w-0 " + (className ?? "")} data-sensitive>
      {parts.map((p) => (
        <li key={p.key} className="text-[12.5px] min-w-0 whitespace-nowrap">
          <span aria-hidden className="inline-block w-2 h-2 rounded-[2px] mr-1.5" style={{ background: p.color }} />
          <span className="text-ash font-semibold">{p.label}</span>{" "}
          <span className="font-mono text-[12px] text-bone whitespace-nowrap">{fmt(p.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** A 0–100 share as a ring in a colour, the number inside. */
export function Ring({ pct, color, size = 60, label, display }: { pct: number | null; color: string; size?: number; label: string; display?: ReactNode }) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const frac = pct === null ? 0 : clamp01(pct / 100);
  return (
    <svg data-ring={pct === null ? "none" : Math.round(pct)} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 20)} strokeWidth={4} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={4} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 4.5} textAnchor="middle" fontSize={size >= 56 ? 14 : 12} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {display ?? (pct === null ? "–" : Math.round(pct) + "%")}
      </text>
    </svg>
  );
}

/** A ring with its words under it. */
function RingStat({ pct, color, label, sub, display }: { pct: number | null; color: string; label: string; sub?: string; display?: string }) {
  return (
    <div className="flex items-center gap-2.5 min-w-0" data-ring-stat={label}>
      <Ring pct={pct} color={color} label={label + (sub ? ", " + sub : "")} display={display} />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[13px] font-semibold text-bone">{label}</div>
        {sub && <div className="font-mono text-[12px] text-pewter" data-sensitive>{sub}</div>}
      </div>
    </div>
  );
}

const arcPoint = (cx: number, cy: number, r: number, deg: number): [number, number] => [
  cx + r * Math.sin((deg * Math.PI) / 180),
  cy - r * Math.cos((deg * Math.PI) / 180),
];
const arcPath = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = arcPoint(cx, cy, r, a0);
  const [x1, y1] = arcPoint(cx, cy, r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

/** A whole as a ring of arcs, each in its colour and as long as its share, a figure in the middle. */
export function Donut({ name, parts, size = 120, centre, sub, label }: { name: string; parts: Part[]; size?: number; centre: ReactNode; sub?: string; label: string }) {
  const c = size / 2, r = size / 2 - 10;
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((s, p) => s + p.value, 0);
  const gap = shown.length > 1 ? 2.5 : 0;
  let at = 0;
  return (
    <svg data-donut={name} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={c} cy={c} r={r} fill="none" stroke="var(--lead)" strokeWidth={13} />
      {total > 0 && shown.map((p) => {
        const span = (p.value / total) * 360;
        const a0 = at + gap / 2, a1 = at + span - gap / 2;
        at += span;
        if (a1 - a0 >= 359.5) return <circle key={p.key} data-arc={p.key} cx={c} cy={c} r={r} fill="none" stroke={p.color} strokeWidth={13} />;
        return <path key={p.key} data-arc={p.key} d={arcPath(c, c, r, a0, Math.max(a0 + 0.8, a1))} fill="none" stroke={p.color} strokeWidth={13}><title>{p.label}</title></path>;
      })}
      <text x={c} y={sub ? c + 3 : c + 6} textAnchor="middle" fontSize={size >= 110 ? 20 : 16} fontWeight={300} fill="var(--halo)" data-sensitive>{centre}</text>
      {sub && <text x={c} y={c + 19} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">{sub}</text>}
    </svg>
  );
}

/** A share of a whole as a rounded bar on the lead track. */
function ShareBar({ frac, color, name }: { frac: number; color: string; name?: string }) {
  return (
    <div data-share-bar={name} className="h-[5px] rounded-full w-full min-w-[24px]" style={{ background: "var(--lead)" }} aria-hidden>
      <div className="h-full rounded-full" style={{ width: clamp01(frac) * 100 + "%", background: color, boxShadow: "0 0 6px " + tint(color, 40) }} />
    </div>
  );
}

/** A readout: its label over its value, the value in a colour on a wash of it. */
export function Tile({ k, v, c, sub, sensitive = true }: { k: string; v: ReactNode; c: string; sub?: ReactNode; sensitive?: boolean }) {
  return (
    <div data-tile={k} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="text-[12.5px] font-semibold text-ash leading-tight">{k}</div>
      <div className="font-sans font-light text-[24px] sm:text-[26px] leading-tight tabular-nums whitespace-nowrap" style={{ color: c }} data-sensitive={sensitive || undefined}>{v}</div>
      {sub && <div className="font-mono text-[12px] text-pewter" data-sensitive={sensitive || undefined}>{sub}</div>}
    </div>
  );
}

/** One count as a row of pips: the bad ones first in flare, the rest in the colour. */
function Pips({ total, bad, color, label, name }: { total: number; bad: number; color: string; label: string; name: string }) {
  const n = Math.max(0, Math.min(60, Math.floor(total)));
  return (
    <div data-pips={name} role="img" aria-label={label} title={label} className="flex flex-wrap gap-[3px]">
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className="w-[9px] h-[14px] rounded-[2px]" style={{ background: i < bad ? "var(--flare)" : tint(color, 70) }} />
      ))}
    </div>
  );
}

/** A long list drawn as its first rows, the rest behind one button. */
function Fold<T>({ items, first, render, noun, name, className }: { items: T[]; first: number; render: (item: T, i: number) => ReactNode; noun: string; name: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const shown = open ? items : items.slice(0, first);
  return (
    <>
      <div className={className}>{shown.map(render)}</div>
      {items.length > first && (
        <button type="button" data-fold={name} aria-expanded={open} onClick={() => setOpen(!open)}
          className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)]">
          {open ? "Show the first " + first : "Show all " + items.length + " " + noun}
        </button>
      )}
    </>
  );
}

/** A section with nothing to draw, said in plain words. */
export function QuietState({ name, accent, icon, title, words }: { name: string; accent: string; icon: LucideIcon; title: string; words: string }) {
  return (
    <Region name={name} accent={accent}>
      <RegionHead icon={icon} title={title} accent={accent} />
      <p data-quiet={name} className="text-[14px] text-ash max-w-[68ch]">{words}</p>
    </Region>
  );
}

/** The finances feed failed: which feed, when it was asked, what still shows, in plain words. Never the raw output. */
export function FinancesFailed({ status, checkedAt }: { status: number | null; checkedAt: string }) {
  const c = "var(--warn)";
  const why = status === null ? "Pulse could not reach its own server." : status === 404 ? "Pulse has no finances data to serve." : status >= 500 ? "The Pulse server hit a problem reading the finance files." : "The Pulse server turned the request away.";
  return (
    <div data-feed-failed="finances" role="status" className="flex flex-col gap-1.5 rounded-md px-4 py-3 min-w-0"
      style={{ background: "linear-gradient(90deg, " + tint(c, 10) + ", " + tint(c, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: c }} />
        <span className="text-[15px] font-semibold text-bone">The finances feed could not be read</span>
        <span className="font-mono text-[12px] text-pewter">checked {checkedAt}</span>
      </div>
      <p className="text-[14px] text-ash">{why} Income, expenses and the month ring draw again as soon as it answers; reloading the page asks again.</p>
    </div>
  );
}

// ─── The month ring ───
// Twelve months of the books around one halo, the newest month under the hand at twelve o'clock. Money in rises
// outside the ring in green, money out sinks inside it in amber; each band's thickness is that month's real figure
// from overall.trend. The centre reads the net.

function MonthRing({ trend, net, netLabel }: { trend: TrendPoint[]; net: number; netLabel: string }) {
  const C = 230;
  const R = 150;
  const BAND = 20;
  const months = trend.slice(-12);
  const n = months.length;
  const step = 360 / 12;
  const max = Math.max(1, ...months.map((m) => Math.max(m.income, m.outbound)));
  const last = months[n - 1];
  return (
    <svg viewBox="0 0 460 460" data-month-ring={n} className="w-full max-w-[420px] mx-auto block overflow-visible" role="img"
      aria-label={"Twelve months of income outside the ring and expenses inside it; " + netLabel + " " + fmtHero(net)}>
      <circle cx={C} cy={C} r={R + 4 + BAND + 4} fill={tint(NET, 4)} />
      <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeWidth={2}
        style={{ filter: "drop-shadow(0 0 6px " + tint(NET, 45) + ")" }} />
      {Array.from({ length: 12 }, (_, i) => {
        const phi = -step / 2 - i * step;
        const [a, b] = [arcPoint(C, C, R - 5, phi), arcPoint(C, C, R + 5, phi)];
        return <line key={i} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--ash)" strokeOpacity={0.4} strokeWidth={1} />;
      })}
      {/* the scale outside the bands: a major tick at each month's start, a half tick on the 15th, quarter ticks on
          the 8th and 22nd (days of that month, so each tick is a real date) */}
      {months.map((m, i) => {
        const start = (i - (n - 1)) * step - step / 2;
        const days = monthDays(m.month);
        const at = (d: number) => start + ((d - 1) / days) * step;
        const ticks: { phi: number; r1: number; cls: "t6" | "th" | "tq" }[] = [
          { phi: start, r1: R + BAND + 16, cls: "t6" },
          { phi: at(8), r1: R + BAND + 9, cls: "tq" },
          { phi: at(15), r1: R + BAND + 12, cls: "th" },
          { phi: at(22), r1: R + BAND + 9, cls: "tq" },
        ];
        return (
          <g key={"scale-" + m.month + "-" + i}>
            {ticks.map((t) => {
              const [a, b] = [arcPoint(C, C, R + BAND + 6, t.phi), arcPoint(C, C, t.r1, t.phi)];
              return (
                <line key={t.phi} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
                  stroke={t.cls === "t6" ? "var(--halo)" : "var(--ash)"}
                  strokeOpacity={t.cls === "t6" ? 1 : t.cls === "th" ? 0.62 : 0.34}
                  strokeWidth={t.cls === "t6" ? 2 : t.cls === "th" ? 1.3 : 1} />
              );
            })}
          </g>
        );
      })}
      {months.map((m, i) => {
        const phi = (i - (n - 1)) * step;
        const a0 = phi - step * 0.36;
        const a1 = phi + step * 0.36;
        const now = i === n - 1;
        const wIn = Math.max(1, (m.income / max) * BAND);
        const wOut = Math.max(1, (m.outbound / max) * BAND);
        const [lx, ly] = arcPoint(C, C, R + BAND + 30, phi);
        const sin = Math.sin((phi * Math.PI) / 180);
        const anchor = Math.abs(sin) < 0.2 ? "middle" : sin > 0 ? "start" : "end";
        return (
          <g key={m.month + "-" + i} data-ring-month={m.month}>
            <title>{monthLabel(m.month) + ": in " + fmtHero(m.income) + ", out " + fmtHero(m.outbound) + ", net " + fmtHero(m.net)}</title>
            {m.income > 0 && (
              <path d={arcPath(C, C, R + 4 + wIn / 2, a0, a1)} fill="none" stroke={IN} strokeOpacity={now ? 1 : 0.55} strokeWidth={wIn}
                style={now ? { filter: "drop-shadow(0 0 5px " + tint(IN, 60) + ")" } : undefined} />
            )}
            {m.outbound > 0 && (
              <path d={arcPath(C, C, R - 4 - wOut / 2, a0, a1)} fill="none" stroke={OUT} strokeOpacity={now ? 1 : 0.55} strokeWidth={wOut}
                style={now ? { filter: "drop-shadow(0 0 5px " + tint(OUT, 60) + ")" } : undefined} />
            )}
            {!now && (
              <text x={lx} y={ly} textAnchor={anchor} dominantBaseline="central" className="font-mono" fontSize={12} fill={m.net < 0 ? "var(--warn)" : "var(--pewter)"}>{monthShort(m.month)}</text>
            )}
          </g>
        );
      })}
      {n === 12 && (() => {
        const [a, b] = [arcPoint(C, C, R - 30, step / 2), arcPoint(C, C, R + 30, step / 2)];
        return <line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--slate)" strokeWidth={1} />;
      })()}
      <line x1={C} y1={C - R - BAND - 30} x2={C} y2={C - R + 40} stroke="var(--hand)" strokeWidth={2.6} />
      <circle cx={C} cy={C - R + 40} r={4} fill="var(--hand)" />
      {last && (
        <text x={C} y={C - R - BAND - 38} textAnchor="middle" className="font-mono" fontSize={13} fill="var(--hand)">{monthLabel(last.month)}</text>
      )}
      <text x={C} y={C - 34} textAnchor="middle" className="font-sans" fontSize={13} fontWeight={600} fill="var(--ash)">{netLabel}</text>
      <text x={C} y={C + 12} textAnchor="middle" className="font-sans" fontSize={46} fontWeight={300} fill={net < 0 ? "var(--warn)" : NET} data-sensitive>{fmtHero(net)}</text>
      {last && (
        <text x={C} y={C + 42} textAnchor="middle" className="font-mono" fontSize={12.5} fill="var(--pewter)" data-sensitive>
          {monthShort(last.month)}: <tspan fill={IN}>in {fmtHero(last.income)}</tspan> · <tspan fill={OUT}>out {fmtHero(last.outbound)}</tspan>
        </text>
      )}
      <text x={C} y={C + 64} textAnchor="middle" className="font-sans" fontSize={12} fontWeight={600} fill="var(--pewter)">
        <tspan fill={IN}>in</tspan> outside the ring · <tspan fill={OUT}>out</tspan> inside
      </text>
    </svg>
  );
}

/** Net by month: a bar up in the net colour, or down in warn when the month spent more than it took in. */
function NetBars({ trend, name, height = 96 }: { trend: TrendPoint[]; name: string; height?: number }) {
  if (trend.length === 0) return null;
  // The zero line sits where the biggest gain and the biggest loss split the height, so a year with one bad month
  // spends its height on the good ones.
  const up = Math.max(0, ...trend.map((t) => t.net));
  const down = Math.max(0, ...trend.map((t) => -t.net));
  const span = Math.max(1, up + down);
  const half = Math.round(height * (down === 0 ? 1 : up === 0 ? 0 : Math.max(0.25, Math.min(0.8, up / span))));
  const scale = (v: number) => Math.max(2, (Math.abs(v) / span) * (height - 6));
  return (
    <div data-net-bars={name} data-months={trend.length} className="min-w-0" data-sensitive>
      <div className="relative flex items-stretch gap-[3px] sm:gap-1.5" style={{ height }} role="img" aria-label={"Net by month, the last " + trend.length + " months"}>
        <span aria-hidden className="absolute left-0 right-0 h-px" style={{ top: half, background: "var(--line-2)" }} />
        {trend.map((t, i) => {
          const h = Math.min(scale(t.net), t.net < 0 ? height - half : half);
          const neg = t.net < 0;
          const now = i === trend.length - 1;
          const c = neg ? "var(--warn)" : NET;
          return (
            <span key={t.month + i} className="relative flex-1 min-w-[4px]" title={monthLabel(t.month) + " net " + fmtHero(t.net) + " (in " + fmtHero(t.income) + " · out " + fmtHero(t.outbound) + ")"}>
              <span className="absolute left-0 right-0 rounded-[2px]" style={neg ? { top: half, height: h, background: c } : { bottom: height - half, height: h, background: c, opacity: now ? 1 : 0.78, boxShadow: now ? "0 0 8px " + tint(c, 60) : undefined }} />
            </span>
          );
        })}
      </div>
      <div className="flex gap-[3px] sm:gap-1.5 mt-1">
        {trend.map((t, i) => (
          <span key={t.month + i} className={"flex-1 min-w-0 text-center font-mono text-[12px] text-pewter whitespace-nowrap " + ((trend.length - 1 - i) % 2 === 1 ? "invisible sm:visible" : "")}>{monthShort(t.month)}</span>
        ))}
      </div>
    </div>
  );
}

/** The header's line of figures: in, out, net and overdue, each with its colour. */
export function FinancesHeaderStats({ data, range = null }: { data: FinancesDataV2; range?: MonthRange | null }) {
  const stats: Array<{ k: string; v: string; c: string }> = [];
  const h = range ? headlineIn(data.income?.history, data.overall?.history?.months, range, data.overall?.effective_tax_rate ?? 0) : null;
  const outMonthly = h ? h.outMonthly : data.overall?.outbound_annual !== undefined ? data.overall.outbound_annual / 12 : data.outbound?.monthly;
  const netMonthly = h ? h.netMonthly : data.overall?.net_pre_tax_monthly;
  if (data.income) stats.push({ k: "in", v: fmtHero(h ? h.incomeMonthly : data.income.monthly) + "/mo", c: IN });
  if (outMonthly !== undefined) stats.push({ k: "out", v: fmtHero(outMonthly) + "/mo", c: OUT });
  if (netMonthly !== undefined) stats.push({ k: "net", v: fmtHero(netMonthly) + "/mo", c: netMonthly < 0 ? "var(--warn)" : NET });
  if (data.income) stats.push({ k: "MRR", v: fmtHero(data.income.mrr_monthly), c: ACCENT.sponsorship });
  const ar = data.sponsorships?.ar;
  if (ar) stats.push({ k: "overdue", v: String(ar.overdue.count), c: ar.overdue.count > 0 ? "var(--flare)" : IN });
  if (stats.length === 0) return null;
  return (
    <div data-header-stats={stats.length} className="hidden md:flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px]" data-sensitive>
      {stats.map((s) => (
        <span key={s.k} data-header-stat={s.k} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: s.c, boxShadow: "0 0 6px " + tint(s.c, 60) }} />
          <span className="text-pewter">{s.k}</span>
          <span className="text-halo font-semibold">{s.v}</span>
        </span>
      ))}
    </div>
  );
}

const pctOf = (part: number, whole: number): number | null => (whole > 0 ? (part / whole) * 100 : null);

/** The page's first answer: the ring, and beside it the month's readouts, what is kept, where a month goes, the net by month. */
export function FinancesHero({ data, range = null }: { data: FinancesDataV2; range?: MonthRange | null }) {
  const overall = data.overall;
  const income = data.income;
  const outbound = data.outbound;
  const ar = data.sponsorships?.ar ?? null;
  if (!overall && !income && !outbound) return null;
  const hasRing = !!overall && overall.trend.length > 0;
  // Over the date filter when both histories exist: income a month, the books' spend a month, and the net between.
  const tax = overall?.effective_tax_rate ?? 0;
  const h = range ? headlineIn(income?.history, overall?.history?.months, range, tax) : null;
  const inMonthly = h ? h.incomeMonthly : income?.monthly ?? 0;
  const outMonthly = h ? h.outMonthly : overall?.outbound_annual !== undefined ? overall.outbound_annual / 12 : outbound?.monthly ?? 0;
  const netPre = h ? h.netMonthly : overall?.net_pre_tax_monthly ?? 0;
  const netPost = h ? h.netPostMonthly : overall?.net_post_tax_monthly ?? 0;
  const span = h && range ? range.label : null;
  // Where a month goes: the books' biggest accounts when there is a range, else the ledger's three groups.
  const TOPN = 5;
  const monthParts: Part[] = h ? [
    ...h.accounts.slice(0, TOPN).map((a, i) => ({ key: a.label, label: a.label, value: Math.max(0, a.monthly), color: cycle(i + 2) })),
    ...(h.accounts.length > TOPN ? [{ key: "rest", label: "Everything else", value: Math.max(0, h.accounts.slice(TOPN).reduce((s, a) => s + a.monthly, 0)), color: ACCENT.other }] : []),
    ...(netPre > 0 ? [{ key: "net", label: "Kept", value: netPre, color: NET }] : []),
  ] : outbound ? [
    { key: "vendors", label: "Vendors", value: outbound.vendors_annual / 12, color: ACCENT.vendors },
    { key: "obligations", label: "Obligations", value: outbound.obligations_annual / 12, color: ACCENT.obligations },
    { key: "other", label: "Other", value: outbound.other_annual / 12, color: ACCENT.other },
    ...(overall && overall.net_pre_tax_monthly > 0 ? [{ key: "net", label: "Kept", value: overall.net_pre_tax_monthly, color: NET }] : []),
  ] : [];
  const keptPre = income && overall ? pctOf(netPre, inMonthly) : null;
  const keptPost = income && overall ? pctOf(netPost, inMonthly) : null;
  const recurring = income ? pctOf(income.mrr_monthly, inMonthly) : null;
  const netTrend = h ? h.months.map((m) => ({ month: m.month, income: m.income, outbound: m.outbound, net: m.net })) : overall?.trend.slice(-12) ?? [];
  const sample = useFinanceSample();
  // The readouts fill their row at every width: as many columns as tiles from xl up, and below it an odd last tile
  // spans the pair, so no half-width tile stands alone and no empty slot sits at the row's end.
  const tiles = [!!income, !!(outbound || h), !!overall, !!ar].filter(Boolean).length;
  const tileCols = tiles >= 4 ? "xl:grid-cols-4" : tiles === 3 ? "xl:grid-cols-3" : "xl:grid-cols-2";
  return (
    <Region name="month" accent={ACCENT.month}>
      {sample && (
        <div className="absolute top-3 left-4 z-[1]" data-hero-sample>
          <SampleMark sample={sample} compact />
        </div>
      )}
      <div className={"grid gap-x-10 gap-y-6 items-center min-w-0 " + (hasRing ? "lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]" : "")} aria-label="Net this month">
        {hasRing && overall && (
          <div className="min-w-0" data-sensitive>
            <MonthRing trend={overall.trend} net={netPre} netLabel="Net a month, before tax" />
          </div>
        )}
        <div className="flex flex-col gap-5 min-w-0">
          <div className={"grid grid-cols-2 gap-3 min-w-0 [&>*:last-child:nth-child(odd)]:col-span-2 xl:[&>*:last-child:nth-child(odd)]:col-span-1 " + tileCols}>
            {income && <Tile k="Monthly income" v={fmtHero(inMonthly)} c={IN} sub={h ? fmtHero(h.incomeTotal) + " in all" : fmtHero(income.annual) + " a year"} />}
            {(outbound || h) && <Tile k="Monthly expenses" v={fmtHero(outMonthly)} c={OUT} sub={h ? fmtHero(h.outTotal) + (sample ? " in all" : " in all, from the books") : fmtHero(outMonthly * 12) + " a year"} />}
            {overall && <Tile k="Post-tax net a month" v={fmtHero(netPost)} c={netPost < 0 ? "var(--warn)" : NET} sub={"tax " + fmtPct(overall.effective_tax_rate)} />}
            {ar && <Tile k="Overdue receivables" v={String(ar.overdue.count)} c={ar.overdue.count > 0 ? "var(--flare)" : IN} sub={fmtHero(ar.overdue.net) + " net"} />}
          </div>
          {(keptPre !== null || recurring !== null) && (
            <div data-hero-rings className="grid grid-cols-2 xl:grid-cols-4 gap-x-4 gap-y-3 min-w-0">
              {keptPre !== null && <RingStat pct={keptPre} color={keptPre < 0 ? "var(--warn)" : NET} label="Kept before tax" sub={fmtHero(netPre) + "/mo"} display={Math.round(keptPre) + "%"} />}
              {keptPost !== null && <RingStat pct={keptPost} color={keptPost < 0 ? "var(--warn)" : NET} label="Kept after tax" sub={fmtHero(netPost) + "/mo"} display={Math.round(keptPost) + "%"} />}
              {overall && <RingStat pct={overall.effective_tax_rate * 100} color={ACCENT.taxes} label="Effective tax" sub={fmtPct(overall.effective_tax_rate)} />}
              {recurring !== null && income && <RingStat pct={recurring} color={ACCENT.sponsorship} label="Recurring share" sub={fmtHero(income.mrr_monthly) + " MRR"} display={Math.round(recurring) + "%"} />}
            </div>
          )}
          {monthParts.length > 0 && (
            <div className="min-w-0">
              <div className={CAPTION + " mb-1.5"}>Where a month&apos;s money goes{span ? ", averaged over " + span : ""}</div>
              <SegmentBar name="month" parts={monthParts} label={"A month: " + monthParts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} height={12} />
              <Legend parts={monthParts} fmt={(v) => fmtHero(v) + "/mo"} className="mt-2" />
            </div>
          )}
          {overall && netTrend.length > 1 && (
            <div className="min-w-0">
              <div className={CAPTION + " mb-1.5 flex flex-wrap justify-between gap-x-3"}>
                <span>Net by month</span>
                <span className="font-mono font-normal text-[12px]">{netTrend.filter((t) => t.net < 0).length} of {netTrend.length} months spent more than came in</span>
              </div>
              <NetBars trend={netTrend} name="hero" height={84} />
            </div>
          )}
        </div>
      </div>
    </Region>
  );
}

// ─── Income ───

const INCOME_ICON: Record<string, LucideIcon> = {
  newsletter: Mail,
  podcast: Mic,
  sponsor: Mail,
  membership: Users,
  subscription: Users,
  course: BookOpen,
  speaking: Mic,
  consulting: Briefcase,
  product: Globe,
  invoice: Receipt,
  social: Globe,
};

const OUTBOUND_ICON: Record<string, LucideIcon> = {
  aws: Server,
  cloudflare: Server,
  anthropic: Cpu,
  openai: Cpu,
  mortgage: Home,
  property_tax: Home,
  home_insurance: Home,
  lease: TrendingDown,
  auto_insurance: TrendingDown,
  mobile_phone: Receipt,
  home_internet: Receipt,
};

function pickIcon(key: string, table: Record<string, LucideIcon>, fallback: LucideIcon): LucideIcon {
  const lower = key.toLowerCase();
  for (const k of Object.keys(table)) {
    if (lower.includes(k) || k.includes(lower)) return table[k]!;
  }
  return fallback;
}

/** Total annual income, its readouts, and every stream as a share of it. */
/** Income by month from the books: a bar per month in the income colour, the newest lit, the average dashed. */
function IncomeMonths({ trend, all = false }: { trend: TrendPoint[]; all?: boolean }) {
  const months = all ? trend : trend.slice(-12);
  // Past fourteen bars, only each January (and the first bar) keeps its label, so the axis stays readable.
  const showLabel = (m: TrendPoint, i: number) => months.length <= 14 ? true : i === 0 || m.month.endsWith("-01");
  if (months.length < 2) return null;
  const H = 88;
  const { avg, best, scale: max, empty } = incomeStats(months.map((m) => m.income));
  return (
    <div data-income-months={months.length} className="mt-auto pt-5 min-w-0" data-sensitive>
      <div className={CAPTION + " mb-1.5 flex flex-wrap justify-between gap-x-3"}>
        <span>Income by month</span>
        <span className="font-mono font-normal text-[12px]">{empty ? "nothing booked yet" : `average ${fmtHero(avg)} · best ${fmtHero(best)}`}</span>
      </div>
      <div className="relative flex items-end gap-[3px] sm:gap-1.5 border-b border-line-2" style={{ height: H }} role="img"
        aria-label={"Income by month: " + months.map((m) => monthShort(m.month) + " " + fmtHero(m.income)).join(", ")}>
        <span aria-hidden className="absolute left-0 right-0 border-t border-dashed" style={{ bottom: (avg / max) * H, borderColor: tint(IN, 60) }} />
        {months.map((m, i) => (
          <span key={m.month} className="flex-1 min-w-[4px] rounded-t-[2px]" title={monthLabel(m.month) + ": " + fmtHero(m.income)}
            style={{ height: Math.max(2, (m.income / max) * H), background: i === months.length - 1 ? IN : tint(IN, 55), boxShadow: i === months.length - 1 ? "0 0 8px " + tint(IN, 55) : undefined }} />
        ))}
      </div>
      <div className="flex gap-[3px] sm:gap-1.5 mt-1">
        {months.map((m, i) => (
          <span key={m.month} className={"flex-1 min-w-0 text-center font-mono text-[12px] text-pewter whitespace-nowrap " + (months.length > 14 ? (showLabel(m, i) ? "overflow-visible" : "invisible") : (months.length - 1 - i) % 2 === 1 ? "invisible sm:visible" : "")}>{months.length > 14 ? monthShort(m.month) + " '" + m.month.slice(2, 4) : monthShort(m.month)}</span>
        ))}
      </div>
    </div>
  );
}

/** Income over the page's date filter: the range's total, its monthly average, its streams and its months. */
export interface IncomePeriod { label: string; span: string; total: number; perMonth: number; covered: number; streams: { label: string; total: number }[]; bars: TrendPoint[] }

export function IncomePanel({ data, freshness, trend = [], period = null }: { data: NonNullable<FinancesDataV2["income"]>; freshness?: FreshnessData; trend?: TrendPoint[]; period?: IncomePeriod | null }) {
  const streams = period ? period.streams.map((s) => ({ label: s.label, annual: s.total })) : [...data.streams].sort((a, b) => b.annual - a.annual);
  const total = streams.reduce((s, x) => s + Math.max(0, x.annual), 0);
  const parts: Part[] = streams.map((s, i) => ({ key: s.label, label: s.label, value: Math.max(0, s.annual), color: cycle(i) }));
  const perMonth = period ? period.perMonth : data.monthly;
  const recurring = pctOf(data.mrr_monthly, perMonth);
  // A stream's monthly figure: its range total over the months the range covers, or a twelfth of the year.
  const monthsOf = period ? Math.max(1, period.covered) : 12;
  return (
    <Region name="income" accent={ACCENT.income} column>
      <RegionHead icon={ArrowUpCircle} title={period ? "Income, " + period.label : "Total Annual Income"} accent={ACCENT.income} meta={period?.span} actions={<CardFreshness freshness={freshness} />} />
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="font-sans font-light text-[44px] leading-none tracking-[-0.01em]" style={{ color: IN }} data-sensitive="strong" data-income-total={period ? Math.round(period.total) : undefined}>{fmtHero(period ? period.total : data.annual)}</span>
        <span className="font-mono text-[13px] text-ash" data-sensitive>{fmtHero(perMonth)}/mo{period ? " average" : ""}</span>
      </div>
      <span className={CAPTION + " mt-2 flex items-center gap-1"}>
        <Lock className="inline w-3 h-3 mr-1" /> Private. Observer mode shows example figures in their place.
      </span>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
        <Tile k="Monthly Recurring" v={fmtHero(data.mrr_monthly)} c={ACCENT.sponsorship} />
        <Tile k="MRR Annualized" v={fmtHero(data.mrr_annual)} c={ACCENT.sponsorship} />
        <Tile k="Streams" v={String(data.streams.length)} c={ACCENT.owed} sensitive={false} />
        <Tile k={period ? "Average a month" : "Monthly Income"} v={fmtHero(perMonth)} c={IN} />
      </div>
      {streams.length > 0 && (
        <div data-region-part="streams" className="mt-5 min-w-0 flex flex-col">
          <div className="flex items-center gap-2 mb-2 min-w-0">
            <TrendingUp className="w-4 h-4 text-pewter shrink-0" strokeWidth={1.6} />
            <h3 className="text-[15px] font-bold text-halo">Income Streams</h3>
            <span className="ml-auto font-mono text-[12px] text-pewter">{streams.length}</span>
          </div>
          <div className="flex flex-col sm:flex-row gap-x-6 gap-y-4 items-center sm:items-start min-w-0">
            <div className="flex flex-col items-center gap-2 shrink-0">
              <Donut name="streams" parts={parts} size={148} centre={fmtHero(total)} sub={period ? "in range" : "a year"}
                label={"Income by stream: " + parts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} />
              {recurring !== null && (
                <span className="font-mono text-[12px] text-pewter whitespace-nowrap" data-sensitive>
                  <span style={{ color: ACCENT.sponsorship }}>{Math.round(recurring)}%</span> recurring
                </span>
              )}
            </div>
            <ul className="flex flex-col gap-2 min-w-0 flex-1 w-full" data-sensitive>
              {streams.map((s, i) => {
                const Icon = pickIcon(s.label, INCOME_ICON, Wallet);
                return (
                  <li key={s.label} data-stream={s.label} className="min-w-0">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <Icon className="w-3.5 h-3.5 shrink-0 self-center" strokeWidth={1.8} style={{ color: cycle(i) }} />
                      <span className="text-[14px] font-semibold text-bone min-w-0 flex-1">{s.label}</span>
                      <span className="font-mono text-[13px] whitespace-nowrap" style={{ color: cycle(i) }}>{fmtHero(s.annual)}{!period && <span className="text-pewter text-[12px]"> /yr</span>}</span>
                      <span className="font-mono text-[12px] text-ash whitespace-nowrap w-[72px] text-right">{fmtHero(s.annual / monthsOf)}/mo</span>
                    </div>
                    <div className="mt-1 pl-[22px]"><ShareBar frac={total > 0 ? s.annual / total : 0} color={cycle(i)} /></div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
      <IncomeMonths trend={period ? period.bars : trend} all={!!period} />
    </Region>
  );
}

/** Monthly bookings as bars in the accent, the newest lit, the trailing average as a dashed rule. */
function BookingBars({ months, avg, accent }: { months: SponsorshipMonth[]; avg: number; accent: string }) {
  if (months.length === 0) return null;
  const H = 128;
  const max = Math.max(1, avg, ...months.map((m) => m.gross));
  const last = months.length - 1;
  return (
    <div data-booking-bars={months.length} className="min-w-0" data-sensitive>
      <div className="relative flex items-end gap-1.5 sm:gap-3 border-b border-line-2 pt-5" style={{ height: H + 22 }} role="img" aria-label={"Bookings by month: " + months.map((m) => monthLabel(m.month) + " " + fmtHero(m.gross)).join(", ")}>
        {avg > 0 && (
          <span aria-hidden className="absolute left-0 right-0 border-t border-dashed" style={{ bottom: (avg / max) * H, borderColor: tint(accent, 70) }} />
        )}
        {months.map((m, i) => (
          <div key={m.month} className="relative flex-1 h-full flex flex-col justify-end items-center min-w-0" title={monthLabel(m.month) + ": " + fmtHero(m.gross) + " · " + m.deals + " deals"}>
            <span className="hidden md:block font-mono text-[12px] mb-1 whitespace-nowrap" style={{ color: i === last ? accent : "var(--ash)" }}>{fmtHero(m.gross)}</span>
            <span className="w-full max-w-[46px] rounded-t-[3px]" style={{ height: Math.max(2, (m.gross / max) * H), background: i === last ? accent : tint(accent, 50), boxShadow: i === last ? "0 0 10px " + tint(accent, 50) : undefined }} />
          </div>
        ))}
      </div>
      <div className="flex gap-1.5 sm:gap-3 mt-1">
        {months.map((m) => (
          <span key={m.month} className="flex-1 min-w-0 text-center font-mono text-[12px] text-pewter whitespace-nowrap">
            {monthShort(m.month)}<span className="hidden lg:inline">{" '" + m.month.slice(2, 4)}</span>
          </span>
        ))}
      </div>
      <div className="mt-1.5 flex items-center gap-2 font-mono text-[12px] text-pewter">
        <span aria-hidden className="w-5 border-t border-dashed" style={{ borderColor: tint(accent, 70) }} />
        average {fmtHero(avg)} a month
      </div>
    </div>
  );
}

/** The sales agency's bookings and receivables. */
export function SponsorshipPanel({ data, freshness, range = null }: { data: Sponsorships; freshness?: FreshnessData | null; range?: MonthRange | null }) {
  const s = data.summary;
  const ar = data.ar;
  const accent = ACCENT.sponsorship;
  // With the date filter: bookings, their average and the product mix over the range's months that have a report.
  const months = range ? data.months.filter((m) => inRange(m.month, range)) : data.months;
  const rangeGross = months.reduce((t, m) => t + m.gross, 0);
  const avgPerMonth = range ? (months.length ? rangeGross / months.length : 0) : s.trailing_avg_per_month;
  const byProduct: [string, { gross: number; deals: number | null }][] = range
    ? Object.entries(months.reduce<Record<string, number>>((acc, m) => { for (const [k, v] of Object.entries(m.by_product ?? {})) acc[k] = (acc[k] ?? 0) + v; return acc; }, {})).map(([k, v]) => [k, { gross: v, deals: null }])
    : Object.entries(data.by_product);
  const products = byProduct.sort((a, b) => b[1].gross - a[1].gross);
  const productTotal = products.reduce((t, [, p]) => t + p.gross, 0);
  const productColor = new Map(products.map(([name], i) => [name, cycle(i)]));
  const productParts: Part[] = products.map(([name, p]) => ({ key: name, label: name, value: p.gross, color: productColor.get(name)! }));
  const deals = range ? months.reduce((t, m) => t + m.deals, 0) : products.reduce((t, [, p]) => t + (p.deals ?? 0), 0);
  return (
    <Region name="sponsorship" accent={accent}>
      <RegionHead icon={Briefcase} title="Sponsorship Pipeline" accent={accent} actions={<CardFreshness freshness={freshness ?? undefined} />} />
      <p className={CAPTION + " -mt-1 mb-4"}>
        via <span data-sensitive>{data.agency}</span> · bookings by close date, not revenue · <span className="font-mono">{Math.round(data.commission_rate * 100)}%</span> agency commission
      </p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Tile k={monthLabel(s.latest_month) + " bookings"} v={fmtHero(s.latest_month_gross)} c={accent} sub={s.latest_month_deals + " deals"} />
        <Tile k={"Avg / month · " + (range ? months.length : s.trailing_months) + " mo"} v={fmtHero(avgPerMonth)} c={accent} sub={fmtHero(range ? rangeGross : s.trailing_gross) + (range ? " in " + range.label : " in all")} />
        <Tile k="Receivable (net)" v={fmtHero(ar?.totals.net ?? 0)} c={IN} sub={ar ? ar.totals.count + " open" : "no report"} />
        <Tile k="Overdue" v={ar ? ar.overdue.count + " · " + fmtHero(ar.overdue.net) : "—"} c={ar && ar.overdue.count > 0 ? "var(--flare)" : IN} sub={ar ? fmtHero(ar.overdue.gross) + " gross" : undefined} />
      </div>
      {ar && ar.totals.count > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
          <Pips name="receivables" total={ar.totals.count} bad={ar.overdue.count} color={accent} label={ar.overdue.count + " of " + ar.totals.count + " receivables overdue"} />
          <span className="font-mono text-[12px] text-pewter"><span className="text-flare">{ar.overdue.count}</span> of {ar.totals.count} receivables overdue</span>
        </div>
      )}
      <div className={"mt-2 " + CAPTION}>
        {s.latest_month_deals} deal{s.latest_month_deals === 1 ? "" : "s"} closed in {monthLabel(s.latest_month)} ·{" "}
        <span data-sensitive>{fmtHero(s.latest_month_net_est)}</span> net after commission
        {s.months_missing.length > 0 && <> · no report on file for {s.months_missing.map(monthLabel).join(", ")}</>}
      </div>
      <div className="mt-4">
        {range && months.length === 0
          ? <p className="text-[14px] text-pewter">No agency report covers {range.label}.</p>
          : <BookingBars months={months} avg={avgPerMonth} accent={accent} />}
      </div>
      <div className="grid lg:grid-cols-2 gap-x-10 gap-y-6 mt-6 min-w-0">
        <div className="min-w-0">
          <h3 className={CAPTION + " mb-1.5"}>{monthLabel(s.latest_month)} — closed deals</h3>
          <div>
            {data.latest_month_deals.map((d, i) => (
              <div key={i} data-deal className="flex items-baseline gap-2 py-1.5 border-b border-line-1 min-w-0">
                <span className="font-mono text-[12.5px] text-pewter w-14 shrink-0 whitespace-nowrap">{shortDate(d.close_date)}</span>
                <span aria-hidden className="w-2 h-2 rounded-full shrink-0 self-center" style={{ background: productColor.get(d.product) ?? "var(--pewter)" }} />
                <span className="min-w-0 flex-1">
                  <span className="text-[14px] font-semibold text-bone" data-sensitive>{d.account}</span>{" "}
                  <span className="text-ash text-[12.5px]">{d.product}{d.quantity > 1 ? " ×" + d.quantity : ""}</span>
                </span>
                <span className="ml-auto font-mono text-[13px] shrink-0" style={{ color: accent }} data-sensitive>{fmtHero(d.total)}</span>
              </div>
            ))}
          </div>
          <h3 className={CAPTION + " mt-5 mb-2"}>Product mix · {range ? range.label : "since " + monthLabel(s.first_month)}</h3>
          <div className="flex flex-col sm:flex-row items-center sm:items-start gap-x-5 gap-y-3 min-w-0">
            <Donut name="products" parts={productParts} size={120} centre={deals} sub="deals"
              label={"Bookings by product: " + productParts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} />
            <div className="flex flex-col gap-1.5 min-w-0 flex-1 w-full">
              {products.map(([name, p]) => (
                <div key={name} data-product={name} className="min-w-0">
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[13px] font-semibold text-ash min-w-0 flex-1">{name}</span>
                    <span className="font-mono text-[12.5px] text-bone shrink-0" data-sensitive>{fmtHero(p.gross)}</span>
                    {p.deals !== null && <span className="font-mono text-[12.5px] text-pewter w-9 text-right shrink-0">{p.deals}×</span>}
                  </div>
                  <div className="mt-0.5"><ShareBar frac={productTotal > 0 ? p.gross / productTotal : 0} color={productColor.get(name)!} /></div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="min-w-0">
          <h3 className={CAPTION + " mb-1.5"}>
            Receivables{ar ? <span className="font-mono">{" · as of " + shortDate(ar.report_date)}</span> : ""}
          </h3>
          {ar ? (
            <div>
              {ar.rows.map((r, i) => (
                <div key={i} data-receivable={r.overdue ? "overdue" : "open"} className="flex items-baseline gap-2 py-1.5 border-b border-line-1 min-w-0">
                  <span className="font-mono text-[12.5px] w-14 shrink-0 whitespace-nowrap" style={{ color: r.overdue ? "var(--flare)" : "var(--pewter)" }}>{shortDate(r.due_date)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="text-[14px] font-semibold text-bone" data-sensitive>{r.sponsorship}</span>
                    {r.overdue && <>{" "}<Capsule color="var(--flare)">overdue</Capsule></>}
                  </span>
                  <span className="ml-auto font-mono text-[13px] shrink-0" style={{ color: r.overdue ? "var(--flare)" : IN }} data-sensitive>{fmtHero(r.net)}</span>
                </div>
              ))}
              <div className="flex items-baseline gap-2 flex-wrap pt-2 min-w-0">
                <span className="text-[13px] text-ash min-w-0"><span className="font-mono">{ar.totals.count}</span> open · gross <span className="font-mono" data-sensitive>{fmtHero(ar.totals.gross)}</span> · commission <span className="font-mono" data-sensitive>{fmtHero(ar.totals.commission)}</span></span>
                <span className="ml-auto font-mono text-[15px]" style={{ color: IN }} data-sensitive>{fmtHero(ar.totals.net)}</span>
              </div>
              <div className="mt-2">
                <SegmentBar name="receivables" height={8}
                  parts={[{ key: "overdue", label: "Overdue " + fmtHero(ar.overdue.net), value: ar.overdue.net, color: "var(--flare)" }, { key: "current", label: "Not yet due " + fmtHero(ar.totals.net - ar.overdue.net), value: Math.max(0, ar.totals.net - ar.overdue.net), color: IN }]}
                  label={"Receivables: " + fmtHero(ar.overdue.net) + " overdue of " + fmtHero(ar.totals.net) + " net"} />
              </div>
            </div>
          ) : (
            <p className="text-[14px] text-pewter">No receivables report is on file from the agency yet.</p>
          )}
        </div>
      </div>
    </Region>
  );
}

export function IncomeTab({ data, range = null }: { data: FinancesDataV2; range?: MonthRange | null }) {
  const income = data.income;
  const history = income?.history ?? null;
  const period: IncomePeriod | null = range && history?.length ? (() => {
    const sum = incomeIn(history, range);
    return { label: range.label, span: rangeSpan(range), total: sum.total, perMonth: sum.perMonth, covered: sum.covered, streams: sum.streams,
      bars: history.filter((m) => inRange(m.month, range)).map((m) => ({ month: m.month, income: Math.round(m.total), outbound: 0, net: 0 })) };
  })() : null;
  const incomeFreshness = data.freshness_per_card?.income ?? data.freshness;
  const legacyStreams = !income && (data.incomeStreams?.length ?? 0) > 0;
  return (
    <div className="flex flex-col gap-6">
      <div className={"grid grid-cols-1 gap-6 items-stretch " + (data.recovery !== undefined ? "xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]" : "")}>
        {income ? (
          <IncomePanel data={income} freshness={incomeFreshness} trend={data.overall?.trend ?? []} period={period} />
        ) : legacyStreams ? (
          <IncomePanel data={{ streams: data.incomeStreams!, annual: data.annualIncome ?? 0, monthly: data.monthlyIncome ?? 0, mrr_monthly: 0, mrr_annual: 0 }} freshness={incomeFreshness} />
        ) : (
          <QuietState name="income" accent={ACCENT.income} icon={ArrowUpCircle} title="Total Annual Income"
            words="No income is on file yet. Once the books or the income ledger hold a stream, the yearly total, monthly recurring revenue and every stream draw here." />
        )}
        {data.recovery !== undefined && <OwedCard recovery={data.recovery} accent={ACCENT.owed} />}
      </div>
      {data.sponsorships && <SponsorshipPanel data={data.sponsorships} freshness={data.freshness_per_card?.sponsorships} range={range} />}
    </div>
  );
}

// ─── Expenses ───

/** The principal's own buckets (the CFO breakdown), the same numbers the expenses shortcut reads. */
export function BreakdownCard({ b, notCounted }: { b: NonNullable<CfoSummary["breakdown"]>; notCounted: number }) {
  const accent = ACCENT.breakdown;
  const metered = b.buckets.filter((k) => k.items.length > 0);
  const parts: Part[] = metered.map((k, i) => ({ key: k.name, label: k.name, value: Math.max(0, k.monthly_usd), color: cycle(i + 2) }));
  const colorOf = new Map(parts.map((p) => [p.key, p.color]));
  const unknown = b.buckets.reduce((s, k) => s + k.unknown.length, 0);
  return (
    <Region name="breakdown" accent={accent}>
      <RegionHead icon={PieChart} title="Where It Goes Each Month" accent={accent} meta={b.buckets.length + " buckets"} />
      <div className="flex flex-col sm:flex-row gap-x-6 gap-y-4 items-center sm:items-start min-w-0">
        <div className="flex flex-col items-center gap-1 shrink-0">
          <Donut name="buckets" parts={parts} size={150} centre={fmtHero(b.monthly_total)} sub="a month"
            label={"A month by bucket: " + parts.map((p) => p.label + " " + fmtExact(p.value)).join(", ")} />
          {unknown > 0 && <Capsule color="var(--warn)" title="Lines with no amount yet">{unknown} lines unpriced</Capsule>}
        </div>
        <div className="flex-1 min-w-0 w-full">
          <div className="font-sans font-light text-[36px] leading-none" style={{ color: OUT }} data-sensitive>{fmtExact(b.monthly_total)}<span className="font-mono text-[14px] text-ash ml-1">/mo</span></div>
          <div className="mt-3">
            {b.buckets.map((k) => {
              const share = b.monthly_total > 0 && k.items.length ? clamp01(k.monthly_usd / b.monthly_total) : 0;
              const c = colorOf.get(k.name) ?? "var(--pewter)";
              return (
                <div key={k.name} data-bucket={k.name} className="py-2 border-b border-line-1 last:border-b-0 min-w-0">
                  <div className="flex items-start justify-between gap-4 min-w-0">
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] mt-1.5 shrink-0" style={{ background: c }} />
                      <div className="flex flex-col min-w-0 flex-1 leading-5">
                        <span className="text-[15px] font-semibold text-bone">{k.name}</span>
                        {k.note && <span className="text-ash text-[12.5px] leading-4">{plainText(k.note)}</span>}
                      </div>
                    </div>
                    <span className="flex flex-col items-end gap-1 shrink-0">
                      <span className="font-mono text-[13px] whitespace-nowrap leading-5" style={{ color: k.items.length ? c : "var(--pewter)" }} data-sensitive>
                        {k.items.length ? fmtExact(k.monthly_usd) : "Not metered"}
                      </span>
                      {k.unknown.length > 0 && <span className="font-mono text-[12px] text-pewter whitespace-nowrap">+ {k.unknown.length} unknown</span>}
                    </span>
                  </div>
                  <div className="mt-1.5 pl-[18px]"><ShareBar frac={share} color={c} /></div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {(b.outside_ledger_monthly > 0 || notCounted > 0) && (
        <div className={"mt-3 " + CAPTION} data-sensitive>
          {b.outside_ledger_monthly > 0 && <>Includes {fmtExact(b.outside_ledger_monthly)}/mo read from statements but not in the ledger. </>}
          {notCounted > 0 && <>Not counted: {fmtExact(notCounted)}/mo of recurring statement charges not in the ledger yet.</>}
        </div>
      )}
    </Region>
  );
}

const SOURCE_TONE = (status: string) => (status === "ok" ? IN : status === "failed" ? "var(--flare)" : "var(--warn)");

/** The reconciled monthly spend: invoices, vendor APIs and statements applied per line, with the gaps beside it. */
export function CfoCard({ cfo }: { cfo: CfoSummary }) {
  const accent = ACCENT.reconciled;
  const t = cfo.totals;
  const asOf = cfo.generated_at.slice(0, 16).replace("T", " ");
  const change = cfo.delta?.change_pct ?? null;
  const lineParts: Part[] = [
    { key: "priced", label: "Priced " + t.known_count, value: t.known_count, color: IN },
    { key: "pending", label: "No amount yet " + t.pending_count, value: t.pending_count, color: "var(--warn)" },
    { key: "stale", label: "Stale " + t.stale_count, value: t.stale_count, color: "var(--pewter)" },
  ];
  const discMax = Math.max(1, ...cfo.discrepancies.map((d) => Math.max(d.collected_monthly, d.ledger_monthly)));
  const unMax = Math.max(1, ...cfo.unledgered.map((u) => u.monthly_avg_usd));
  const okSources = cfo.sources.filter((s) => s.status === "ok").length;
  return (
    <Region name="reconciled" accent={accent}>
      <RegionHead icon={Scale} title="Reconciled Monthly Spend" accent={accent} meta={asOf} />
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="font-sans font-light text-[44px] leading-none tracking-[-0.01em]" style={{ color: OUT }} data-sensitive>{fmtHero(t.monthly_known)}</span>
        <span className="font-mono text-[13px] text-ash" data-sensitive>{fmtHero(t.monthly_with_obligations)}/mo with obligations</span>
        {change !== null && (
          <Capsule color={change > 0 ? "var(--warn)" : IN}>{(change > 0 ? "+" : "") + change + "% vs " + (cfo.delta?.compared_to?.slice(0, 10) ?? "last")}</Capsule>
        )}
      </div>
      <span className="text-[14px] mt-2 block text-ash">
        Invoices, vendor APIs and statements applied per line, as of <span className="font-mono text-[13px]">{asOf}</span>
      </span>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
        <Tile k="Priced lines" v={String(t.known_count)} c={IN} sensitive={false} />
        <Tile k="No amount yet" v={String(t.pending_count)} c={t.pending_count > 0 ? "var(--warn)" : IN} sensitive={false} />
        <Tile k="Billed ≠ ledger" v={String(cfo.discrepancies.length)} c={cfo.discrepancies.length > 0 ? OUT : IN} sensitive={false} />
        <Tile k="Not in ledger" v={String(cfo.unledgered_count)} c={cfo.unledgered_count > 0 ? OUT : IN} sensitive={false} />
      </div>
      <div className="mt-3">
        <SegmentBar name="lines" parts={lineParts} label={"Ledger lines: " + lineParts.map((p) => p.label).join(", ")} height={8} />
      </div>
      {cfo.discrepancies.length > 0 && (
        <div className="mt-5">
          <div className={CAPTION + " mb-1"}>Billed vs ledger</div>
          {cfo.discrepancies.map((d) => (
            <div key={d.collector} data-discrepancy={d.collector} className="py-1.5 border-b border-line-1 min-w-0">
              <div className="flex justify-between gap-x-4 flex-wrap min-w-0">
                <span className="text-[14px] font-semibold text-bone min-w-0 flex-auto">{d.collector}</span>
                <span className="font-mono text-[12.5px] text-ash" data-sensitive>
                  billed <span style={{ color: OUT }}>{fmtExact(d.collected_monthly)}</span> · ledger {fmtExact(d.ledger_monthly)} ({d.pct}%)
                </span>
              </div>
              <div className="mt-1 flex flex-col gap-[3px]" aria-hidden>
                <ShareBar frac={d.collected_monthly / discMax} color={OUT} />
                <ShareBar frac={d.ledger_monthly / discMax} color="var(--ash)" />
              </div>
            </div>
          ))}
        </div>
      )}
      {cfo.unledgered.length > 0 && (
        <div className="mt-5">
          <div className={CAPTION + " mb-1"}>Recurring on statements, not in the ledger</div>
          {cfo.unledgered.map((u) => (
            <div key={u.merchant} className="py-1.5 border-b border-line-1 min-w-0">
              <div className="flex justify-between gap-4 min-w-0">
                <span className="text-[14px] font-semibold text-bone min-w-0 flex-1">{u.display}</span>
                <span className="font-mono text-[12.5px] whitespace-nowrap" style={{ color: OUT }} data-sensitive>{fmtExact(u.monthly_avg_usd)}/mo</span>
              </div>
              <div className="mt-1"><ShareBar frac={u.monthly_avg_usd / unMax} color={tint(OUT, 70)} /></div>
            </div>
          ))}
        </div>
      )}
      {cfo.ai && (
        <div className="mt-5 text-[14px] text-ash">
          AI paid: <span className="font-mono text-[13px]" style={{ color: ACCENT.ai }} data-sensitive>{fmtExact(cfo.ai.monthly_dollars)}/mo</span>
          {cfo.ai.subscription_value_30d_usd != null && (
            <> · usage at API prices on flat plans (value, not spend): <span className="font-mono text-[13px] text-bone" data-sensitive>{fmtHero(cfo.ai.subscription_value_30d_usd)}</span> over 30 days</>
          )}
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-[12px] text-pewter mr-1">{okSources} of {cfo.sources.length} sources read</span>
        {cfo.sources.map((src) => (
          <Capsule key={src.id} color={SOURCE_TONE(src.status)} title={src.detail ?? src.status}>
            <span aria-hidden className="w-[5px] h-[5px] rounded-full" style={{ background: SOURCE_TONE(src.status) }} />
            {src.id.replace("collector:", "")} {src.status}
          </Capsule>
        ))}
      </div>
    </Region>
  );
}

const SCOPE_TONE: Record<string, string> = { business: SERIES[1], personal: SERIES[4], mixed: SERIES[7] };
const SOURCE_WORD: Record<string, { word: string; color: string }> = {
  collector: { word: "collector", color: IN },
  manual: { word: "manual", color: "var(--ash)" },
  unconfigured: { word: "unconfigured", color: "var(--warn)" },
};

/** One expense line: its name, scope and source, its monthly and yearly figure, its share of the group, its note. */
function LineRow({ line, max, accent }: { line: ResolvedLine; max: number; accent: string }) {
  const Icon = pickIcon(line.id, OUTBOUND_ICON, Receipt);
  const src = SOURCE_WORD[line.source] ?? { word: line.source, color: "var(--ash)" };
  return (
    <div data-line={line.id} className="flex items-start gap-3 py-2.5 border-b border-line-1 min-w-0">
      <Icon className="w-4 h-4 mt-1 shrink-0" strokeWidth={1.6} style={{ color: accent }} />
      <div className="flex-1 min-w-0">
        <div className="min-w-0 leading-[24px]">
          <span className="text-[15px] font-semibold text-bone">{line.name}</span>{" "}
          <Capsule color={SCOPE_TONE[line.scope] ?? "var(--ash)"}>{line.scope}</Capsule>{" "}
          <Capsule color={src.color}>{src.word}</Capsule>
        </div>
        <div className="mt-1 flex items-baseline gap-2">
          <span className="font-mono text-[15px]" style={{ color: accent }} data-sensitive>{fmtHero(line.monthly_usd)}</span>
          <span className="font-mono text-[12px] text-pewter">/mo</span>
          <span className="ml-auto font-mono text-[12.5px] text-ash" data-sensitive>{fmtHero(line.annual_usd)}/yr</span>
        </div>
        <div className="mt-1"><ShareBar frac={max > 0 ? line.annual_usd / max : 0} color={accent} /></div>
        {line.notes && <p className="mt-1 text-[12.5px] text-ash">{plainNote(line.notes)}</p>}
      </div>
    </div>
  );
}

const ROW_GRID = "grid gap-x-10 md:grid-cols-2 xl:grid-cols-3 min-w-0";

function OutboundSubgroup({ name, title, icon, lines, accent, first, grid = ROW_GRID }: { name: string; title: string; icon: LucideIcon; lines: ResolvedLine[]; accent: string; first: number; grid?: string }) {
  if (lines.length === 0) return null;
  const sorted = [...lines].sort((a, b) => b.annual_usd - a.annual_usd);
  const total = sorted.reduce((s, l) => s + l.annual_usd, 0);
  const max = Math.max(1, ...sorted.map((l) => l.annual_usd));
  const bySource = ["collector", "manual", "unconfigured"].map((k) => ({ key: k, label: (SOURCE_WORD[k]?.word ?? k) + " " + sorted.filter((l) => l.source === k).length, value: sorted.filter((l) => l.source === k).length, color: SOURCE_WORD[k]!.color }));
  return (
    <Region name={name} accent={accent}>
      <RegionHead icon={icon} title={title} accent={accent} meta={<span data-sensitive>{fmtHero(total / 12)}/mo · {fmtHero(total)}/yr · {lines.length} lines</span>} />
      {lines.length > 4 && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <div className="w-full sm:w-64"><SegmentBar name={name + "-sources"} parts={bySource} label={"How the amounts are known: " + bySource.map((p) => p.label).join(", ")} height={7} /></div>
          <Legend parts={bySource} fmt={() => ""} />
        </div>
      )}
      <Fold name={name} items={sorted} first={first} noun="lines" className={grid}
        render={(l) => <LineRow key={l.id} line={l} max={max} accent={accent} />} />
    </Region>
  );
}

/** Expenses as one total, split by group. */
function OutboundHero({ data, freshness, stacked = false }: { data: NonNullable<FinancesDataV2["outbound"]>; freshness?: FreshnessData; stacked?: boolean }) {
  const accent = ACCENT.expenses;
  const parts: Part[] = [
    { key: "vendors", label: "Vendors", value: data.vendors_annual, color: ACCENT.vendors },
    { key: "obligations", label: "Obligations", value: data.obligations_annual, color: ACCENT.obligations },
    { key: "other", label: "Other", value: data.other_annual, color: ACCENT.other },
  ];
  return (
    <Region name="expenses" accent={accent} className={stacked ? "flex-1" : undefined}>
      <RegionHead icon={ArrowDownCircle} title="Total Annual Expenses" accent={accent} actions={<CardFreshness freshness={freshness} />} />
      <div className={"grid gap-x-8 gap-y-4 items-center min-w-0 " + (stacked ? "" : "lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]")}>
        <div className="min-w-0">
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="font-sans font-light text-[44px] leading-none tracking-[-0.01em]" style={{ color: OUT }} data-sensitive>{fmtHero(data.annual)}</span>
            <span className="font-mono text-[13px] text-ash" data-sensitive>{fmtHero(data.monthly)}/mo</span>
          </div>
          <span className={CAPTION + " mt-2 flex items-center gap-1"}>
            <Lock className="inline w-3 h-3 mr-1" /> Sum of vendors, personal obligations, and other.
          </span>
          <div className="mt-3">
            <SegmentBar name="expenses" parts={parts} label={"A year's expenses: " + parts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} height={12} />
            <Legend parts={parts} fmt={(v) => fmtHero(v) + "/yr"} className="mt-2" />
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 min-w-0">
          <Tile k="Vendors" v={fmtHero(data.vendors_annual)} c={ACCENT.vendors} sub={data.vendors.length + " lines"} />
          <Tile k="Obligations" v={fmtHero(data.obligations_annual)} c={ACCENT.obligations} sub={data.obligations.length + " lines"} />
          <Tile k="Other" v={fmtHero(data.other_annual)} c={ACCENT.other} sub={data.other.length + " lines"} />
          <Tile k="Lines Tracked" v={String(data.vendors.length + data.obligations.length + data.other.length)} c={accent} sensitive={false} />
        </div>
      </div>
    </Region>
  );
}

const CONFIDENCE_TONE: Record<string, string> = { high: IN, medium: "var(--ash)", low: "var(--pewter)" };

function InsightLineRow({ line, accent, max }: { line: InsightLine; accent: string; max: number }) {
  // Honest cadence labels: only true monthly_recurring shows the /yr projection prominently. observed_one_month and
  // one_time show "$X observed" so the reader sees what was actually seen.
  const isUncertain = line.cadence === "observed_one_month" || (line.cadence === "one_time" && line.charge_count >= 2);
  const lapsed = line.lapsed || line.cadence === "lapsed";
  const cadenceLabel = lapsed
    ? "LAPSED — last charge " + fmtDateParts(line.last_seen + "T12:00:00Z", { month: "short", year: "numeric" })
    : line.cadence === "monthly_recurring"
      ? line.charge_count + "× over " + line.active_months + "mo · monthly"
      : line.cadence === "annual_subscription"
        ? "annual subscription"
        : line.cadence === "observed_one_month"
          ? line.charge_count + "× in 1mo · observed only"
          : "one-time";
  const showCurrent = !line.lapsed && typeof line.current_monthly_usd === "number" && line.current_monthly_usd > 0 && line.monthly_usd > 0
    && Math.abs(line.current_monthly_usd - line.monthly_usd) / line.monthly_usd > 0.25;
  const figure = isUncertain ? line.observed_usd : line.annual_usd;
  return (
    <div data-insight={line.display} className="py-2.5 border-b border-line-1 min-w-0">
      <div className="flex items-baseline justify-between gap-x-2 flex-wrap min-w-0">
        <span className="text-[15px] font-semibold text-bone min-w-0 flex-auto">{line.display}</span>
        <span className="font-mono text-[15px] whitespace-nowrap" style={{ color: accent }} data-sensitive>
          {fmtHero(figure)}
          <span className="text-[12px] text-pewter ml-1">{isUncertain ? "observed" : "/yr"}</span>
        </span>
      </div>
      <div className="mt-1"><ShareBar frac={max > 0 ? figure / max : 0} color={accent} /></div>
      <div className="flex items-center gap-x-1.5 gap-y-1 font-mono text-[12px] text-pewter flex-wrap mt-1.5">
        {!isUncertain && line.monthly_usd > 0 && <span data-sensitive>{fmtHero(line.monthly_usd)}/mo avg</span>}
        {showCurrent && (
          <Capsule color={(line.current_monthly_usd ?? 0) > line.monthly_usd ? "var(--warn)" : IN}>
            <span data-sensitive>now {fmtHero(line.current_monthly_usd)}/mo</span>
          </Capsule>
        )}
        <Capsule color={lapsed ? "var(--warn)" : "var(--ash)"}>{cadenceLabel}</Capsule>
        <Capsule color={CONFIDENCE_TONE[line.confidence] ?? "var(--pewter)"}>conf: {line.confidence}</Capsule>
        {line.tags.length > 0 && <span>{line.tags.slice(0, 3).join(" / ")}</span>}
      </div>
      {line.reason && <p className="text-[12.5px] mt-1 text-warn">{plainText(line.reason)}</p>}
    </div>
  );
}

function InsightSection({ name, title, icon, accent, description, lines, empty, children }: {
  name: string; title: string; icon: LucideIcon; accent: string; description?: string; lines: InsightLine[]; empty: string; children?: ReactNode;
}) {
  const max = Math.max(1, ...lines.map((l) => (l.cadence === "observed_one_month" ? l.observed_usd : l.annual_usd)));
  return (
    <Region name={name} accent={accent}>
      <RegionHead icon={icon} title={title} accent={accent}
        meta={lines.length > 0 ? <span data-sensitive>{fmtHero(lines.reduce((s, l) => s + l.annual_usd, 0))}/yr · {lines.length} item{lines.length === 1 ? "" : "s"}</span> : undefined} />
      {description && <p className={CAPTION + " -mt-1 mb-2"}>{description}</p>}
      {lines.length === 0 ? (
        <p data-quiet={name} className="text-[14px] text-ash py-2">{empty}</p>
      ) : (
        <Fold name={name} items={lines} first={6} noun="items" render={(l, i) => <InsightLineRow key={l.display + "-" + i} line={l} accent={accent} max={max} />} />
      )}
      {children}
    </Region>
  );
}

const CATEGORY_LABEL: Record<string, string> = {
  taxes: "Taxes", payroll: "Payroll / Contractors", ai: "AI", infrastructure: "Infrastructure", saas: "SaaS / Subscriptions",
  food: "Food", transportation: "Transportation", utilities: "Utilities", entertainment: "Entertainment", health: "Health",
  news: "News", shopping: "Shopping", travel: "Travel", "business-services": "Business Services", debt: "Debt",
  advertising: "Advertising", other: "Other",
};

function CategoryBreakdown({ categories, total }: { categories: SpendInsights["by_category"]; total: number }) {
  if (categories.length === 0) return null;
  const sorted = [...categories].sort((a, b) => b.annual_usd - a.annual_usd);
  const max = Math.max(...sorted.map((c) => c.annual_usd), 1);
  const parts: Part[] = sorted.map((c, i) => ({ key: c.category, label: CATEGORY_LABEL[c.category] ?? c.category, value: Math.max(0, c.annual_usd), color: cycle(i) }));
  const accent = ACCENT.categories;
  return (
    <Region name="categories" accent={accent}>
      <RegionHead icon={PieChart} title="Spending By Category" accent={accent} meta={<span data-sensitive>{fmtHero(total)}/yr total observed</span>} />
      <div className="flex flex-col md:flex-row gap-x-8 gap-y-4 items-center md:items-start min-w-0">
        <Donut name="categories" parts={parts} size={168} centre={fmtHero(total)} sub="a year"
          label={"Spending by category: " + parts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} />
        <div className="grid gap-x-10 gap-y-2.5 md:grid-cols-2 min-w-0 flex-1 w-full">
          {sorted.map((c, i) => {
            const pct = total > 0 ? Math.round((c.annual_usd / total) * 100) : 0;
            return (
              <div key={c.category} data-category={c.category} className="flex flex-col gap-1 min-w-0">
                <div className="flex items-baseline justify-between gap-x-3 flex-wrap min-w-0">
                  <span className="flex-auto min-w-0 text-[14px] font-semibold text-bone">
                    <span aria-hidden className="inline-block w-2 h-2 rounded-[2px] mr-1.5" style={{ background: cycle(i) }} />
                    {CATEGORY_LABEL[c.category] ?? c.category}
                  </span>
                  <span className="font-mono text-[12.5px] text-ash" data-sensitive>
                    <span style={{ color: cycle(i) }}>{fmtHero(c.annual_usd)}</span>/yr · {c.merchants} {c.merchants === 1 ? "merchant" : "merchants"} · {pct}%
                  </span>
                </div>
                <ShareBar frac={c.annual_usd / max} color={cycle(i)} />
              </div>
            );
          })}
        </div>
      </div>
    </Region>
  );
}

function AiSpendSection({ ai }: { ai: AiSummary }) {
  const accent = ACCENT.ai;
  return (
    <InsightSection name="ai" title="AI Spend Breakdown" icon={Cpu} accent={accent} lines={ai.observed}
      description="Observed AI vendors, AI-labelled buckets with no vendor, and ledger AI lines with no visible charge."
      empty="No AI vendors show on the statements yet.">
      {ai.unattributed_buckets.length > 0 && (
        <div className="mt-4">
          <p className={CAPTION + " mb-1"}>AI-labelled buckets with no vendor recorded, worth a statement-level look:</p>
          {ai.unattributed_buckets.map((l, i) => <InsightLineRow key={l.display + "-" + i} line={l} accent="var(--warn)" max={Math.max(1, ...ai.unattributed_buckets.map((x) => x.annual_usd))} />)}
        </div>
      )}
      {ai.ledger_blind_spots.length > 0 && (
        <div className="mt-4">
          <p className={CAPTION + " mb-2"}>In the expense ledger but never seen on a statement or in the books (personal cards or bundled billing):</p>
          <div className="flex flex-wrap gap-1.5">
            {ai.ledger_blind_spots.map((b, i) => (
              <Capsule key={b.vendor + "-" + i} color={accent}>
                {b.vendor}<span className="font-mono font-normal" data-sensitive>{b.monthly_usd ? " · " + currencySymbol + Math.round(b.monthly_usd) + "/mo" : " · " + currencySymbol + "?"}</span>
              </Capsule>
            ))}
          </div>
        </div>
      )}
    </InsightSection>
  );
}

function SpendInsightsSection({ insights }: { insights: SpendInsights }) {
  const gen = insights.statement_spend.generated_at;
  return (
    <div className="flex flex-col gap-6 pt-2" data-region-group="spending">
      <div className="flex items-end justify-between flex-wrap gap-2 border-b border-line-1 pb-3 min-w-0">
        <div className="min-w-0">
          <h2 className="font-sans text-[22px] font-light text-halo flex items-center gap-2">
            <Sparkles className="w-4 h-4" strokeWidth={1.6} style={{ color: ACCENT.categories }} /> Spending Analysis
          </h2>
          <p className={CAPTION + " mt-1"}>Read from the card and bank statements on file, transfers left out.</p>
        </div>
        {gen && (
          <span className="font-mono text-[12px] text-pewter">
            {insights.statement_spend.record_count} merchants · read {fmtDateParts(gen, { month: "short", day: "numeric", year: "numeric" })}
          </span>
        )}
      </div>
      <CategoryBreakdown categories={insights.by_category} total={insights.total_annualized} />
      <div className="columns-1 xl:columns-2 gap-6 [&>*]:break-inside-avoid [&>*]:mb-6 [&>*]:block">
        <InsightSection name="bills" title="Top Bills" icon={Trophy} accent={ACCENT.bills}
          description="Highest annualized spend across all sources (transfers excluded)." lines={insights.top_bills}
          empty="No statements have been read yet, so there are no bills to rank." />
        {insights.ai_summary ? (
          <AiSpendSection ai={insights.ai_summary} />
        ) : (
          <InsightSection name="ai" title="Top AI Services" icon={Cpu} accent={ACCENT.ai}
            description="What the AI stack actually costs, sorted by annualized spend." lines={insights.top_ai_services}
            empty="No AI services show on the statements yet." />
        )}
        <InsightSection name="infrastructure" title="Top Infrastructure Services" icon={Server} accent={ACCENT.infrastructure}
          description="Cloud, hosting, dev, monitoring, networking." lines={insights.top_infrastructure_services}
          empty="No infrastructure services show on the statements yet." />
        <InsightSection name="cut" title="Cut Candidates" icon={Scissors} accent={ACCENT.cut}
          description="Subscriptions flagged for review: single-use annuals, low-value recurring, overlapping tools." lines={insights.cut_candidates}
          empty="Nothing flagged to cut: no single-use annuals, idle subscriptions or overlapping tools turned up." />
      </div>
    </div>
  );
}

/**
 * What the books say was spent over the page's date filter: the total, the monthly average, every expense account
 * largest first, and the months as bars. The ledger cards below it are today's monthly rates and do not move with
 * the range; this card is the one that does.
 */
export function BooksSpendCard({ history, range }: { history: BooksMonth[]; range: MonthRange }) {
  const accent = ACCENT.expenses;
  const spent = booksIn(history, range);
  const TOP = 10;
  const top = spent.accounts.slice(0, TOP);
  const rest = spent.accounts.slice(TOP);
  const restTotal = rest.reduce((s, a) => s + a.total, 0);
  const max = Math.max(1, ...spent.months.map((m) => m.outbound));
  const H = 88;
  return (
    <Region name="spend-range" accent={accent}>
      <RegionHead icon={ArrowDownCircle} title={"Spent, " + range.label} accent={accent} meta={rangeSpan(range)} />
      {spent.months.length === 0 ? (
        <p data-quiet="spend-range" className="text-[14px] text-ash">The books hold no months in {range.label}, so there is nothing to total yet.</p>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-8 gap-y-5 min-w-0" data-sensitive>
          <div className="min-w-0">
            <div className="flex items-baseline gap-3 flex-wrap">
              <span className="font-sans font-light text-[40px] leading-none" style={{ color: OUT }} data-spend-total={Math.round(spent.outbound)}>{fmtExact(spent.outbound)}</span>
              <span className="font-mono text-[13px] text-ash">{fmtHero(spent.perMonth)}/mo average</span>
            </div>
            <div className="grid grid-cols-3 gap-2 mt-3">
              <Tile k="Income" v={fmtHero(spent.income)} c={IN} />
              <Tile k="Spent" v={fmtHero(spent.outbound)} c={OUT} />
              <Tile k="Net" v={fmtHero(spent.net)} c={spent.net < 0 ? "var(--warn)" : NET} />
            </div>
            <div className="mt-4 min-w-0" aria-label={"Spending by month: " + spent.months.map((m) => monthLabel(m.month) + " " + fmtHero(m.outbound)).join(", ")} role="img">
              <div className={CAPTION + " mb-1.5"}>Spent by month</div>
              <div className="flex items-end gap-[3px] border-b border-line-2" style={{ height: H }}>
                {spent.months.map((m, i) => (
                  <span key={m.month} className="flex-1 min-w-[3px] rounded-t-[2px]" title={monthLabel(m.month) + ": " + fmtHero(m.outbound) + (m.partial ? " so far" : "")}
                    style={{ height: Math.max(2, (m.outbound / max) * H), background: i === spent.months.length - 1 ? OUT : tint(OUT, 55) }} />
                ))}
              </div>
              <div className="flex justify-between mt-1 font-mono text-[12px] text-pewter">
                <span>{monthLabel(spent.months[0]!.month)}</span>
                {spent.months.length > 1 && <span>{monthLabel(spent.months[spent.months.length - 1]!.month)}</span>}
              </div>
            </div>
          </div>
          <div className="min-w-0">
            <div className={CAPTION + " mb-1.5"}>Where it went</div>
            {[...top, ...(rest.length ? [{ label: rest.length + " smaller accounts", total: restTotal }] : [])].map((a, i) => (
              <div key={a.label} data-spend-account={a.label} className="py-1.5 border-b border-line-1 last:border-b-0 min-w-0">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-[14px] font-semibold text-bone min-w-0 flex-1 truncate">{a.label}</span>
                  <span className="font-mono text-[13px] shrink-0" style={{ color: cycle(i + 2) }}>{fmtHero(a.total)}</span>
                  <span className="font-mono text-[12px] text-pewter w-[64px] text-right shrink-0">{fmtHero(a.total / Math.max(1, spent.months.length))}/mo</span>
                </div>
                <div className="mt-1"><ShareBar frac={spent.outbound > 0 ? clamp01(a.total / spent.outbound) : 0} color={cycle(i + 2)} /></div>
              </div>
            ))}
          </div>
        </div>
      )}
      <p className={"mt-3 " + CAPTION}>From the books: every expense booked in these months, your own payroll and the agency's commission included. The cards below are today's monthly rates and do not change with the dates.</p>
    </Region>
  );
}

export function OutboundTab({ data, range = null }: { data: FinancesDataV2; range?: MonthRange | null }) {
  const outbound = data.outbound;
  const books = data.overall?.history?.months ?? null;
  const outboundFreshness = data.freshness_per_card?.outbound ?? data.freshness;
  if (!outbound) {
    return (
      <QuietState name="expenses" accent={ACCENT.expenses} icon={ArrowDownCircle} title="Expenses"
        words="No expense lines are on file yet. Once the expense ledger holds vendors or obligations, the yearly total, the monthly breakdown and every line draw here." />
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {range && books && books.length > 0 && <BooksSpendCard history={books} range={range} />}
      {/* The month's buckets and the year's total stack beside the reconciled spend, so neither side of the band runs empty */}
      <div className={"grid grid-cols-1 gap-6 items-stretch " + (data.cfo ? "xl:grid-cols-2" : "")}>
        <div className="flex flex-col gap-6 min-w-0">
          {data.cfo?.breakdown && <BreakdownCard b={data.cfo.breakdown} notCounted={data.cfo.breakdown_not_counted_monthly ?? 0} />}
          <OutboundHero data={outbound} freshness={outboundFreshness} stacked={!!data.cfo} />
        </div>
        {data.cfo && <CfoCard cfo={data.cfo} />}
      </div>
      <OutboundSubgroup name="vendors" title="Vendors & Services" icon={Server} lines={outbound.vendors} accent={ACCENT.vendors} first={12} />
      <OutboundSubgroup name="obligations" title="Personal Obligations" icon={Home} lines={outbound.obligations} accent={ACCENT.obligations} first={9} />
      <OutboundSubgroup name="other" title="Other" icon={Receipt} lines={outbound.other} accent={ACCENT.other} first={9} />
      {data.insights && <SpendInsightsSection insights={data.insights} />}
    </div>
  );
}

// ─── Overall ───

function OverallHero({ data, periodView, freshness, incomeMonthly }: { data: NonNullable<FinancesDataV2["overall"]>; periodView: "monthly" | "annual"; freshness?: FreshnessData; incomeMonthly: number | null }) {
  const pre = periodView === "monthly" ? data.net_pre_tax_monthly : data.net_pre_tax_annual;
  const post = periodView === "monthly" ? data.net_post_tax_monthly : data.net_post_tax_annual;
  // Spending past income is the one warning this number carries; it never paints flare.
  const preColor = pre >= 0 ? NET : "var(--warn)";
  const accent = ACCENT.net;
  const keptPre = incomeMonthly ? pctOf(data.net_pre_tax_monthly, incomeMonthly) : null;
  const keptPost = incomeMonthly ? pctOf(data.net_post_tax_monthly, incomeMonthly) : null;
  return (
    <Region name="net" accent={accent} column>
      <RegionHead icon={CircleDollarSign} title={"Net (" + (periodView === "monthly" ? "Monthly" : "Annual") + ")"} accent={accent} actions={<CardFreshness freshness={freshness} />} />
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="font-sans font-light text-[48px] leading-none tracking-[-0.01em]" style={{ color: preColor }} data-sensitive>{fmtHero(pre)}</span>
        <span className="font-mono text-[13px] text-ash">pre-tax</span>
      </div>
      <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 min-w-0">
        <RingStat pct={data.effective_tax_rate * 100} color={ACCENT.taxes} label="Effective tax" sub={fmtPct(data.effective_tax_rate)} />
        {keptPre !== null && <RingStat pct={keptPre} color={keptPre < 0 ? "var(--warn)" : NET} label="Kept before tax" sub="of income" display={Math.round(keptPre) + "%"} />}
        {keptPost !== null && <RingStat pct={keptPost} color={keptPost < 0 ? "var(--warn)" : NET} label="Kept after tax" sub="of income" display={Math.round(keptPost) + "%"} />}
      </div>
      <div className="grid grid-cols-2 gap-3 mt-4">
        <Tile k="Post-Tax Net" v={fmtHero(post)} c={post >= 0 ? NET : "var(--warn)"} />
        <Tile k="Effective Tax Rate" v={fmtPct(data.effective_tax_rate)} c={ACCENT.taxes} sensitive={false} />
        <Tile k={periodView === "monthly" ? "Annual Pre-Tax" : "Monthly Pre-Tax"} v={fmtHero(periodView === "monthly" ? data.net_pre_tax_annual : data.net_pre_tax_monthly)} c={NET} />
        <Tile k={periodView === "monthly" ? "Annual Post-Tax" : "Monthly Post-Tax"} v={fmtHero(periodView === "monthly" ? data.net_post_tax_annual : data.net_post_tax_monthly)} c={NET} />
      </div>
    </Region>
  );
}

/** Twelve months of income and expenses as paired bars, the net under them as bars up or down. */
export function TrendPanel({ trend, title = "Income vs Expenses — 12 Month Trend" }: { trend: TrendPoint[]; title?: string }) {
  const accent = ACCENT.trend;
  const H = 168;
  const max = Math.max(1, ...trend.map((t) => Math.max(t.income, t.outbound)));
  const flat = trend.length > 1 && trend.every((t) => t.income === trend[0]!.income && t.outbound === trend[0]!.outbound);
  const totals = trend.reduce((s, t) => ({ income: s.income + t.income, outbound: s.outbound + t.outbound, net: s.net + t.net }), { income: 0, outbound: 0, net: 0 });
  return (
    <Region name="trend" accent={accent} column>
      <RegionHead icon={TrendingUp} title={title} accent={accent} meta={trend.length + " months"} />
      {trend.length === 0 ? (
        <p data-quiet="trend" className="text-[14px] text-ash">No monthly history is in the books yet, so there is no trend to draw.</p>
      ) : (
        <div className="min-w-0 flex-1 flex flex-col" data-sensitive>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mb-2 text-[12.5px] font-semibold text-ash">
            <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: IN }} />Income <span className="font-mono font-normal text-bone">{fmtHero(totals.income)}</span></span>
            <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: OUT }} />Expenses <span className="font-mono font-normal text-bone">{fmtHero(totals.outbound)}</span></span>
            <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: NET }} />Net <span className="font-mono font-normal text-bone">{fmtHero(totals.net)}</span></span>
          </div>
          <div data-trend-bars={trend.length} className="relative flex items-end gap-1 sm:gap-2 border-b border-line-2" style={{ height: H }} role="img"
            aria-label={"Income and expenses by month: " + trend.map((t) => monthShort(t.month) + " in " + fmtHero(t.income) + " out " + fmtHero(t.outbound)).join("; ")}>
            {[0.25, 0.5, 0.75, 1].map((f) => (
              <span key={f} aria-hidden className="absolute left-0 right-0 h-px" style={{ bottom: f * H, background: "var(--line-1)" }} />
            ))}
            <span className="absolute right-0 font-mono text-[12px] text-pewter" style={{ bottom: H - 14 }}>{fmtHero(max)}</span>
            {trend.map((t) => (
              <div key={t.month} className="relative flex-1 h-full flex items-end justify-center gap-[2px] min-w-0" title={monthLabel(t.month) + ": in " + fmtHero(t.income) + ", out " + fmtHero(t.outbound) + ", net " + fmtHero(t.net)}>
                <span className="flex-1 max-w-[16px] rounded-t-[2px]" style={{ height: Math.max(1, (t.income / max) * H), background: IN }} />
                <span className="flex-1 max-w-[16px] rounded-t-[2px]" style={{ height: Math.max(1, (t.outbound / max) * H), background: OUT, opacity: 0.85 }} />
              </div>
            ))}
          </div>
          <div className="mt-3">
            <NetBars trend={trend} name="trend" height={64} />
          </div>
          <p className={"mt-2 " + CAPTION}>
            {flat ? "Flat baseline: the books hold no month-by-month history yet, so every month shows the same figures." : "Real monthly Income / Expenses / Net from the latest books export."}
          </p>
        </div>
      )}
    </Region>
  );
}

// ─── The flow: income streams into gross income, out to expenses and the net ───

interface SankeyNodePayload { name?: string; color?: string; value?: number; depth?: number }
interface SankeyNodeProps { x?: number; y?: number; width?: number; height?: number; payload?: SankeyNodePayload }

function SankeyNode(props: SankeyNodeProps) {
  const { x = 0, y = 0, width = 0, height = 0, payload } = props;
  const name = payload?.name ?? "";
  const color = payload?.color ?? "var(--pewter)";
  const isLeft = (payload?.depth ?? 0) === 0;
  return (
    <g>
      <Rectangle x={x} y={y} width={width} height={height} fill={color} fillOpacity={0.95} radius={[2, 2, 2, 2]} />
      <text x={isLeft ? x - 8 : x + width + 8} y={y + height / 2} textAnchor={isLeft ? "end" : "start"} dominantBaseline="central" fill="var(--bone)" fontSize={13} fontWeight={600} fontFamily="var(--jura)">{name}</text>
      <text x={isLeft ? x - 8 : x + width + 8} y={y + height / 2 + 16} textAnchor={isLeft ? "end" : "start"} dominantBaseline="central" fill={color} fontSize={12} fontFamily="var(--mono)" data-sensitive>
        {payload?.value != null ? fmtHero(payload.value / 12) + "/mo" : ""}
      </text>
    </g>
  );
}

interface SankeyLinkProps {
  sourceX?: number; sourceY?: number; sourceControlX?: number; targetX?: number; targetY?: number; targetControlX?: number; linkWidth?: number;
  payload?: { source?: SankeyNodePayload; target?: SankeyNodePayload };
}

function SankeyLink(props: SankeyLinkProps) {
  const { sourceX = 0, sourceY = 0, sourceControlX = 0, targetX = 0, targetY = 0, targetControlX = 0, linkWidth = 0, payload } = props;
  const color = payload?.target?.color ?? "var(--pewter)";
  return (
    <path d={"M" + sourceX + "," + sourceY + "C" + sourceControlX + "," + sourceY + " " + targetControlX + "," + targetY + " " + targetX + "," + targetY}
      fill="none" stroke={color} strokeWidth={linkWidth} strokeOpacity={0.26} />
  );
}

/** The Sankey's drawing size; the SVG's viewBox scales it to the card. */
const SANKEY_W = 1200;
const SANKEY_H = 440;

export function FlowPanel({ incomeStreams, outbound, net, books = null }: { incomeStreams: Stream[]; outbound: NonNullable<FinancesDataV2["outbound"]>; net: number; books?: { annual: number; groups: [string, number, string][] } | null }) {
  const accent = ACCENT.flow;
  // Over a date range the spending side is the books' accounts, so the flow adds up to the same net as the headline.
  const outAnnual = books ? books.annual : outbound.annual;
  const outGroups: [string, number, string][] = books ? books.groups : [["Vendors", outbound.vendors_annual, ACCENT.vendors], ["Obligations", outbound.obligations_annual, ACCENT.obligations], ["Other", outbound.other_annual, ACCENT.other]];
  const streams = useMemo(() => [...incomeStreams].filter((s) => s.annual > 0).sort((a, b) => b.annual - a.annual), [incomeStreams]);
  const data = useMemo(() => {
    const nodes: { name: string; color: string }[] = [];
    const links: { source: number; target: number; value: number }[] = [];
    streams.forEach((s, i) => nodes.push({ name: s.label, color: cycle(i) }));
    nodes.push({ name: "Gross Income", color: IN });
    const grossIdx = nodes.length - 1;
    streams.forEach((s, i) => links.push({ source: i, target: grossIdx, value: s.annual }));
    nodes.push({ name: "Expenses", color: OUT });
    const outIdx = nodes.length - 1;
    if (outAnnual > 0) links.push({ source: grossIdx, target: outIdx, value: outAnnual });
    if (net > 0) {
      nodes.push({ name: "Net", color: NET });
      links.push({ source: grossIdx, target: nodes.length - 1, value: net });
    }
    for (const [name, value, color] of outGroups) {
      if (value > 0) {
        nodes.push({ name, color });
        links.push({ source: outIdx, target: nodes.length - 1, value });
      }
    }
    return { nodes, links };
  }, [streams, outAnnual, outGroups, net]);
  const gross = streams.reduce((s, x) => s + x.annual, 0);
  const outParts: Part[] = [
    ...outGroups.map(([name, value, color]) => ({ key: name, label: name, value, color })),
    ...(net > 0 ? [{ key: "net", label: "Net", value: net, color: NET }] : []),
  ];
  const inParts: Part[] = streams.map((s, i) => ({ key: s.label, label: s.label, value: s.annual, color: cycle(i) }));
  if (streams.length === 0 && outAnnual <= 0) return null;
  return (
    <Region name="flow" accent={accent}>
      <RegionHead icon={ArrowLeftRight} title="Where the money flows" accent={accent} meta={<span data-sensitive>{fmtHero(gross)}/yr in · {fmtHero(outAnnual)}/yr out{books ? " · a year at this range's pace" : ""}</span>} />
      {/* Drawn at a fixed size and scaled by its viewBox to the card's width, so the first frame already has nodes: no
          measurement of the window is waited on. Shown from xl, where the scale keeps its labels at full size or larger. */}
      <div className="hidden xl:block w-full min-w-0 [&_.recharts-wrapper]:!w-full [&_.recharts-wrapper]:!h-auto [&_svg.recharts-surface]:w-full [&_svg.recharts-surface]:h-auto" data-sensitive data-flow="sankey">
        <Sankey width={SANKEY_W} height={SANKEY_H} data={data} node={<SankeyNode />} link={<SankeyLink />} nodePadding={36} margin={{ top: 24, bottom: 24, left: 210, right: 175 }}>
          <Tooltip contentStyle={{ backgroundColor: "var(--midnight)", border: "1px solid var(--line-2)", borderRadius: 6, color: "var(--bone)", fontFamily: "var(--mono)", fontSize: 12 }} formatter={(v: number) => fmtExact(v)} />
        </Sankey>
      </div>
      <div className="xl:hidden flex flex-col gap-4 min-w-0" data-flow="bars">
        <div className="min-w-0">
          <div className={CAPTION + " mb-1.5"}>Where a year&apos;s income comes from</div>
          <SegmentBar name="flow-in" parts={inParts} label={"Income by stream: " + inParts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} height={12} />
          <Legend parts={inParts} fmt={(v) => fmtHero(v)} className="mt-2" />
        </div>
        <div className="min-w-0">
          <div className={CAPTION + " mb-1.5"}>Where it goes</div>
          <SegmentBar name="flow-out" parts={outParts} label={"Where income goes: " + outParts.map((p) => p.label + " " + fmtHero(p.value)).join(", ")} height={12} />
          <Legend parts={outParts} fmt={(v) => fmtHero(v)} className="mt-2" />
        </div>
      </div>
    </Region>
  );
}

// ─── Text sections from the finance files (accounts, investments, goals, taxes, the plan) ───

/** **bold**, *emphasis*, [text](link) and plain words, inline. */
function inline(text: string, key: string | number): ReactNode {
  const parts = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").split(/(\*\*[^*]+\*\*)/g);
  return (
    <span key={key}>
      {parts.map((p, i) => {
        if (p.startsWith("**") && p.endsWith("**") && p.length > 4) return <strong key={i} className="text-halo font-bold">{p.slice(2, -2)}</strong>;
        const bits = p.split(/(\*[^*\s][^*]*?\*)/g);
        return (
          <span key={i}>
            {bits.map((b, j) => (b.length > 2 && b.startsWith("*") && b.endsWith("*") ? <em key={j} className="italic text-bone">{b.slice(1, -1)}</em> : <span key={j}>{b}</span>))}
          </span>
        );
      })}
    </span>
  );
}

// Table cells: figures, dates and codes in mono (kept on one line), words in the sans.
const FIGURE_LEAD = /^[~≈<>+\-−]?\s*[$€£¥]?\s*\d/;
function cellFont(ci: number, c: string): string {
  if (ci === 0) return c.trim().length <= 8 ? "font-semibold whitespace-nowrap" : "font-semibold";
  return FIGURE_LEAD.test(c.trim()) ? "font-mono text-[13px] whitespace-nowrap" : "font-sans text-[14px]";
}

/** A minimal markdown reader for the finance files: headings, bullets, pipe tables and paragraphs, as plain words. */
/** A cell that holds a figure worth drawing ("$1,200", "40%", "~300K"), not a date or a time. Pure. */
export function figureCell(c: string): number | null {
  const t = c.trim();
  if (!FIGURE_LEAD.test(t) || /^\d{4}-\d{2}/.test(t) || /^\d{1,2}:\d{2}/.test(t)) return null;
  return cellAmount(t);
}

/** A total row is drawn but never sets a column's scale. Pure. */
const isTotalRow = (r: string[]) => /^\s*(\*\*)?total\b/i.test(r[0] ?? "");

/**
 * The columns of a table worth drawing as bars: at least two figures, four in five of the column's cells figures (so a column
 * mixing "$9K" with "Unknown" stays words), each with the column's largest figure, total rows left out. Pure.
 */
export function figureColumns(rows: string[][]): Map<number, number> {
  const out = new Map<number, number>();
  const body = rows.filter((r) => !isTotalRow(r));
  const cols = Math.max(0, ...rows.map((r) => r.length));
  for (let ci = 1; ci < cols; ci++) {
    const cells = body.map((r) => (r[ci] ?? "").trim()).filter(Boolean);
    const figs = cells.map(figureCell).filter((v): v is number => v !== null);
    if (figs.length >= 2 && figs.length >= 0.8 * cells.length) out.set(ci, Math.max(...figs));
  }
  return out;
}

/** A status word's tone: alarm for what is critical or overdue, warning for what has not started, good for what is done. Pure. */
export function statusTone(word: string): string {
  const w = word.toLowerCase();
  if (/critical|overdue|blocked|fail|behind/.test(w)) return "var(--flare)";
  if (/not started|not documented|unknown|tbd|open|pending|planned/.test(w)) return "var(--warn)";
  if (/done|complete|paid|on track|funded|yes|active|current/.test(w)) return SERIES[2];
  return "var(--slate)";
}

export function PlanBody({ body, accent = ACCENT.plan, stackOver = 6, columnsAt }: { body: string; accent?: string; stackOver?: number; columnsAt?: "md" | "xl" }) {
  const lines = plainText(body).split("\n");
  // Each block carries a rough height (in lines) so a long section can be split into two balanced columns, a wide table
  // spanning both, a heading kept with what follows it.
  const blocks: Block[] = [];
  const add = (node: ReactNode, weight: number, wide = false, keepWithNext = false) => blocks.push({ node, weight, wide, keepWithNext });
  const words = (t: string) => 1 + Math.floor(t.length / 70);
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("|")) {
      const tbl: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) { tbl.push(lines[i]!.trim()); i++; }
      const cells = (l: string) => l.split("|").slice(1, -1).map((c) => c.replace(/\*\*/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim());
      const isSep = (l: string) => /^\|[\s|:-]+\|?$/.test(l);
      const rows = tbl.filter((l) => !isSep(l)).map(cells);
      if (rows.length) {
        const [head, ...rest] = rows;
        const cols = head!.length;
        const figures = figureColumns(rest);
        const statusCol = head!.findIndex((h) => /^status$/i.test(h.trim()));
        // A status column reads as capsules in their tones, with the counts of each status drawn above the table.
        const statuses: Part[] = [];
        if (statusCol > 0) {
          for (const r of rest) {
            const w = (r[statusCol] ?? "").trim();
            if (!w) continue;
            const p = statuses.find((x) => x.key === w.toLowerCase());
            if (p) p.value++; else statuses.push({ key: w.toLowerCase(), label: w, value: 1, color: statusTone(w) });
          }
        }
        const cellNode = (c: string, ci: number, r: string[]) => {
          if (ci === statusCol && c.trim()) return <Capsule color={statusTone(c)}>{c.trim()}</Capsule>;
          const max = figures.get(ci);
          const v = max ? figureCell(c) : null;
          if (!max || v === null || isTotalRow(r)) return inline(c, 0);
          return (
            <span className="inline-flex flex-col gap-1 min-w-[72px]">
              <span>{inline(c, 0)}</span>
              <span aria-hidden data-figure-bar className="block h-[4px] rounded-full" style={{ width: Math.max(4, (v / Math.max(1, max)) * 100) + "%", background: accent }} />
            </span>
          );
        };
        const statusBar = statuses.length > 0 ? (
          <div data-status-summary className="flex flex-col gap-1.5 mb-2 min-w-0">
            <SegmentBar name="status" parts={statuses} height={8} label={"By status: " + statuses.map((p) => p.value + " " + p.label).join(", ")} />
            <Legend parts={statuses} fmt={(v) => String(v)} />
          </div>
        ) : null;
        const table = (
          <table className="w-full text-[14px]" style={{ borderCollapse: "collapse" }}>
            <thead><tr>{head!.map((h, j) => <th key={j} className="text-left px-2 py-1.5 text-[12.5px] font-semibold text-pewter align-bottom" style={{ borderBottom: "1px solid " + tint(accent, 40) }}>{h}</th>)}</tr></thead>
            <tbody>{rest.map((r, ri) => (
              <tr key={ri}>{r.map((c, ci) => <td key={ci} className={"px-2 py-1.5 align-top " + (FIGURE_LEAD.test(c.trim()) ? "" : "[overflow-wrap:anywhere] ") + cellFont(ci, c)} style={{ color: ci === 0 ? "var(--bone)" : "var(--halo)", borderBottom: "1px solid var(--line-1)" }}>{cellNode(c, ci, r)}</td>)}</tr>
            ))}</tbody>
          </table>
        );
        // A wide table in a narrow card reads as one block per row: the first cell as its name, each other cell under its heading.
        const stacked = (
          <div className={"grid grid-cols-1 gap-x-8 " + (columnsAt && rest.length > 1 ? COLUMNS_CLASS[columnsAt] : "")}>
            {rest.map((r, ri) => (
              <div key={ri} data-table-row className="py-2 min-w-0" style={{ borderBottom: "1px solid var(--line-1)" }}>
                <div className="text-[14px] font-semibold text-bone">{inline(r[0] ?? "", 0)}</div>
                <div className="mt-0.5 text-[13px] leading-[20px]">
                  {r.slice(1).map((c, ci) => (c ? (
                    <span key={ci}><span className="text-pewter">{head![ci + 1]} </span><span className={FIGURE_LEAD.test(c.trim()) ? "font-mono text-halo whitespace-nowrap" : "text-ash"}>{inline(c, 0)}</span>{ci < r.length - 2 && <span aria-hidden className="text-slate">{"   ·   "}</span>}</span>
                  ) : null))}
                </div>
              </div>
            ))}
          </div>
        );
        add(
          <div key={key++} data-plan-table={cols} className="my-2 min-w-0">
            {statusBar}
            {cols > stackOver ? stacked : cols > 2 ? <><div className="hidden md:block">{table}</div><div className="md:hidden">{stacked}</div></> : table}
          </div>,
          rest.length * (cols > stackOver ? 2.2 : 1.4) + 1,
          // Every table of three or more columns spans the card: beside a short paragraph it left the other column half empty.
          cols > 2,
        );
      }
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      // A heading stays with its content; a heading followed straight by another (a list of names) can end a column.
      add(<h4 key={key++} className="mt-3 mb-1 text-[14px] font-bold" style={{ color: accent }}>{inline(heading[2]!, 0)}</h4>, 1.6, false, !!next && !/^#{1,6}\s/.test(next.trim()));
      i++;
      continue;
    }
    if (/^[-*]\s/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s/.test(lines[i]!.trim())) { items.push(lines[i]!.trim().slice(2)); i++; }
      // One block per bullet, so a long list can continue in the next column.
      for (const it of items) {
        add(
          <div key={key++} role="listitem" data-bullet className="flex gap-2 min-w-0 my-1 text-[14px] text-ash"><span aria-hidden className="w-1.5 h-1.5 rounded-full mt-[7px] shrink-0" style={{ background: accent }} /><span className="min-w-0 flex-1">{inline(it, 0)}</span></div>,
          words(it) + 0.3,
        );
      }
      continue;
    }
    if (trimmed && !/^-{3,}$/.test(trimmed)) add(<p key={key++} className="my-2 text-[14px] text-ash">{inline(trimmed, 0)}</p>, words(trimmed) + 0.6);
    i++;
  }
  if (!columnsAt) return <>{blocks.map((b) => b.node)}</>;
  return <>{balancedColumns(blocks, columnsAt)}</>;
}

interface Block { node: ReactNode; weight: number; wide: boolean; keepWithNext: boolean }

const COLUMNS_CLASS = { md: "md:grid-cols-2", xl: "xl:grid-cols-2" } as const;

/**
 * Blocks split into two columns of about the same height, in reading order: a wide block (a table) spans both and starts
 * a new split, and a column never ends on a heading. A plain grid, not CSS columns, so every renderer lays it out alike.
 */
function balancedColumns(blocks: Block[], at: "md" | "xl"): ReactNode[] {
  const out: ReactNode[] = [];
  let run: Block[] = [];
  let seg = 0;
  const flush = () => {
    if (run.length === 0) return;
    const total = run.reduce((s, b) => s + b.weight, 0);
    // A short run reads best as one block across the card.
    if (run.length === 1 || total < 5) { out.push(...run.map((b) => b.node)); run = []; return; }
    let cut = run.length, acc = 0, best = Infinity;
    for (let k = 1; k < run.length; k++) {
      acc += run[k - 1]!.weight;
      if (run[k - 1]!.keepWithNext) continue;
      const diff = Math.abs(total - 2 * acc);
      if (diff < best) { best = diff; cut = k; }
    }
    out.push(
      <div key={"seg-" + seg++} data-balanced-columns className={"grid gap-x-8 min-w-0 " + COLUMNS_CLASS[at]}>
        <div className="min-w-0">{run.slice(0, cut).map((b) => b.node)}</div>
        <div className="min-w-0">{run.slice(cut).map((b) => b.node)}</div>
      </div>,
    );
    run = [];
  };
  for (const b of blocks) {
    if (b.wide) { flush(); out.push(b.node); } else run.push(b);
  }
  flush();
  return out;
}

/** Where a preview of a body ends: after about six lines that say something, never in the middle of a table. */
export function previewEnd(lines: string[], want = 6): number {
  let said = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim()) said++;
    if (said >= want) {
      let end = i + 1;
      if (lines[i]!.trim().startsWith("|")) while (end < lines.length && lines[end]!.trim().startsWith("|")) end++;
      return end;
    }
  }
  return lines.length;
}

/** One section of a finance file as a card: its heading, the first lines, the rest behind one button. */
function BodyCard({ heading, body, accent, icon: Icon }: { heading: string; body: string; accent: string; icon?: LucideIcon }) {
  const [open, setOpen] = useState(false);
  const lines = body.split("\n");
  const end = previewEnd(lines, 9);
  const more = lines.slice(end).filter((l) => l.trim()).length;
  const said = lines.filter((l) => l.trim()).length;
  return (
    <div data-body-card={heading} className="min-w-0 rounded-md px-3.5 py-3 flex flex-col" style={{ background: tint(accent, 6), boxShadow: "inset 0 0 0 1px " + tint(accent, 16) }}>
      <div className="flex items-center gap-2 min-w-0">
        {Icon ? <Icon className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: accent }} /> : <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ background: accent }} />}
        <h3 className="text-[15px] font-bold text-halo min-w-0 flex-1">{plainText(heading)}</h3>
        <span className="ml-auto font-mono text-[12px] text-pewter whitespace-nowrap">{said} {said === 1 ? "line" : "lines"}</span>
      </div>
      <div data-sensitive className="min-w-0">
        <PlanBody body={open || more === 0 ? body : lines.slice(0, end).join("\n")} accent={accent} stackOver={6} columnsAt="md" />
      </div>
      {more > 0 && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="mt-1 self-start inline-flex items-center gap-1 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)]">
          {open ? "Show less" : "Show " + more + (more === 1 ? " more line" : " more lines")}
        </button>
      )}
    </div>
  );
}

const ACCOUNT_ICON: Record<string, LucideIcon> = {
  Banking: Landmark,
  Balances: Wallet,
  "Credit Cards": CreditCard,
  "Investment Accounts": PiggyBank,
  Investments: PiggyBank,
  "Account Processing": Receipt,
};

function parseSubheadings(body: string): string[] {
  return body.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.replace(/^###\s*/, ""));
}

/** An account list: each account a row, the notes under them behind one button. */
function AccountCard({ heading, body, subs, accent, icon: Icon }: { heading: string; body: string; subs: string[]; accent: string; icon?: LucideIcon }) {
  const [open, setOpen] = useState(false);
  const detail = body.split("\n").filter((l) => l.trim() && !l.startsWith("### ")).length;
  return (
    <div data-body-card={heading} className="min-w-0 rounded-md px-3.5 py-3" style={{ background: tint(accent, 6), boxShadow: "inset 0 0 0 1px " + tint(accent, 16) }}>
      <div className="flex items-center gap-2 mb-2 min-w-0">
        {Icon && <Icon className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: accent }} />}
        <h3 className="text-[15px] font-bold text-halo min-w-0 flex-1">{plainText(heading)}</h3>
        <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{subs.length} {subs.length === 1 ? "item" : "items"}</span>
      </div>
      {open ? (
        <div data-sensitive className="min-w-0"><PlanBody body={body} accent={accent} stackOver={6} columnsAt="md" /></div>
      ) : (
        <ul className="min-w-0 grid md:grid-cols-2 md:grid-flow-col gap-x-8" style={{ gridTemplateRows: "repeat(" + Math.ceil(subs.length / 2) + ", auto)" }} data-sensitive>
          {subs.map((s, j) => (
            <li key={j} data-account-row className="flex items-start gap-2 py-1 border-b border-line-1 min-w-0">
              <span aria-hidden className="w-1.5 h-1.5 rounded-full mt-[7px] shrink-0" style={{ background: accent }} />
              <span className="text-[13.5px] text-bone min-w-0 flex-1">{inline(plainText(s), 0)}</span>
            </li>
          ))}
        </ul>
      )}
      {detail > 0 && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="mt-2 inline-flex items-center gap-1 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)]">
          {open ? "Show the list" : "Show the notes · " + detail + (detail === 1 ? " line" : " lines")}
        </button>
      )}
    </div>
  );
}

function SectionRegion({ name, title, items, icon, accent, freshness, closed, cardIcon }: {
  name: string; title: string; items?: Section[]; icon: LucideIcon; accent: string; freshness?: FreshnessData; closed?: { notice: string; closedOn: string | null } | null; cardIcon?: (heading: string) => LucideIcon | undefined;
}) {
  if (!items || items.length === 0) return null;
  const sizes: Part[] = items.map((it, i) => ({ key: it.heading + i, label: plainText(it.heading), value: Math.max(1, it.body.split("\n").filter((l) => l.trim()).length), color: i % 2 ? tint(accent, 55) : accent }));
  return (
    <Region name={name} accent={accent}>
      <RegionHead icon={icon} title={title} accent={accent} meta={items.length + (items.length === 1 ? " section" : " sections")}
        actions={freshness ? <CardFreshness freshness={freshness} /> : undefined} />
      {closed && (
        <p className="text-[13px] mb-3 text-ash flex items-center gap-2 flex-wrap" data-testid="closed-accounts-note">
          <Capsule color="var(--warn)">
            Closed accounts{closed.closedOn ? " · " + fmtDateParts(closed.closedOn + "T12:00:00Z", { day: "numeric", month: "short", year: "numeric" }) : ""}
          </Capsule>
          <span>Last statement snapshot, historical. {plainText(closed.notice)}</span>
        </p>
      )}
      <div className="mb-3">
        <SegmentBar name={name} parts={sizes} label={title + ": " + sizes.map((p) => p.label + " " + p.value + " lines").join(", ")} height={6} />
      </div>
      {/* Each section is a full-width card whose text flows into columns, so no card sits beside a taller one half empty */}
      <div className="flex flex-col gap-3 min-w-0">
        {items.map((item, i) => {
          // Account lists name each account as a ### line; other sections keep their whole text.
          const subs = cardIcon ? parseSubheadings(item.body) : [];
          const CardIcon = cardIcon?.(item.heading);
          return (
            <div key={i} className="min-w-0">
              {subs.length > 0
                ? <AccountCard heading={item.heading} body={item.body} subs={subs} accent={accent} icon={CardIcon} />
                : <BodyCard heading={item.heading} body={item.body} accent={accent} icon={CardIcon} />}
            </div>
          );
        })}
      </div>
    </Region>
  );
}

const PERIOD_TABS: TabSpec<"monthly" | "annual">[] = [
  { id: "monthly", label: "Monthly" },
  { id: "annual", label: "Annual" },
];

export function OverallTab({ data, periodView, onPeriodChange, range = null }: { data: FinancesDataV2; periodView: "monthly" | "annual"; onPeriodChange: (v: "monthly" | "annual") => void; range?: MonthRange | null }) {
  const overall = data.overall;
  const books = overall?.history?.months ?? null;
  const h = range && overall ? headlineIn(data.income?.history, books, range, overall.effective_tax_rate) : null;
  const overallShown = overall && h ? { ...overall, net_pre_tax_monthly: Math.round(h.netMonthly), net_pre_tax_annual: Math.round(h.netMonthly * 12), net_post_tax_monthly: Math.round(h.netPostMonthly), net_post_tax_annual: Math.round(h.netPostMonthly * 12) } : overall;
  const TOPF = 4;
  const flowBooks = h ? { annual: h.outMonthly * 12, groups: [
    ...h.accounts.slice(0, TOPF).map((a, i): [string, number, string] => [a.label, a.monthly * 12, cycle(i + 2)]),
    ...(h.accounts.length > TOPF ? [["Everything else", h.accounts.slice(TOPF).reduce((s, a) => s + a.monthly, 0) * 12, ACCENT.other] as [string, number, string]] : []),
  ] } : null;
  const rangeIncome = h && range && data.income?.history ? incomeIn(data.income.history, range) : null;
  const flowStreams = rangeIncome ? rangeIncome.streams.map((s) => ({ label: s.label, annual: (s.total / Math.max(1, rangeIncome.covered)) * 12 })) : null;
  const rangedTrend: TrendPoint[] | null = range && books?.length ? books.filter((m) => inRange(m.month, range)).map((m) => ({ month: m.month, income: m.income, outbound: m.outbound, net: m.net })) : null;
  const income = data.income;
  const outbound = data.outbound;
  const sections = (
    <>
      {data.accounts && data.accounts.length > 0 && (
        <SectionRegion name="accounts" title="Accounts" items={data.accounts} icon={Landmark} accent={ACCENT.accounts}
          freshness={data.freshness_per_card?.accounts} cardIcon={(h) => ACCOUNT_ICON[h] ?? DollarSign} />
      )}
      <SectionRegion name="investments" title="Investments" items={data.investments} icon={PiggyBank} accent={ACCENT.investments}
        freshness={data.freshness_per_card?.investments} closed={data.investments_closed} />
      <div className="grid grid-cols-1 gap-6">
        <SectionRegion name="goals" title="Goals" items={data.goals} icon={Target} accent={ACCENT.goals} />
        <SectionRegion name="taxes" title="Taxes" items={data.taxes} icon={Receipt} accent={ACCENT.taxes} freshness={data.freshness_per_card?.taxes} />
      </div>
    </>
  );
  if (!overall || !income || !outbound) {
    return (
      <div className="flex flex-col gap-6">
        <QuietState name="net" accent={ACCENT.net} icon={CircleDollarSign} title="Overall"
          words="The overall picture needs income, expenses and the net from the books together, and one of them is not on file yet. The accounts and plans below still draw." />
        {sections}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="flex justify-end">
        <TabBar tabs={PERIOD_TABS} active={periodView} onChange={onPeriodChange} />
      </div>
      <div className="grid grid-cols-1 gap-6 items-stretch xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <OverallHero data={overallShown!} periodView={periodView} freshness={data.freshness_per_card?.overall ?? data.freshness} incomeMonthly={h ? h.incomeMonthly : income.monthly} />
        <TrendPanel trend={rangedTrend ?? overall.trend} title={rangedTrend && range ? "Income vs Expenses, " + range.label : undefined} />
      </div>
      <FlowPanel incomeStreams={flowStreams ?? income.streams} outbound={outbound} net={h ? h.netMonthly * 12 : overall.net_pre_tax_annual} books={flowBooks} />
      {sections}
    </div>
  );
}

// ─── The plan: the flywheel, the targets, the model ───

/** The flywheel as a loop: each stage a numbered node in its colour, arrows turning clockwise into the next. */
function FlywheelLoop({ stages }: { stages: { n: number; stage: string; text: string }[] }) {
  if (!stages.length) return null;
  const accent = ACCENT.flywheel;
  const S = 300, C = S / 2, R = 108;
  const step = 360 / stages.length;
  return (
    <Region name="flywheel" accent={accent}>
      <RegionHead icon={Repeat} title="The Flywheel" accent={accent} meta="↻ each turn spins the next" />
      <div className="grid gap-x-8 gap-y-5 lg:grid-cols-[300px_minmax(0,1fr)] items-center min-w-0">
        <svg data-flywheel={stages.length} viewBox={"0 0 " + S + " " + S} className="w-full max-w-[300px] mx-auto block" role="img" aria-label={"The flywheel: " + stages.map((s) => s.n + " " + s.stage).join(", then ")}>
          <title>{"The flywheel: " + stages.map((s) => s.stage).join(" → ")}</title>
          <circle cx={C} cy={C} r={R} fill={tint(accent, 5)} stroke={tint(accent, 22)} strokeWidth={10} />
          {stages.map((s, i) => {
            const a0 = i * step + 13, a1 = (i + 1) * step - 13;
            const [ex, ey] = arcPoint(C, C, R, a1);
            const ang = (a1 * Math.PI) / 180;
            const tx = Math.cos(ang), ty = Math.sin(ang), nx = Math.sin(ang), ny = -Math.cos(ang);
            const wing = (side: number) => (ex - tx * 7 + nx * 5 * side).toFixed(1) + " " + (ey - ty * 7 + ny * 5 * side).toFixed(1);
            return (
              <g key={"arc-" + s.n}>
                <path d={arcPath(C, C, R, a0, a1)} fill="none" stroke={cycle(i)} strokeWidth={3} strokeLinecap="round" />
                <path d={"M" + wing(1) + " L" + ex.toFixed(1) + " " + ey.toFixed(1) + " L" + wing(-1)} fill="none" stroke={cycle(i)} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
              </g>
            );
          })}
          {stages.map((s, i) => {
            const [x, y] = arcPoint(C, C, R, i * step);
            return (
              <g key={"node-" + s.n} data-flywheel-stage={s.stage}>
                <circle cx={x} cy={y} r={15} fill="var(--midnight)" stroke={cycle(i)} strokeWidth={2.5} />
                <text x={x} y={y + 4.5} textAnchor="middle" fontSize={13} fontWeight={700} fill={cycle(i)} fontFamily="var(--mono)">{s.n}</text>
              </g>
            );
          })}
          <text x={C} y={C - 4} textAnchor="middle" fontSize={20} fontWeight={300} fill="var(--halo)">{stages.length} stages</text>
          <text x={C} y={C + 18} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">one turn feeds the next</text>
        </svg>
        <div className="grid gap-3 sm:grid-cols-2 min-w-0">
          {stages.map((s, i) => (
            <div key={s.n} data-stage={s.n} className="min-w-0 rounded-md px-3 py-2.5" style={{ background: tint(cycle(i), 8), boxShadow: "inset 0 0 0 1px " + tint(cycle(i), 22) }}>
              <div className="flex items-center gap-2 mb-1 min-w-0">
                <span className="inline-flex items-center justify-center w-6 h-6 rounded-full font-mono text-[12.5px] font-bold shrink-0" style={{ background: tint(cycle(i), 20), color: cycle(i) }}>{s.n}</span>
                <span className="text-[15px] font-bold text-halo min-w-0 flex-1">{s.stage}</span>
                <span className="text-[15px] shrink-0" style={{ color: cycle(i + 1) }} aria-hidden>{i === stages.length - 1 ? "↻" : "→"}</span>
              </div>
              {(() => {
                // A stage's closing [bracket] names where it comes from; it reads as a source chip, not as text.
                const m = /^([\s\S]*?)\s*\[([^\]]+)\]\s*$/.exec(plainText(s.text));
                return (
                  <>
                    <p className="text-[13.5px] text-ash">{m ? m[1] : plainText(s.text)}</p>
                    {m && <div className="mt-1.5"><Capsule color={cycle(i)} title="Where this stage comes from"><span className="font-normal text-pewter">source</span> {m[2]}</Capsule></div>}
                  </>
                );
              })()}
            </div>
          ))}
        </div>
      </div>
    </Region>
  );
}

/** The first amount in a cell ("$1.2M", "40%", "~300K"), in its plain units; null when the cell holds none. */
export function cellAmount(c: string): number | null {
  const m = /([\d][\d,]*(?:\.\d+)?)\s*([KkMmBb%])?/.exec(c);
  if (!m) return null;
  const n = parseFloat(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] ?? "").toUpperCase();
  return unit === "K" ? n * 1e3 : unit === "M" ? n * 1e6 : unit === "B" ? n * 1e9 : n;
}

function TargetsPanel({ targets }: { targets: { headers: string[]; rows: string[][] } }) {
  const accent = ACCENT.targets;
  const col = (name: string) => targets.headers.findIndex((h) => h.trim().toLowerCase() === name);
  const nowAt = col("now"), goalAt = col("goal");
  return (
    <Region name="targets" accent={accent}>
      <RegionHead icon={Target} title="Targets" accent={accent} meta={String(targets.rows.length)} />
      <div className="hidden md:block">
        <table className="w-full text-[14px]" style={{ borderCollapse: "collapse" }}>
          <thead>
            <tr>{targets.headers.map((h, j) => <th key={j} className="text-left px-2 py-2 text-[12.5px] font-semibold text-pewter" style={{ borderBottom: "1px solid " + tint(accent, 40) }}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {targets.rows.map((r, ri) => {
              const now = nowAt >= 0 ? cellAmount(r[nowAt] ?? "") : null;
              const goal = goalAt >= 0 ? cellAmount(r[goalAt] ?? "") : null;
              const frac = now !== null && goal !== null && goal > 0 ? now / goal : null;
              return (
                <tr key={ri} data-target-row={ri}>
                  {r.map((c, ci) => (
                    <td key={ci} className={"px-2 py-2 align-top " + cellFont(ci, c)} style={{ color: ci === 0 ? "var(--bone)" : "var(--halo)", borderBottom: "1px solid var(--line-1)" }}>
                      {plainText(c)}
                      {ci === nowAt && frac !== null && (
                        <div className="mt-1 flex items-center gap-2 min-w-[90px]" title={Math.round(frac * 100) + "% of the goal"}>
                          <ShareBar frac={frac} color={frac >= 1 ? IN : accent} name="target" />
                          <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{Math.round(frac * 100)}%</span>
                        </div>
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="md:hidden flex flex-col" data-targets-stacked>
        {targets.rows.map((r, ri) => {
          const now = nowAt >= 0 ? cellAmount(r[nowAt] ?? "") : null;
          const goal = goalAt >= 0 ? cellAmount(r[goalAt] ?? "") : null;
          const frac = now !== null && goal !== null && goal > 0 ? now / goal : null;
          return (
            <div key={ri} className="py-2.5 border-b border-line-1 last:border-b-0 min-w-0">
              <div className="text-[14px] font-semibold text-bone">{plainText(r[0] ?? "")}</div>
              <div className="mt-0.5 text-[13px] leading-[20px]">
                {r.slice(1).map((c, ci) => (c ? <span key={ci}><span className="text-pewter">{targets.headers[ci + 1]} </span><span className="text-halo">{plainText(c)}</span>{ci < r.length - 2 && <span aria-hidden className="text-slate">{"   ·   "}</span>}</span> : null))}
              </div>
              {frac !== null && (
                <div className="mt-1.5 flex items-center gap-2"><ShareBar frac={frac} color={frac >= 1 ? IN : accent} name="target" /><span className="font-mono text-[12px] text-pewter whitespace-nowrap">{Math.round(frac * 100)}%</span></div>
              )}
            </div>
          );
        })}
      </div>
    </Region>
  );
}

export function PlanTab({ data }: { data: FinancesDataV2 }) {
  const plan = data.plan;
  const sample = useFinanceSample();
  if (!plan || !plan.present) {
    return (
      <QuietState name="plan" accent={ACCENT.plan} icon={TrendingUp} title="Plan"
        words="No financial plan is written yet. When there is one, its sections, targets and any loop of stages draw here." />
    );
  }
  const special = /^(flywheel|targets)$/i;
  const about = plan.sections.find((s) => /^about/i.test(s.heading));
  const rest = plan.sections.filter((s) => !special.test(s.heading) && !/^about/i.test(s.heading));
  return (
    <div className="flex flex-col gap-6">
      {!sample && (
        <div className="flex justify-end">
          <CardFreshness freshness={data.freshness_per_card?.plan} />
        </div>
      )}
      {about && (
        <Region name="about" accent={ACCENT.about}>
          <RegionHead icon={Sparkles} title={plainText(about.heading)} accent={ACCENT.about} />
          <PlanBody body={about.body} accent={ACCENT.about} />
        </Region>
      )}
      <FlywheelLoop stages={plan.flywheel} />
      {plan.targets && <TargetsPanel targets={plan.targets} />}
      <div className="flex flex-col gap-6">
        {rest.map((s, i) => (
          <Region key={i} name={"plan-" + i} accent={cycle(i + 3)}>
            <RegionHead icon={Layers} title={plainText(s.heading)} accent={cycle(i + 3)} />
            <div className="min-w-0"><PlanBody body={s.body} accent={cycle(i + 3)} columnsAt="xl" /></div>
          </Region>
        ))}
      </div>
    </div>
  );
}
