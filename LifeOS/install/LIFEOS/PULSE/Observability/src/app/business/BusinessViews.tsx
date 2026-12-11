"use client";
// The views of /business (Pulse ISA ISC-839, ISC-840): the month's revenue, the accounts behind it, how fast deals
// close, how the month landed week by week, where the money comes from, what each product sold for, the month-over-
// month baseline and the company profile, each drawn as marks in theme colours with its own accent, in the vocabulary
// of /work and /life (regions, rings, segment bars, pips, capsules). Every view takes its data as props, so
// tests/glow-business.test.tsx renders them without a server; page.tsx only fetches and mounts them.
// Colours are theme variables only (HALO-13): series colours for accents and products, flare and warn for alarms.
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  Building2,
  Users,
  Timer,
  CalendarRange,
  PieChart,
  Tags,
  GitCompareArrows,
  FolderClosed,
  FileText,
  ChevronDown,
  ChevronRight,
  type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleChip from "@/components/SampleChip";
import { sampleOf } from "@/lib/samples";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { Donut } from "@/app/life/LifeViews";
import {
  dollars,
  metric,
  parseBlocks,
  productFor,
  reportEmpty,
  type Account,
  type BusinessData,
  type BusinessReport,
  type PriceGroup,
  type Product,
  type Profile,
  type Section,
  type Split,
  type SpeedBucket,
  type Week,
} from "./businessReport";

// ────────── Accents ──────────

/** Each section's accent. Series 1 is the body-text tone and series 7 reads as an alarm, so neither marks a section. */
export const ACCENT = {
  month: SERIES[3],
  accounts: SERIES[2],
  speed: SERIES[5],
  weeks: SERIES[1],
  segments: SERIES[7],
  pricing: SERIES[4],
  baseline: "var(--hand)",
  profile: "var(--pewter)",
  report: SERIES[1],
} as const;

/** A product's colour by its rank, the same order /life's Business card draws its donut in. */
const CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export const productColor = (i: number) => (i < 0 ? "var(--slate)" : CYCLE[(i + 1) % CYCLE.length]!);

const CAPTION = "text-[12.5px] font-semibold text-pewter";
const short = (n: number) => (n >= 1000 ? "$" + (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "") + "K" : "$" + Math.round(n));
const pctText = (n: number | null) => (n === null ? "" : (Number.isInteger(n) ? String(n) : n.toFixed(1)) + "%");

// ────────── Marks ──────────

/** A coloured section: a glass card with an accent line along its top and a faint wash of the accent. */
function Region({ name, accent, children, className }: { name: string; accent: string; children: ReactNode; className?: string }) {
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative overflow-hidden flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {children}
      </Panel>
    </section>
  );
}

/** True while the page draws the shipped sample report (Pulse ISA F67): each card then says Sample in its own header. */
const SampledCtx = createContext(false);

/** A region's heading: the icon on a wash of the accent, the title, a Sample chip on a sampled page, and a short reading at the right. */
function RegionHead({ icon: Icon, title, accent, meta }: { icon: LucideIcon; title: ReactNode; accent: string; meta?: ReactNode }) {
  const sampled = useContext(SampledCtx);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
      <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
        <Icon className="w-4 h-4" strokeWidth={1.8} />
      </span>
      <h2 className="text-[17px] font-bold text-halo leading-tight">{title}</h2>
      {sampled && <SampleChip />}
      {meta && <span className="ml-auto font-mono text-[12.5px] text-pewter">{meta}</span>}
    </div>
  );
}

/** A word in a colour on a faint wash of it. */
function Capsule({ color, children, title, dashed = false }: { color: string; children: ReactNode; title?: string; dashed?: boolean }) {
  return (
    <span
      title={title}
      className="inline-flex items-start gap-1.5 max-w-full min-w-0 rounded-[10px] px-2 py-px text-[12px] font-semibold leading-[18px] [overflow-wrap:anywhere]"
      style={{ color, backgroundColor: tint(color, dashed ? 4 : 14), boxShadow: dashed ? "none" : "inset 0 0 0 1px " + tint(color, 30), border: dashed ? "1px dashed " + tint(color, 55) : undefined }}
    >
      {children}
    </span>
  );
}

/** A share of a whole as a bar on the lead track. */
function Bar({ frac, color, height = 6, glow = false }: { frac: number; color: string; height?: number; glow?: boolean }) {
  const w = Math.max(0, Math.min(1, frac));
  return (
    <span aria-hidden className="block w-full rounded-full overflow-hidden" style={{ height, background: "var(--lead)" }}>
      <span className="block h-full rounded-full" style={{ width: (w * 100).toFixed(2) + "%", background: color, boxShadow: glow ? "0 0 8px " + tint(color, 55) : undefined }} />
    </span>
  );
}

/** A report's deal counts in the multiplication sign: "Acme (27d x4)" reads "Acme (27d ×4)", and "(x2)" reads "(×2)". Pure. */
export function timesSign(text: string): string {
  return text.replace(/\(([^)]*)\)/g, (_, inside: string) => "(" + inside.replace(/(^|\s)x\s*(\d+)\b/gi, "$1×$2") + ")");
}

/** A count as a row of pips. */
function Pips({ n, color, name }: { n: number; color: string; name: string }) {
  return (
    <span data-pips={name} data-count={n} aria-hidden className="inline-flex items-center gap-[3px]">
      {Array.from({ length: Math.min(n, 24) }, (_, k) => (
        <span key={k} className="block w-[6px] h-[6px] rounded-full" style={{ background: color }} />
      ))}
    </span>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
function SegmentBar({ parts, label, name, height = 10 }: { parts: { key: string; label: string; value: number; color: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-[2px] w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label} style={{ width: (p.value / Math.max(1, total)) * 100 + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** Notes as accent-dashed lines; a "Label: words" note has its label set in bold. */
function Notes({ notes, accent, name }: { notes: string[]; accent: string; name: string }) {
  if (notes.length === 0) return null;
  return (
    <ul data-notes={name} className="flex flex-col gap-1.5 min-w-0">
      {notes.map((n, i) => {
        const m = n.match(/^([A-Z][\w\s]{1,28}):\s+(.*)$/);
        return (
          <li key={i} className="relative pl-4 text-[13.5px] text-ash leading-snug" data-sensitive>
            <span aria-hidden className="absolute left-0 top-[0.62em] block h-[2px] w-2 rounded-full" style={{ background: accent }} />
            {m ? (<><span className="font-semibold text-bone">{m[1]}:</span> {m[2]}</>) : n}
          </li>
        );
      })}
    </ul>
  );
}

/** A label over a value in a colour on a wash of it, with an optional line under it. */
function Tile({ k, v, c, sub }: { k: string; v: string; c: string; sub?: string | null }) {
  return (
    <div data-tile={k} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }} data-sensitive>
      <div className="font-mono text-[12px] text-pewter">{k}</div>
      <div className="font-mono text-[17px] font-semibold tabular-nums" style={{ color: c }}>{v}</div>
      {sub && <div className="text-[12.5px] text-ash leading-snug mt-0.5">{sub}</div>}
    </div>
  );
}

// ────────── The month: revenue as a ring of products ──────────

const pt = (c: number, r: number, phi: number) => [c + r * Math.sin((phi * Math.PI) / 180), c - r * Math.cos((phi * Math.PI) / 180)] as const;
const arcPath = (c: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = pt(c, r, a0), [x1, y1] = pt(c, r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

/** The month's revenue as one lap: each product an arc as long as its share, largest from twelve; ticks every 10%. */
export function RevenueRing({ products, total, month, sub }: { products: Product[]; total: string | null; month: string | null; sub?: string }) {
  const S = 280, C = S / 2, R = 108;
  const sum = products.reduce((s, p) => s + p.revenue, 0);
  const gap = products.length > 1 ? 1.6 : 0;
  let at = 0;
  const label = "Revenue " + (month ? "for " + month + " " : "") + (total ?? dollars(sum)) + ": " + products.map((p) => p.name + " " + dollars(p.revenue)).join(", ");
  return (
    <svg data-revenue-ring={products.length} viewBox={"0 0 " + S + " " + S} className="w-full h-auto block max-w-[300px] mx-auto" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={C} cy={C} r={R} fill="none" stroke="var(--lead)" strokeWidth={24} />
      {Array.from({ length: 10 }, (_, k) => {
        const [x0, y0] = pt(C, R + 16, k * 36), [x1, y1] = pt(C, R + (k % 5 === 0 ? 26 : 21), k * 36);
        return <line key={k} x1={x0} y1={y0} x2={x1} y2={y1} stroke={k % 5 === 0 ? "var(--halo)" : "var(--ash)"} strokeOpacity={k % 5 === 0 ? 0.9 : 0.4} strokeWidth={k % 5 === 0 ? 2 : 1} />;
      })}
      {sum > 0 && products.map((p, i) => {
        const span = (p.revenue / sum) * 360;
        const a0 = at + gap / 2, a1 = at + span - gap / 2;
        at += span;
        const color = productColor(i);
        if (a1 - a0 >= 359) return <circle key={p.name} data-arc={p.name} cx={C} cy={C} r={R} fill="none" stroke={color} strokeWidth={24} />;
        return (
          <path key={p.name} data-arc={p.name} d={arcPath(C, R, a0, Math.max(a0 + 0.8, a1))} fill="none" stroke={color} strokeWidth={24}
            style={i === 0 ? { filter: "drop-shadow(0 0 6px " + tint(color, 55) + ")" } : undefined}>
            <title>{p.name + " · " + dollars(p.revenue) + (p.pct !== null ? " · " + pctText(p.pct) : "")}</title>
          </path>
        );
      })}
      <text x={C} y={C - 2} textAnchor="middle" fontSize={(total ?? "").length > 8 ? 34 : 38} fontWeight={300} fill="var(--halo)">{total ?? dollars(sum)}</text>
      <text x={C} y={C + 22} textAnchor="middle" fontSize={12.5} fontWeight={600} fill="var(--ash)">{month ? month + " revenue" : "revenue"}</text>
      {sub && <text x={C} y={C + 41} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">{sub}</text>}
    </svg>
  );
}

/** One product: its name and money, its share as a bar, its deals as pips and its price range. */
function ProductRows({ products }: { products: Product[] }) {
  const max = Math.max(1, ...products.map((p) => p.revenue));
  return (
    <ul data-products={products.length} className="flex flex-col gap-3.5 min-w-0">
      {products.map((p, i) => {
        const c = productColor(i);
        return (
          <li key={p.name} data-product={p.name} className="flex flex-col gap-1 min-w-0" data-sensitive>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 min-w-0">
              <span className="inline-flex items-baseline gap-2 min-w-0">
                <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0 self-center" style={{ background: c }} />
                <span className={"text-[14.5px] leading-snug " + (i === 0 ? "font-bold text-halo" : "font-semibold text-bone")}>{p.name}</span>
              </span>
              <span className="font-mono text-[13.5px] tabular-nums whitespace-nowrap">
                <span className="text-halo font-semibold">{dollars(p.revenue)}</span>
                {p.pct !== null && <span className="text-pewter"> · {pctText(p.pct)}</span>}
              </span>
            </div>
            <Bar frac={p.revenue / max} color={c} height={7} glow={i === 0} />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[12px] text-pewter">
              {p.deals !== null && <span className="inline-flex items-center gap-1.5"><Pips n={p.deals} color={c} name={p.name} />{p.deals} {p.deals === 1 ? "deal" : "deals"}</span>}
              {p.avg !== null && <span>avg {dollars(p.avg)}</span>}
              {p.low !== null && p.high !== null && p.high !== p.low && <span>{dollars(p.low)} – {dollars(p.high)}</span>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

const KNOWN_METRIC = /total revenue|deals closed|unique accounts/i;

/** The month at a glance: the revenue ring, the deal tiles, every product's share and what stands out. */
export function MonthRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.month;
  const total = metric(report, /total revenue/i)?.value ?? null;
  const deals = metric(report, /deals closed|deal count/i)?.value;
  const accounts = metric(report, /unique accounts|^accounts/i)?.value;
  const sub = [deals && deals + " deals", accounts && accounts + " accounts"].filter(Boolean).join(" · ");
  const tiles = report.metrics.filter((m) => !KNOWN_METRIC.test(m.label)).map((m) => {
    const who = m.value.match(/\(([^)]+)\)\s*$/)?.[1] ?? null;
    const v = who ? m.value.replace(/\s*\([^)]+\)\s*$/, "") : m.value;
    const k = m.label.replace(/^average deal/i, "avg deal").replace(/single deal$/i, "deal").toLowerCase();
    const c = /largest/i.test(m.label) ? SERIES[2] : /smallest/i.test(m.label) ? SERIES[7] : a;
    return { k, v, c, sub: who };
  });
  return (
    <Region name="month" accent={a}>
      <RegionHead icon={Building2} title={report.month ? report.month : "The latest month"} accent={a} meta={sub || undefined} />
      <div className="grid gap-6 sm:grid-cols-[minmax(0,300px)_minmax(0,1fr)] items-center min-w-0">
        {report.products.length > 0 ? (
          <figure className="min-w-0 w-full max-w-[300px] mx-auto" data-sensitive>
            <RevenueRing products={report.products} total={total} month={report.month} sub={sub || undefined} />
            <figcaption className={CAPTION + " text-center mt-1"}>each arc a product&apos;s share · ticks every 10%</figcaption>
          </figure>
        ) : total ? (
          <div className="font-sans font-light text-[44px] text-halo tabular-nums" data-sensitive>{total}</div>
        ) : null}
        {tiles.length > 0 && (
          <div data-month-tiles={tiles.length} className="grid grid-cols-2 gap-2.5 min-w-0 [&>*:last-child:nth-child(odd)]:col-span-2">
            {tiles.map((t) => <Tile key={t.k} {...t} />)}
          </div>
        )}
      </div>
      {report.products.length > 0 && <ProductRows products={report.products} />}
      {report.productNotes.length > 0 && (
        <div className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)]">
          <div className={CAPTION}>What stands out</div>
          <Notes notes={report.productNotes} accent={a} name="products" />
        </div>
      )}
    </Region>
  );
}

// ────────── Accounts ──────────

function AccountRow({ acc, i, max, products }: { acc: Account; i: number; max: number; products: Product[] }) {
  const a = ACCENT.accounts;
  const lit = i < 2;
  return (
    <li data-account={acc.name} className="grid grid-cols-[26px_minmax(0,1fr)_auto] gap-x-3 items-start min-w-0" data-sensitive>
      <span className="inline-flex items-center justify-center w-[24px] h-[24px] rounded-full font-mono text-[12px] font-semibold mt-[1px]"
        style={lit ? { background: a, color: "var(--void)" } : { background: tint(a, 12), color: a, boxShadow: "inset 0 0 0 1px " + tint(a, 30) }}>
        {acc.rank ?? i + 1}
      </span>
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <span className={"text-[14.5px] leading-snug " + (lit ? "font-bold text-halo" : "font-semibold text-bone")}>{acc.name}</span>
          {acc.type && <Capsule color={/bundle/i.test(acc.type) ? a : "var(--pewter)"}>{acc.type}</Capsule>}
        </div>
        <Bar frac={acc.revenue / max} color={lit ? a : tint(a, 60)} height={6} glow={i === 0} />
        {acc.products.length > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-0.5">
            {acc.products.map((label) => {
              const p = productFor(label, products);
              return (
                <span key={label} data-bought={p.name} className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px] text-ash">
                  <span aria-hidden className="w-2 h-2 rounded-[2px] shrink-0" style={{ background: productColor(p.index) }} />
                  <span>{p.name}</span>
                  {p.times > 1 && <span className="font-mono text-pewter">×{p.times}</span>}
                </span>
              );
            })}
          </div>
        )}
      </div>
      <div className="text-right font-mono tabular-nums whitespace-nowrap">
        <div className="text-[13.5px] text-halo font-semibold">{dollars(acc.revenue)}</div>
        {acc.pct !== null && <div className="text-[12px] text-pewter">{pctText(acc.pct)}</div>}
      </div>
    </li>
  );
}

/** Bundles against single-product accounts: one bar split by revenue, each side's accounts and average. */
function SplitBar({ splits, notes }: { splits: Split[]; notes: string[] }) {
  if (splits.length === 0) return null;
  const a = ACCENT.accounts;
  const colors = [a, SERIES[5], SERIES[3], SERIES[4]];
  const parts = splits.map((s, i) => ({ key: s.label, label: s.label + " " + pctText(s.pct) + " of revenue", value: s.revenue ?? s.pct ?? 0, color: colors[i % colors.length]! }));
  return (
    <div data-splits={splits.length} className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)] min-w-0">
      <div className={CAPTION}>Bundles and single products</div>
      <SegmentBar name="bundle" parts={parts} label={splits.map((s) => s.label + " " + pctText(s.pct)).join(", ")} height={12} />
      <div className="grid gap-2 sm:grid-cols-2 min-w-0">
        {splits.map((s, i) => (
          <div key={s.label} data-split={s.label} className="flex flex-col min-w-0" data-sensitive>
            <div className="flex flex-wrap items-center gap-x-1.5 text-[13.5px] font-semibold text-bone">
              <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ background: parts[i]!.color }} />
              <span className="whitespace-nowrap">{s.label}</span>
              {s.detail && <span className="whitespace-nowrap text-pewter font-medium">({s.detail})</span>}
            </div>
            <span className="font-mono text-[12.5px] text-ash">
              {[s.accounts !== null && s.accounts + " accounts", s.revenue !== null && dollars(s.revenue), s.pct !== null && pctText(s.pct)].filter(Boolean).join(" · ")}
            </span>
            {s.avg !== null && <span className="font-mono text-[12.5px] text-pewter">{dollars(s.avg)} per account</span>}
          </div>
        ))}
      </div>
      <Notes notes={notes} accent={a} name="splits" />
    </div>
  );
}

/** Who paid: each account ranked with its share as a bar and what it bought, the top two lit, and how concentrated it is. */
export function AccountsRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.accounts;
  const accs = report.accounts;
  if (accs.length === 0 && report.splits.length === 0) return null;
  const max = Math.max(1, ...accs.map((x) => x.revenue));
  const top2 = accs.slice(0, 2).reduce((s, x) => s + (x.pct ?? 0), 0);
  const parts = accs.map((x, i) => ({ key: x.name, label: x.name + " " + pctText(x.pct), value: x.revenue, color: i < 2 ? a : tint(a, Math.max(18, 52 - i * 5)) }));
  return (
    <Region name="accounts" accent={a}>
      <RegionHead icon={Users} title="Accounts" accent={a} meta={accs.length ? accs.length + " accounts" + (top2 > 0 ? " · top 2 " + pctText(Math.round(top2 * 10) / 10) : "") : undefined} />
      {accs.length > 1 && <SegmentBar name="accounts" parts={parts} label={"Revenue by account: " + accs.map((x) => x.name + " " + pctText(x.pct)).join(", ")} height={12} />}
      {accs.length > 0 && (
        <ol data-accounts={accs.length} className="flex flex-col gap-3 min-w-0">
          {accs.map((acc, i) => <AccountRow key={acc.name} acc={acc} i={i} max={max} products={report.products} />)}
        </ol>
      )}
      <Notes notes={report.accountNotes} accent={a} name="accounts" />
      <SplitBar splits={report.splits} notes={report.splitNotes} />
    </Region>
  );
}

// ────────── Deal speed ──────────

/** Every deal as a dot on a days-to-close line, stacked where an account closed several; the average and median marked. */
function CycleStrip({ speed, avg, median }: { speed: SpeedBucket[]; avg: number | null; median: number | null }) {
  const a = ACCENT.speed;
  const deals = speed.flatMap((b, bi) => b.who.filter((w) => w.days !== null).map((w) => ({ ...w, days: w.days!, bi })));
  if (deals.length === 0) return null;
  const maxDays = Math.max(1, ...deals.map((d) => d.days));
  const at = (d: number) => (d / maxDays) * 100;
  const tone = [SERIES[2], a, SERIES[3]];
  const stacks = new Map<number, number>();
  const dots = deals.flatMap((d) => Array.from({ length: d.count }, (_, k) => {
    const level = stacks.get(d.days) ?? 0;
    stacks.set(d.days, level + 1);
    return { key: d.name + k, name: d.name, days: d.days, level, color: tone[d.bi % tone.length]! };
  }));
  const tall = Math.max(...dots.map((d) => d.level)) + 1;
  return (
    <div data-cycle-strip={dots.length} className="flex flex-col gap-1 min-w-0" role="img"
      aria-label={"Days from created to closed: " + deals.map((d) => d.name + " " + d.days + " days" + (d.count > 1 ? " ×" + d.count : "")).join(", ")}>
      <div className="relative mx-2" style={{ height: 20 + tall * 11 }}>
        {avg !== null && (
          <span aria-hidden className="absolute top-0 bottom-0 w-px" style={{ left: at(avg) + "%", background: tint("var(--halo)", 55) }} />
        )}
        {median !== null && (
          <span aria-hidden className="absolute top-0 bottom-0 w-px border-l border-dashed" style={{ left: at(median) + "%", borderColor: tint("var(--halo)", 45) }} />
        )}
        <span aria-hidden className="absolute left-0 right-0 bottom-[3px] h-[2px] rounded-full" style={{ background: "var(--lead)" }} />
        {dots.map((d) => (
          <span key={d.key} title={d.name + " · " + d.days + " days"} className="absolute w-[9px] h-[9px] rounded-full -translate-x-1/2"
            style={{ left: at(d.days) + "%", bottom: 8 + d.level * 11, background: d.color, boxShadow: "0 0 0 1.5px var(--void)" }} />
        ))}
      </div>
      <div className="relative h-[16px] mx-2 font-mono text-[12px] text-pewter">
        <span className="absolute left-0">0d</span>
        <span className="absolute right-0">{maxDays}d</span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12px] text-ash">
        {avg !== null && <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block w-3 h-px" style={{ background: "var(--halo)" }} />average {avg}d</span>}
        {median !== null && <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block w-3 border-t border-dashed" style={{ borderColor: "var(--halo)" }} />median {median}d</span>}
      </div>
    </div>
  );
}

/** How fast deals close: each speed band's deals as pips and revenue as a bar, every deal on a days line, the cycle numbers. */
export function SpeedRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.speed;
  if (report.speed.length === 0) return null;
  const tone = [SERIES[2], a, SERIES[3]];
  const maxRev = Math.max(1, ...report.speed.map((b) => b.revenue ?? 0));
  const days = (re: RegExp) => {
    const m = report.cycle.find((c) => re.test(c.label));
    const n = m?.value.match(/\d+/);
    return n ? parseInt(n[0], 10) : null;
  };
  return (
    <Region name="speed" accent={a}>
      <RegionHead icon={Timer} title="Deal speed" accent={a} meta="created → closed" />
      <ul data-speed={report.speed.length} className="flex flex-col gap-3 min-w-0">
        {report.speed.map((b, i) => (
          <li key={b.label} data-speed-band={b.label} className="flex flex-col gap-1 min-w-0" data-sensitive>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 min-w-0">
              <span className="text-[14.5px] font-semibold text-bone">{b.label}{b.detail && <span className="font-mono text-[12px] text-pewter font-normal"> {b.detail}</span>}</span>
              {b.revenue !== null && <span className="font-mono text-[13px] text-halo tabular-nums">{dollars(b.revenue)}</span>}
            </div>
            <Bar frac={(b.revenue ?? 0) / maxRev} color={tone[i % tone.length]!} height={6} />
            {b.deals !== null && <span className="inline-flex items-center gap-1.5 font-mono text-[12px] text-pewter whitespace-nowrap"><Pips n={b.deals} color={tone[i % tone.length]!} name={b.label} />{b.deals} deals</span>}
            {b.whoText && <div className="text-[12.5px] text-ash leading-snug">{timesSign(b.whoText)}</div>}
          </li>
        ))}
      </ul>
      <CycleStrip speed={report.speed} avg={days(/average|mean/i)} median={days(/median/i)} />
      {report.cycle.length > 0 && (
        <div data-cycle={report.cycle.length} className="grid grid-cols-2 gap-2 min-w-0 [&>*:last-child:nth-child(odd)]:col-span-2">
          {report.cycle.map((c) => {
            const who = c.value.match(/\(([^)]+)\)\s*$/)?.[1] ?? null;
            return <Tile key={c.label} k={c.label.toLowerCase()} v={who ? c.value.replace(/\s*\([^)]+\)\s*$/, "") : c.value} c={a} sub={who} />;
          })}
        </div>
      )}
      <Notes notes={report.speedNotes} accent={a} name="speed" />
    </Region>
  );
}

// ────────── The month by week ──────────

/** Each week's revenue as a column, the running total as a line over them. */
export function WeeksRegion({ report, className }: { report: BusinessReport; className?: string }) {
  const a = ACCENT.weeks;
  const weeks: Week[] = report.weeks;
  if (weeks.length === 0) return null;
  const maxW = Math.max(1, ...weeks.map((w) => w.revenue));
  const end = Math.max(1, ...weeks.map((w) => w.cumulative ?? 0));
  const n = weeks.length;
  const line = weeks.map((w, i) => ((i + 0.5) / n) * 100 + "," + (100 - ((w.cumulative ?? 0) / end) * 100)).join(" ");
  return (
    <Region name="weeks" accent={a} className={className}>
      <RegionHead icon={CalendarRange} title={report.month ? report.month + " by week" : "By week"} accent={a} meta={weeks.length + " weeks"} />
      <div data-weeks={n} className="flex flex-col gap-2 flex-1 min-h-[220px] min-w-0" role="img"
        aria-label={"Revenue by week: " + weeks.map((w) => w.label + " " + dollars(w.revenue) + (w.cumulative !== null ? ", running " + dollars(w.cumulative) : "")).join("; ")}>
        <div className="relative flex-1 min-h-[160px]">
          <div className="absolute inset-0 flex items-end gap-3">
            {weeks.map((w) => (
              <div key={w.label} data-week={w.label} className="flex-1 h-full flex flex-col justify-end items-center gap-1 min-w-0" data-sensitive>
                <span className="font-mono text-[12.5px] text-halo tabular-nums whitespace-nowrap">{w.revenue > 0 ? short(w.revenue) : "$0"}</span>
                <span className="block w-full max-w-[64px] rounded-t-md" style={{ height: Math.max(2, (w.revenue / maxW) * 70) + "%", background: w.revenue > 0 ? "linear-gradient(180deg, " + a + ", " + tint(a, 45) + ")" : "var(--lead)" }} />
              </div>
            ))}
          </div>
          <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 w-full h-full overflow-visible">
            <polyline points={line} fill="none" stroke="var(--hand)" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          </svg>
        </div>
        <div className="flex gap-3">
          {weeks.map((w) => (
            <div key={w.label} className="flex-1 min-w-0 text-center">
              <div className="text-[12.5px] font-semibold text-bone">{w.label}</div>
              {w.range && <div className="font-mono text-[12px] text-pewter">{w.range}</div>}
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-1 min-w-0">
        {weeks.map((w) => (
          <div key={w.label} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 text-[12.5px] min-w-0" data-sensitive>
            <span className="text-ash">{w.label}{w.dates ? <span className="text-pewter"> · closed {w.dates}</span> : <span className="text-pewter"> · nothing closed</span>}</span>
            <span className="font-mono text-pewter whitespace-nowrap">running <span style={{ color: "var(--hand)" }}>{w.cumulativeText || "—"}</span></span>
          </div>
        ))}
      </div>
      <Notes notes={report.weekNotes} accent={a} name="weeks" />
    </Region>
  );
}

// ────────── Where the money comes from ──────────

export function SegmentsRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.segments;
  const segs = report.segments;
  if (segs.length === 0) return null;
  const colors = [SERIES[5], SERIES[3], SERIES[4], SERIES[2]];
  const parts = segs.map((s, i) => ({ key: s.label, label: s.label, value: s.revenue ?? s.pct ?? 0, color: colors[i % colors.length]! }));
  const lead = segs[0]!;
  return (
    <Region name="segments" accent={a}>
      <RegionHead icon={PieChart} title="Industry mix" accent={a} meta={segs.length + " segments"} />
      <div className="flex flex-wrap items-center gap-5 min-w-0" data-sensitive>
        <div className="flex flex-col items-center gap-1 shrink-0">
          <Donut name="segments" parts={parts} size={140} centre={lead.pct !== null ? pctText(Math.round(lead.pct)) : dollars(lead.revenue ?? 0)}
            label={"Revenue by industry: " + segs.map((s) => s.label + " " + pctText(s.pct)).join(", ")} />
          <span className="text-[13px] font-semibold text-bone text-center leading-tight max-w-[150px]">{lead.label}</span>
          <span className="font-mono text-[12px] text-pewter">the largest share</span>
        </div>
        <ul className="flex flex-col gap-3 flex-1 min-w-[180px]">
          {segs.map((s, i) => (
            <li key={s.label} data-segment-row={s.label} className="flex flex-col gap-1 min-w-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="inline-flex items-center gap-1.5 text-[14.5px] font-semibold text-bone">
                  <span aria-hidden className="w-2.5 h-2.5 rounded-[3px]" style={{ background: colors[i % colors.length] }} />{s.label}
                </span>
                <span className="font-mono text-[13px] tabular-nums whitespace-nowrap"><span className="text-halo">{s.revenue !== null ? dollars(s.revenue) : ""}</span><span className="text-pewter"> {pctText(s.pct)}</span></span>
              </div>
              <div className="flex flex-wrap gap-1">
                {s.accounts.map((x) => <Capsule key={x} color={colors[i % colors.length]!}>{x}</Capsule>)}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <Notes notes={report.segmentNotes} accent={a} name="segments" />
    </Region>
  );
}

// ────────── What each product sold for ──────────

function PriceBlock({ g, color }: { g: PriceGroup; color: string }) {
  const max = Math.max(1, ...g.rows.map((r) => r.price));
  return (
    <div data-price-group={g.product} className="flex flex-col gap-2 min-w-0">
      <div className="inline-flex items-center gap-2 min-w-0">
        <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ background: color }} />
        <span className="text-[14.5px] font-bold text-halo leading-snug">{g.product}</span>
      </div>
      <ul className="flex flex-col gap-2 min-w-0">
        {g.rows.map((r) => {
          const deep = r.discount !== null && r.discount <= -30;
          return (
            <li key={r.account} data-price={r.account} className="flex flex-col gap-1 min-w-0" data-sensitive>
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 min-w-0">
                <span className="text-[13.5px] font-semibold text-bone">{r.account}</span>
                <span className="inline-flex items-center gap-2">
                  <span className="font-mono text-[13px] text-halo tabular-nums">{dollars(r.price)}</span>
                  {r.discount !== null ? (
                    <Capsule color={deep ? "var(--warn)" : "var(--ash)"}>{pctText(r.discount).replace("-", "−")}{r.note ? " · " + r.note : ""}</Capsule>
                  ) : r.note ? (
                    <Capsule color={color}>{r.note}</Capsule>
                  ) : null}
                </span>
              </div>
              <Bar frac={r.price / max} color={deep ? "var(--warn)" : color} height={5} />
            </li>
          );
        })}
      </ul>
      <Notes notes={g.notes} accent={color} name={"price-" + g.product} />
    </div>
  );
}

/** Every product's prices on one dollar scale: the band from its lowest to its highest sale, each sale a dot. */
function PriceSpread({ groups, colorOf }: { groups: PriceGroup[]; colorOf: (name: string) => string }) {
  if (groups.length < 2) return null;
  const top = Math.max(1, ...groups.flatMap((g) => g.rows.map((r) => r.price)));
  const at = (v: number) => (v / top) * 100;
  return (
    <div data-price-spread={groups.length} className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)] min-w-0">
      <div className={CAPTION}>Price spread on one scale, $0 to {dollars(top)}</div>
      {groups.map((g) => {
        const c = colorOf(g.product);
        const lo = Math.min(...g.rows.map((r) => r.price)), hi = Math.max(...g.rows.map((r) => r.price));
        return (
          <div key={g.product} data-spread={g.product} className="grid gap-x-3 gap-y-1 items-center min-w-0 sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)_auto]" data-sensitive>
            <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-bone min-w-0">
              <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ background: c }} />{g.product}
            </span>
            <span className="relative block h-[14px] min-w-0" role="img" aria-label={g.product + ": " + dollars(lo) + " to " + dollars(hi)}>
              <span aria-hidden className="absolute left-0 right-0 top-[6px] h-[2px] rounded-full" style={{ background: "var(--lead)" }} />
              <span aria-hidden className="absolute top-[4px] h-[6px] rounded-full" style={{ left: at(lo) + "%", width: Math.max(0.8, at(hi) - at(lo)) + "%", background: tint(c, 45) }} />
              {g.rows.map((r) => (
                <span key={r.account} title={r.account + " · " + dollars(r.price)} className="absolute top-[2px] w-[10px] h-[10px] rounded-full -translate-x-1/2"
                  style={{ left: at(r.price) + "%", background: c, boxShadow: "0 0 0 1.5px var(--void)" }} />
              ))}
            </span>
            <span className="font-mono text-[12.5px] text-ash tabular-nums whitespace-nowrap">{lo === hi ? dollars(lo) : dollars(lo) + " – " + dollars(hi)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Each product's prices by account, each with its discount off list and the reason the report gives, deep discounts in warn. */
export function PricingRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.pricing;
  if (report.pricing.length === 0) return null;
  const colorOf = (name: string) => productColor(productFor(name, report.products).index);
  return (
    <Region name="pricing" accent={a}>
      <RegionHead icon={Tags} title="What each product sold for" accent={a} meta={"each deal's price, and its discount off list"} />
      <div className={"grid gap-x-8 gap-y-6 min-w-0 " + (report.pricing.length >= 3 ? "md:grid-cols-2 xl:grid-cols-3" : report.pricing.length === 2 ? "md:grid-cols-2" : "")}>
        {report.pricing.map((g) => <PriceBlock key={g.product} g={g} color={colorOf(g.product)} />)}
      </div>
      <Notes notes={report.pricingNotes} accent={a} name="pricing" />
      <PriceSpread groups={report.pricing} colorOf={colorOf} />
    </Region>
  );
}

// ────────── Month over month ──────────

const EMPTY = /^\s*[—–-]?\s*$/;

/** The baseline month's numbers, and each later month drawn as filled or as an empty slot still to come. */
export function BaselineRegion({ report }: { report: BusinessReport }) {
  const a = ACCENT.baseline;
  const cmp = report.comparison;
  if (!cmp) return null;
  const [base, ...later] = cmp.columns;
  const filled = later.map((_, j) => cmp.rows.some((r) => !EMPTY.test(r.values[j + 1] ?? "")));
  return (
    <Region name="baseline" accent={a}>
      <RegionHead icon={GitCompareArrows} title="Month over month" accent={a} />
      <div className="flex flex-wrap gap-1.5">
        {base && <Capsule color={a}>{base} baseline</Capsule>}
        {later.map((c, j) => filled[j] ? <Capsule key={c} color={SERIES[2]}>{c}</Capsule> : <Capsule key={c} color="var(--pewter)" dashed>{c} not in yet</Capsule>)}
      </div>
      <ul data-baseline={cmp.rows.length} className="flex flex-col flex-1 justify-between min-w-0">
        {cmp.rows.map((r) => (
          <li key={r.metric} data-baseline-row={r.metric} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 min-h-[32px] border-b border-[color:var(--line-1)] min-w-0" data-sensitive>
            <span className="text-[13.5px] font-semibold text-ash leading-snug">{r.metric}</span>
            <span className="inline-flex items-center gap-2">
              <span className="font-mono text-[13.5px] text-halo tabular-nums">{r.values[0] ?? ""}</span>
              {later.map((c, j) => {
                const v = r.values[j + 1] ?? "";
                return EMPTY.test(v)
                  ? <span key={c} data-slot="empty" title={c + " not in yet"} aria-label={c + " not in yet"} className="inline-block w-9 h-[14px] rounded-full border border-dashed" style={{ borderColor: tint("var(--pewter)", 60) }} />
                  : <span key={c} className="font-mono text-[12.5px] tabular-nums" style={{ color: /^[-−]/.test(v) ? "var(--flare)" : SERIES[2] }}>{v}</span>;
              })}
            </span>
          </li>
        ))}
      </ul>
      <Notes notes={report.comparisonNotes} accent={a} name="baseline" />
    </Region>
  );
}

// ────────── Company profile ──────────

/** The company's details, each filled or an empty slot still waiting, and the kinds of records the business keeps. */
export function ProfileRegion({ profile }: { profile: Profile }) {
  const a = ACCENT.profile;
  if (profile.fields.length === 0 && profile.holds.length === 0) return null;
  const filled = profile.fields.filter((f) => f.value);
  const waiting = profile.fields.filter((f) => !f.value);
  return (
    <Region name="profile" accent={a}>
      <RegionHead icon={FolderClosed} title="Company profile" accent={a} meta={profile.fields.length ? filled.length + " of " + profile.fields.length + " details filled in" : undefined} />
      {profile.fields.length > 0 && (
        <div className="flex flex-col gap-3 min-w-0">
          <SegmentBar name="profile" height={8} label={filled.length + " of " + profile.fields.length + " details filled in"}
            parts={[{ key: "filled", label: "filled in", value: filled.length, color: SERIES[2] }, { key: "waiting", label: "not filled in yet", value: waiting.length, color: tint("var(--pewter)", 35) }]} />
          {filled.length > 0 && (
            <dl className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2 min-w-0" data-sensitive>
              {filled.map((f) => (
                <div key={f.label} className="flex flex-wrap gap-x-2 min-w-0">
                  <dt className="text-[13px] font-semibold text-pewter [overflow-wrap:anywhere]">{f.label}</dt>
                  <dd className="text-[13.5px] text-bone min-w-0 [overflow-wrap:anywhere]">{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {waiting.length > 0 && (
            <div className="flex flex-col gap-1.5 min-w-0">
              <div className="text-[13.5px] text-ash">{filled.length === 0 ? "The company's details are not filled in yet." : "Still to fill in:"}</div>
              <div data-waiting={waiting.length} className="flex flex-wrap gap-1.5">
                {waiting.map((f) => <Capsule key={f.label} color="var(--pewter)" dashed>{f.label}</Capsule>)}
              </div>
            </div>
          )}
        </div>
      )}
      {profile.holds.length > 0 && (
        <div className="flex flex-col gap-1.5 pt-3 border-t border-[color:var(--line-1)] min-w-0">
          <div className={CAPTION}>Records kept for the business</div>
          <div data-holds={profile.holds.length} className="flex flex-wrap gap-1.5">
            {profile.holds.map((h, i) => <Capsule key={h} color={CYCLE[(i + 1) % CYCLE.length]!}>{h}</Capsule>)}
          </div>
        </div>
      )}
    </Region>
  );
}

// ────────── The whole report, behind an expand ──────────

/** One section of the report as written: headings, paragraphs and lists as text, each table as a table on a wide
 * screen and as one card per row on a narrow one, so no column runs past the card at phone width. */
function ReportBlocks({ body }: { body: string }) {
  return (
    <div className="flex flex-col gap-2 min-w-0">
      {parseBlocks(body).map((b, k) => {
        if (b.kind === "heading") return <p key={k} className="text-[14.5px] font-bold text-bone mt-2">{b.text}</p>;
        if (b.kind === "text" || b.kind === "code") return <p key={k} className="text-[13.5px] text-ash leading-relaxed [overflow-wrap:anywhere]">{b.text}</p>;
        if (b.kind === "list") {
          return (
            <ul key={k} className="flex flex-col gap-0.5 list-disc pl-5 marker:text-pewter">
              {b.items.map((it, j) => <li key={j} className="text-[13.5px] text-ash leading-relaxed [overflow-wrap:anywhere]">{it}</li>)}
            </ul>
          );
        }
        return (
          <div key={k} data-report-table={b.rows.length} className="min-w-0">
            <table className="hidden xl:table w-full border-collapse">
              <thead>
                <tr className="border-b border-[color:var(--line-1)]">
                  {b.headers.map((h, j) => <th key={j} className="pr-3 py-1 text-left align-bottom text-[12.5px] font-semibold text-pewter">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, j) => (
                  <tr key={j} className="border-b border-[color:var(--line-1)]">
                    {r.map((c, m) => <td key={m} className={"pr-3 py-1 align-top text-[13.5px] " + (m === 0 ? "font-semibold text-bone" : "text-ash")}>{c}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="xl:hidden flex flex-col gap-1.5 min-w-0">
              {b.rows.map((r, j) => (
                <li key={j} className="flex flex-col gap-0.5 min-w-0 border-b border-[color:var(--line-1)] pb-1.5">
                  <span className="text-[13.5px] font-semibold text-bone [overflow-wrap:anywhere]">{r[0]}</span>
                  <span className="flex flex-wrap gap-x-3 gap-y-0.5 min-w-0">
                    {r.slice(1).map((c, m) => (
                      <span key={m} className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                        <span className="text-[12px] text-pewter">{b.headers[m + 1] ?? ""} </span>
                        <span className="text-[13px] text-ash">{c}</span>
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

/** Every section of the report as written, closed until asked for, so nothing the report says is lost. */
export function FullReport({ sections, month, defaultOpen = false, className }: { sections: Section[]; month: string | null; defaultOpen?: boolean; className?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  const sampled = useContext(SampledCtx);
  if (sections.length === 0) return null;
  const a = ACCENT.report;
  return (
    <Region name="report" accent={a} className={open ? "xl:col-span-2 " + (className ?? "") : className}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} data-full-report={sections.length}
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-left cursor-pointer min-w-0">
        <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(a, 18), color: a }}>
          <FileText className="w-4 h-4" strokeWidth={1.8} />
        </span>
        <span className="text-[17px] font-bold text-halo">{"The " + (month ? month + " " : "") + "report as written"}</span>
        {sampled && <SampleChip />}
        <span className="inline-flex items-center gap-1 font-mono text-[12.5px] text-pewter">
          {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
          {sections.length} sections · {open ? "close" : "open"}
        </span>
      </button>
      {!open && (
        <ul data-report-index={sections.length} className="grid gap-x-4 gap-y-2.5 sm:grid-cols-2 xl:grid-cols-3 min-w-0">
          {sections.map((s, i) => {
            const blocks = parseBlocks(s.body);
            const rows = blocks.reduce((n, b) => n + (b.kind === "table" ? b.rows.length : 0), 0);
            const notes = blocks.reduce((n, b) => n + (b.kind === "list" ? b.items.length : b.kind === "text" ? 1 : 0), 0);
            const c = CYCLE[(i + 1) % CYCLE.length]!;
            return (
              <li key={s.heading} data-report-section={s.heading} className="flex flex-col gap-1 min-w-0 rounded-md px-2.5 py-1.5"
                style={{ background: tint(c, 7), boxShadow: "inset 2px 0 0 " + c }}>
                <span className="text-[13.5px] font-semibold text-bone leading-snug">{s.heading}</span>
                <span className="flex flex-wrap items-center gap-x-2 font-mono text-[12px] text-pewter">
                  {rows > 0 && <><Pips n={Math.min(rows, 12)} color={c} name={"rows-" + s.heading} />{rows} rows</>}
                  {notes > 0 && <span>{notes} {notes === 1 ? "note" : "notes"}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {open && (
        <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2 min-w-0" data-sensitive>
          {sections.map((s) => (
            <div key={s.heading} className="min-w-0 border-t border-[color:var(--line-1)] pt-3">
              <div className="text-[15px] font-bold text-halo mb-1">{s.heading}</div>
              <ReportBlocks body={s.body} />
            </div>
          ))}
        </div>
      )}
    </Region>
  );
}

// ────────── Empty, and the title band ──────────

/** No report yet: a designed state in plain words. */
export function NoReport() {
  const a = ACCENT.month;
  return (
    <Region name="month" accent={a}>
      <RegionHead icon={Building2} title="No revenue report yet" accent={a} />
      <div className="flex items-center gap-4 min-w-0" data-empty="report">
        <svg width={64} height={64} viewBox="0 0 64 64" aria-hidden className="shrink-0">
          <circle cx={32} cy={32} r={24} fill="none" stroke="var(--lead)" strokeWidth={8} />
          <circle cx={32} cy={32} r={24} fill="none" stroke={tint(a, 50)} strokeWidth={8} strokeDasharray="4 7" />
        </svg>
        <p className="text-[14px] text-ash leading-snug">Revenue, deals and accounts draw here once a month&apos;s report is in. Add one markdown report per month, named for its year and month, to the company&apos;s revenue folder.</p>
      </div>
    </Region>
  );
}

/** No company is set up on this install: what the page is for and how to set it up, in the shared empty state. */
export function BusinessNotSetUp({ reason }: { reason?: string }) {
  return (
    <EmptyStateGuide
      section="Business"
      description={reason ?? "Revenue, accounts, deals and the company profile draw here once a company folder with monthly revenue reports is set up."}
      userDir="WORK/YOUR_COMPANIES"
      hideInterview
      daPromptExample="help me set up my company folder and monthly revenue reports"
    />
  );
}

/** The key business numbers for the page's title band, each a coloured bead and a mono reading. */
export function BusinessHeaderStats({ report }: { report: BusinessReport }) {
  const stats: Array<{ k: string; v: string; c: string }> = [];
  const total = metric(report, /total revenue/i)?.value.match(/\$[\d,]+/)?.[0];
  const deals = metric(report, /deals closed|deal count/i)?.value;
  const accounts = metric(report, /unique accounts/i)?.value;
  const avg = metric(report, /average deal/i)?.value.match(/\$[\d,]+/)?.[0];
  const top2 = report.accounts.slice(0, 2).reduce((s, x) => s + (x.pct ?? 0), 0);
  if (report.month) stats.push({ k: "report", v: report.month, c: ACCENT.month });
  if (total) stats.push({ k: "revenue", v: total, c: ACCENT.month });
  if (deals) stats.push({ k: "deals", v: deals, c: ACCENT.speed });
  if (accounts) stats.push({ k: "accounts", v: accounts, c: ACCENT.accounts });
  if (avg) stats.push({ k: "avg deal", v: avg, c: ACCENT.pricing });
  if (report.accounts.length >= 2 && top2 > 0) stats.push({ k: "top 2", v: pctText(Math.round(top2 * 10) / 10), c: top2 >= 50 ? "var(--warn)" : ACCENT.accounts });
  if (stats.length === 0) return null;
  return (
    <div data-header-stats={stats.length} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px]" data-sensitive>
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

/** The whole page body from the route's data: the bands in reading order. */
export function BusinessBody({ data, report, profile }: { data: BusinessData; report: BusinessReport; profile: Profile }) {
  const empty = reportEmpty(report);
  const band2 = [report.speed.length > 0, report.weeks.length > 0, report.segments.length > 0].filter(Boolean).length;
  const band3 = [report.pricing.length > 0, !!report.comparison].filter(Boolean).length;
  const hasAccounts = report.accounts.length > 0 || report.splits.length > 0;
  // A sampled report draws inside the calm-sample scope (data-sampled): warning and alarm tones read as neutral accents.
  const sampled = !!sampleOf(data);
  return (
    <SampledCtx.Provider value={sampled}>
    <div className="contents" data-sampled={sampled ? "true" : undefined}>
      {empty ? (
        <NoReport />
      ) : (
        <div className={"grid grid-cols-1 gap-6 items-start " + (hasAccounts ? "xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]" : "")}>
          <MonthRegion report={report} />
          <AccountsRegion report={report} />
        </div>
      )}
      {band2 > 0 && (
        <div className={"grid grid-cols-1 gap-6 items-start " + (band2 >= 2 ? "lg:grid-cols-2" : "")}>
          {report.speed.length > 0 ? <SpeedRegion report={report} /> : <WeeksRegion report={report} />}
          {report.speed.length > 0 && (report.weeks.length > 0 || report.segments.length > 0) && (
            <div className="flex flex-col gap-6 min-w-0">
              <WeeksRegion report={report} className="flex-1" />
              <SegmentsRegion report={report} />
            </div>
          )}
          {report.speed.length === 0 && <SegmentsRegion report={report} />}
        </div>
      )}
      {band3 > 0 && (
        <div className={"grid grid-cols-1 gap-6 items-stretch " + (band3 === 2 ? "xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]" : "")}>
          <PricingRegion report={report} />
          <BaselineRegion report={report} />
        </div>
      )}
      <div className="grid grid-cols-1 gap-6 items-start xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <ProfileRegion profile={profile} />
        <FullReport sections={data.revenueAllSections ?? []} month={report.month} />
      </div>
    </div>
    </SampledCtx.Provider>
  );
}
