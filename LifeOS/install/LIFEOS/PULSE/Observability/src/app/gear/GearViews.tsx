"use client";
// The views of /gear (Pulse ISA F44, ISC-877): everything owned, by area. The overview draws the inventory as a dial
// of areas, where things stand (owned, on order, no longer owned, still to record), a card per area, when things came
// on record and what changed lately; each area's tab draws its sections as coloured cards of item tiles, with long
// lists and long notes behind expanders. Each view takes its data as props, so tests/glow-gear.test.tsx renders them
// without a server; page.tsx only reads /api/assets and mounts them. Colours are theme variables only (HALO-13).
import { Fragment, createContext, useContext, useState, type CSSProperties, type ReactNode } from "react";
import {
  AlertTriangle, BarChart3, Boxes, CalendarDays, Car, ChevronDown, ChevronUp, ClipboardList, Clock, Code2, Coffee, Cpu, Heart,
  History, Home, Lamp, LayoutGrid, Mic, Network, Package, PackageX, Radio, Search, Sofa, Tag, Wallet, type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleChip from "@/components/SampleChip";
import { noun } from "@/lib/count-words";
import { tint } from "@/app/work/workPalette";
import { HaloDial } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import {
  AREA, agoWords, calmCaps, dateWords, daysSince, matches, plural, recentlyNoted, yearCounts, yearPos, yearSpan,
  type AreaId, type AreaSummary, type Item, type RawAsset, type Section, type Shelf,
} from "./gearData";

// ────────── Icons ──────────

export const AREA_ICON: Record<AreaId, LucideIcon> = {
  computers: Cpu, studio: Mic, network: Network, home: Home, body: Heart, carry: Wallet, software: Code2, other: Boxes,
};

/** A section's icon, by what its name means. */
export function sectionIcon(category: string): LucideIcon {
  const c = category.toLowerCase();
  if (/computer|display|laptop|compute/.test(c)) return Cpu;
  if (/audio|music|drum/.test(c)) return Mic;
  if (/light/.test(c)) return Lamp;
  if (/office|furniture|desk/.test(c)) return Sofa;
  if (/network/.test(c)) return Network;
  if (/smart home|camera|sensor/.test(c)) return Radio;
  if (/coffee|kitchen/.test(c)) return Coffee;
  if (/\bcar\b|vehicle/.test(c)) return Car;
  if (/carry|edc|wallet/.test(c)) return Wallet;
  if (/health|sleep|skin|groom|cloth/.test(c)) return Heart;
  if (/software|stack/.test(c)) return Code2;
  if (/house|home|theater/.test(c)) return Home;
  return Boxes;
}

const STATE_COLOR = { owned: "var(--ok)", "on-order": "var(--glow)", gone: "var(--pewter)" } as const;

// ────────── Text ──────────

// Figures, serials, dates, prices, IPs and MACs are drawn in mono; the warning emoji becomes the theme's warn icon.
const MAC = String.raw`(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}`;
const NUMBERISH = String.raw`[$£€≈~]?[A-Za-z]*\d(?:[\w.,:/+\-×°%″"']*[\w°%″"'])?`;
const TOKEN = new RegExp("(⚠️?)|(" + MAC + "|" + NUMBERISH + ")", "g");

export function Txt({ s }: { s: string }) {
  if (!s) return null;
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of s.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(<Fragment key={k++}>{s.slice(last, at)}</Fragment>);
    if (m[1]) out.push(<AlertTriangle key={k++} aria-label="Warning" className="inline-block w-[1em] h-[1em] -mt-[0.15em] mr-0.5 align-middle" style={{ color: "var(--warn)" }} strokeWidth={1.8} />);
    else out.push(<span key={k++} className="font-mono text-[0.92em]">{m[2]}</span>);
    last = at + m[0].length;
  }
  if (last < s.length) out.push(<Fragment key={k++}>{s.slice(last).replace(/^️/, "")}</Fragment>);
  return <>{out}</>;
}

/** A column name of one word, which reads well as a label in front of its value. */
const words1 = (s: string) => /^[A-Za-z]+$/.test(s.trim());

/** The opening sentences of a long text up to about max characters, or null when its first sentence is already longer. */
export function lede(s: string, max: number): string | null {
  if (s.length <= max) return null;
  const parts = s.split(/(?<=[.!?])\s+(?=[A-Z(“"'0-9])/);
  let out = "";
  for (const p of parts) {
    if ((out + " " + p).trim().length > max) break;
    out = (out + " " + p).trim();
  }
  return out && out.length < s.length ? out : null;
}

/** Notes keep their list markers but lose indentation: the list structure is rebuilt. */
type NoteBlock =
  | { kind: "p"; text: string }
  | { kind: "bullets"; items: string[] }
  | { kind: "numbered"; items: { n: number; text: string; sub: string[] }[] };

export function noteBlocks(notes: readonly string[]): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  for (const raw of notes) {
    const line = raw.trim();
    const num = line.match(/^(\d+)[.)]\s+(.*)$/);
    const bul = line.match(/^[-*•]\s+(.*)$/);
    const prev = blocks[blocks.length - 1];
    if (num) {
      const item = { n: Number(num[1]), text: num[2]!, sub: [] as string[] };
      if (prev?.kind === "numbered") prev.items.push(item);
      else blocks.push({ kind: "numbered", items: [item] });
    } else if (bul) {
      if (prev?.kind === "numbered") prev.items[prev.items.length - 1]!.sub.push(bul[1]!);
      else if (prev?.kind === "bullets") prev.items.push(bul[1]!);
      else blocks.push({ kind: "bullets", items: [bul[1]!] });
    } else {
      blocks.push({ kind: "p", text: line });
    }
  }
  return blocks;
}

function Notes({ notes, accent }: { notes: readonly string[]; accent: string }) {
  const prose = "text-[13.5px] text-ash leading-snug";
  return (
    <div data-notes={notes.length} className="flex flex-col gap-1.5 max-w-4xl pl-3" style={{ boxShadow: "inset 2px 0 0 " + tint(accent, 40) }}>
      {noteBlocks(notes).map((b, i) =>
        b.kind === "p" ? (
          <p key={i} className={prose}><Txt s={b.text} /></p>
        ) : b.kind === "bullets" ? (
          <ul key={i} className={prose + " list-disc pl-5 flex flex-col gap-1"}>
            {b.items.map((t, j) => <li key={j}><Txt s={t} /></li>)}
          </ul>
        ) : (
          <ol key={i} className={prose + " list-decimal pl-6 flex flex-col gap-1.5"}>
            {b.items.map((it, j) => (
              <li key={j} value={it.n}>
                <Txt s={it.text} />
                {it.sub.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 flex flex-col gap-1">
                    {it.sub.map((t, k) => <li key={k}><Txt s={t} /></li>)}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        ),
      )}
    </div>
  );
}

// ────────── Marks ──────────

/**
 * True while the page draws the shipped sample (Pulse ISA F67): every card then carries a small Sample mark in its own
 * header, and the page's one setup action stays in the page header. A set-up gear list provides false and draws as before.
 */
export const GearSampled = createContext(false);

/** A coloured section: a glass card with its accent along the top, a faint wash of it, and its heading. */
export function Region({ name, accent, title, icon: Icon, meta, children, className, id }: {
  name: string; accent: string; title: ReactNode; icon: LucideIcon; meta?: ReactNode; children: ReactNode; className?: string; id?: string;
}) {
  const sampled = useContext(GearSampled);
  return (
    <section id={id} data-region={name} data-accent={accent} className={"min-w-0 scroll-mt-28 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 11) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 22) }}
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
export function Capsule({ color, children, title, dashed }: { color: string; children: ReactNode; title?: string; dashed?: boolean }) {
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px] whitespace-nowrap"
      style={{ color, backgroundColor: tint(color, 13), border: "1px " + (dashed ? "dashed " : "solid ") + tint(color, 38) }}
    >
      {children}
    </span>
  );
}

/** How old something is: an arc that fills over a year. */
function AgeArc({ days }: { days: number | null }) {
  const r = 6, c = 2 * Math.PI * r;
  const frac = days === null ? 0 : Math.min(1, days / 365);
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden className="shrink-0">
      <circle cx={8} cy={8} r={r} fill="none" stroke="var(--lead)" strokeWidth={2} />
      {frac > 0 && <circle cx={8} cy={8} r={r} fill="none" stroke="var(--ash)" strokeWidth={2} strokeDasharray={(c * frac).toFixed(2) + " " + c.toFixed(2)} transform="rotate(-90 8 8)" />}
    </svg>
  );
}

/** Parts of a whole as one bar of coloured segments. */
function SegmentBar({ parts, height = 8, label }: { parts: Array<{ key: string; n: number; color: string }>; height?: number; label: string }) {
  const sum = parts.reduce((s, p) => s + p.n, 0);
  return (
    <div role="img" aria-label={label} title={label} data-segments={parts.filter((p) => p.n > 0).length} className="flex w-full gap-[2px] overflow-hidden rounded-full" style={{ height }}>
      {sum === 0 ? <span className="flex-1" style={{ background: "var(--lead)" }} /> : parts.filter((p) => p.n > 0).map((p) => (
        <span key={p.key} style={{ flexGrow: p.n, flexBasis: 0, minWidth: 3, background: p.color }} />
      ))}
    </div>
  );
}

/** A count as a bar against the largest of its kind. */
function MeterBar({ n, max, color, height = 6 }: { n: number; max: number; color: string; height?: number }) {
  const pct = max > 0 ? Math.max(n > 0 ? 3 : 0, Math.round((n / max) * 100)) : 0;
  return (
    <span aria-hidden className="block w-full rounded-full overflow-hidden" style={{ height, background: tint(color, 14) }}>
      <span className="block h-full rounded-full" style={{ width: pct + "%", background: color, boxShadow: "0 0 6px " + tint(color, 45) }} />
    </span>
  );
}

/** Items per year as small bars, one per year of the span. */
function YearSpark({ counts, from, color }: { counts: number[]; from: number; color: string }) {
  const max = Math.max(1, ...counts);
  const label = counts.map((n, i) => (n ? from + i + ": " + n : "")).filter(Boolean).join(", ");
  if (!label) return null;
  return (
    <div role="img" aria-label={"Items by the year they came on record: " + label} title={label} className="flex items-end gap-[3px] h-[26px]">
      {counts.map((n, i) => (
        <span key={i} className="flex-1 rounded-[1px]" style={{ height: n ? 4 + (n / max) * 22 : 2, background: n ? color : "var(--lead)", opacity: n ? 0.55 + (0.45 * n) / max : 1 }} />
      ))}
    </div>
  );
}

/** Shares of a whole as one ring, the total inside. */
export function Dial({ parts, total, word, size = 200, inner }: {
  parts: Array<{ key: string; n: number; color: string; label: string }>; total: number; word: string; size?: number;
  inner?: Array<{ key: string; n: number; color: string }>;
}) {
  const sw = Math.round(size * 0.085), r = size / 2 - sw / 2 - 2, c = 2 * Math.PI * r;
  const ri = r - sw - 5, ci = 2 * Math.PI * ri;
  const sum = parts.reduce((s, p) => s + p.n, 0);
  const gap = parts.filter((p) => p.n > 0).length > 1 ? 3 : 0;
  const label = parts.filter((p) => p.n > 0).map((p) => p.label + " " + p.n).join(", ");
  let at = 0;
  let ati = 0;
  const isum = (inner ?? []).reduce((s, p) => s + p.n, 0);
  return (
    <svg data-dial={parts.length} width={size} height={size} viewBox={"0 0 " + size + " " + size} role="img" aria-label={label} className="shrink-0">
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--lead)" strokeWidth={sw} />
      {sum > 0 && parts.filter((p) => p.n > 0).map((p) => {
        const len = (p.n / sum) * c;
        const seg = (
          <circle key={p.key} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={p.color} strokeWidth={sw}
            strokeDasharray={Math.max(1, len - gap).toFixed(2) + " " + c.toFixed(2)} strokeDashoffset={(-at).toFixed(2)}
            transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} style={{ filter: "drop-shadow(0 0 4px " + tint(p.color, 40) + ")" }} />
        );
        at += len;
        return seg;
      })}
      {inner && isum > 0 && (
        <>
          <circle cx={size / 2} cy={size / 2} r={ri} fill="none" stroke="var(--lead)" strokeWidth={3} />
          {inner.filter((p) => p.n > 0).map((p) => {
            const len = (p.n / isum) * ci;
            const seg = (
              <circle key={p.key} cx={size / 2} cy={size / 2} r={ri} fill="none" stroke={p.color} strokeWidth={3}
                strokeDasharray={Math.max(1.5, len - 1.5).toFixed(2) + " " + ci.toFixed(2)} strokeDashoffset={(-ati).toFixed(2)}
                transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
            );
            ati += len;
            return seg;
          })}
        </>
      )}
      <text x={size / 2} y={size / 2 + size * 0.04} textAnchor="middle" fontSize={Math.round(size * 0.2)} fontWeight={300} fill="var(--halo)">{total.toLocaleString("en-US")}</text>
      <text x={size / 2} y={size / 2 + size * 0.04 + 20} textAnchor="middle" fontSize={13} fill="var(--pewter)" fontFamily="var(--mono)">{word}</text>
    </svg>
  );
}

/** A button that opens and closes what follows it. */
function Expander({ open, onToggle, more, less, controls }: { open: boolean; onToggle: () => void; more: string; less: string; controls?: string }) {
  return (
    <button type="button" aria-expanded={open} aria-controls={controls} onClick={onToggle}
      className="self-start inline-flex items-center gap-1.5 min-h-[32px] rounded-md px-2.5 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer"
      style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
      {open ? <ChevronUp className="w-4 h-4" strokeWidth={1.8} /> : <ChevronDown className="w-4 h-4" strokeWidth={1.8} />}
      {open ? less : more}
    </button>
  );
}

// ────────── Header ──────────

export function GearHeaderStats({ shelf, now }: { shelf: Shelf; now: number }) {
  const days = daysSince(shelf.updated, now);
  const stats: Array<{ k: string; v: string; c: string }> = [
    { k: "items", v: shelf.total.toLocaleString("en-US"), c: "var(--halo)" },
    { k: "areas", v: String(shelf.areas.length), c: AREA.home.accent },
    { k: "sections", v: String(shelf.sections.length), c: AREA.computers.accent },
  ];
  if (shelf.onOrder) stats.push({ k: "on order", v: String(shelf.onOrder), c: STATE_COLOR["on-order"] });
  if (shelf.endpoints) stats.push({ k: "on the network", v: String(shelf.endpoints), c: AREA.network.accent });
  return (
    <div data-header-stats={stats.length} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px]">
      {stats.map((s) => (
        <span key={s.k} data-header-stat={s.k} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: s.c, boxShadow: "0 0 6px " + tint(s.c, 60) }} />
          <span className="text-pewter">{s.k}</span>
          <span className="text-halo font-semibold">{s.v}</span>
        </span>
      ))}
      {shelf.updated && (
        <span data-header-stat="updated" className="inline-flex items-center gap-1.5 whitespace-nowrap" title={agoWords(days)}>
          <AgeArc days={days} />
          <span className="text-pewter">updated</span>
          <span className="text-halo font-semibold">{dateWords(shelf.updated.slice(0, 10))}</span>
        </span>
      )}
    </div>
  );
}

// ────────── Tabs ──────────

export type GearTab = "overview" | AreaId;

export function AreaTabs({ shelf, active, onChange }: { shelf: Shelf; active: GearTab; onChange: (t: GearTab) => void }) {
  const tabs: Array<{ id: GearTab; label: string; n: number; icon: LucideIcon; accent: string }> = [
    { id: "overview", label: "Overview", n: shelf.total, icon: LayoutGrid, accent: "var(--hand)" },
    ...shelf.areas.map((a) => ({ id: a.def.id as GearTab, label: a.def.label, n: a.count, icon: AREA_ICON[a.def.id], accent: a.def.accent })),
  ];
  return (
    <div role="tablist" aria-label="Areas" data-area-tabs={tabs.length} className="grid grid-cols-4 gap-1.5 lg:flex lg:flex-wrap lg:gap-2 min-w-0">
      {tabs.map((t) => {
        const on = t.id === active;
        const Icon = t.icon;
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} data-tab={t.id} onClick={() => onChange(t.id)}
            className="relative flex flex-col lg:flex-row items-center justify-center gap-1 lg:gap-2 min-h-[52px] lg:min-h-[40px] rounded-md px-1.5 lg:px-3.5 cursor-pointer min-w-0"
            style={{
              background: on ? tint(t.accent, 16) : tint(t.accent, 4),
              boxShadow: "inset 0 0 0 1px " + (on ? tint(t.accent, 55) : "var(--line-1)"),
            }}>
            <span className="flex flex-col lg:flex-row items-center gap-0.5 lg:gap-1.5 min-w-0">
              <Icon className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: t.accent }} />
              <span className={"text-[12.5px] lg:text-[14px] font-semibold " + (on ? "text-halo" : "text-ash")}>{t.label}</span>
            </span>
            <span className={"font-mono text-[12px] " + (on ? "text-bone" : "text-pewter")}>{t.n}</span>
            {on && <span aria-hidden className="absolute left-2 right-2 bottom-0 h-[2px] rounded-full" style={{ background: t.accent }} />}
          </button>
        );
      })}
    </div>
  );
}

export function SearchBox({ q, onChange, scope }: { q: string; onChange: (q: string) => void; scope: string }) {
  return (
    <label className="relative flex items-center w-full lg:max-w-sm min-w-0">
      <Search className="w-4 h-4 text-pewter absolute left-2.5" strokeWidth={1.8} />
      <span className="sr-only">Find in {scope}</span>
      <input
        type="text"
        value={q}
        onChange={(e) => onChange(e.target.value)}
        placeholder={"Find in " + scope + " by name, model or note"}
        className="w-full min-h-[40px] pl-8 pr-2 rounded-md bg-transparent text-[14px] text-halo placeholder:text-pewter focus:outline-none"
        style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}
      />
    </label>
  );
}

// ────────── Overview ──────────

export function InventoryPanel({ shelf, onPick }: { shelf: Shelf; onPick: (a: AreaId) => void }) {
  const max = Math.max(1, ...shelf.areas.map((a) => a.count));
  const owned = shelf.total - shelf.onOrder - shelf.gone;
  return (
    <Region name="inventory" accent={AREA.computers.accent} icon={Boxes} title="What you own" meta={plural(shelf.sections.length, "section")} className="xl:col-span-7">
      <div className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0">
        <div className="flex flex-col items-center gap-2 shrink-0 self-center">
          <Dial
            size={208}
            total={shelf.total}
            word="items"
            parts={shelf.areas.map((a) => ({ key: a.def.id, n: a.count, color: a.def.accent, label: a.def.label }))}
            inner={[
              { key: "owned", n: owned, color: STATE_COLOR.owned },
              { key: "on-order", n: shelf.onOrder, color: STATE_COLOR["on-order"] },
              { key: "gone", n: shelf.gone, color: STATE_COLOR.gone },
            ]}
          />
          <span className="text-[12px] text-pewter text-center">outer ring: areas · inner: owned, on order</span>
        </div>
        <ul className="flex-1 flex flex-col gap-1 min-w-0" data-area-legend={shelf.areas.length}>
          {shelf.areas.map((a) => {
            const Icon = AREA_ICON[a.def.id];
            return (
              <li key={a.def.id} className="min-w-0">
                <button type="button" onClick={() => onPick(a.def.id)} data-legend={a.def.id}
                  className="group w-full grid items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-left cursor-pointer hover:bg-[color:var(--line-1)] min-w-0"
                  style={{ gridTemplateColumns: "18px minmax(0,1fr) auto" }}>
                  <Icon className="w-4 h-4" strokeWidth={1.8} style={{ color: a.def.accent }} />
                  <span className="flex flex-col min-w-0">
                    <span className="text-[14px] font-semibold text-bone group-hover:text-halo">{a.def.label}</span>
                    <span className="text-[12px] text-pewter leading-snug">{a.def.blurb}</span>
                  </span>
                  <span className="font-mono text-[15px] font-semibold tabular-nums" style={{ color: a.def.accent }}>{a.count}</span>
                  <span className="col-start-2 col-span-2"><MeterBar n={a.count} max={max} color={a.def.accent} height={5} /></span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </Region>
  );
}

function NameList({ items, color, limit = 5 }: { items: Item[]; color: string; limit?: number }) {
  const [open, setOpen] = useState(false);
  const shown = open ? items : items.slice(0, limit);
  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <ul className="flex flex-wrap gap-1.5 min-w-0">
        {shown.map((i) => (
          <li key={i.key} className="shrink-0 max-w-full">
            <span className="inline-block rounded-md px-2 py-0.5 text-[12.5px] text-bone leading-snug"
              style={{ background: tint(color, 10), boxShadow: "inset 0 0 0 1px " + tint(color, 26) }}>
              <span aria-hidden className="inline-block w-1.5 h-1.5 mr-1.5 rounded-full align-middle" style={{ background: AREA[i.area].accent }} />
              <Txt s={i.name} />
            </span>
          </li>
        ))}
      </ul>
      {items.length > limit && <Expander open={open} onToggle={() => setOpen(!open)} more={"Show all " + items.length} less="Show fewer" />}
    </div>
  );
}

export function StandingPanel({ shelf, now }: { shelf: Shelf; now: number }) {
  const all = shelf.sections.flatMap((s) => s.items);
  const onOrder = all.filter((i) => i.state === "on-order");
  const gone = all.filter((i) => i.state === "gone");
  const owned = shelf.total - onOrder.length - gone.length;
  const days = daysSince(shelf.updated, now);
  const [todosOpen, setTodosOpen] = useState(false);
  const todos = todosOpen ? shelf.todos : shelf.todos.slice(0, 3);
  return (
    <Region name="standing" accent={STATE_COLOR["on-order"]} icon={Package} title="Where things stand" meta={shelf.updated ? "updated " + agoWords(days) : undefined} className="xl:col-span-5">
      {/* Beside the taller inventory the blocks spread down the card, so no empty pocket is left at its foot (Pulse ISA F67). */}
      <div data-standing-body className="flex-1 flex flex-col justify-between gap-4 min-w-0">
      <div className="flex flex-col gap-2">
        <SegmentBar height={10} label={owned + " owned, " + onOrder.length + " on order, " + gone.length + " no longer owned"} parts={[
          { key: "owned", n: owned, color: STATE_COLOR.owned },
          { key: "on-order", n: onOrder.length, color: STATE_COLOR["on-order"] },
          { key: "gone", n: gone.length, color: STATE_COLOR.gone },
        ]} />
        <div className="grid grid-cols-3 gap-2">
          {[
            { k: "owned", n: owned, c: STATE_COLOR.owned },
            { k: "on order", n: onOrder.length, c: STATE_COLOR["on-order"] },
            { k: "no longer owned", n: gone.length, c: STATE_COLOR.gone },
          ].map((s) => (
            <div key={s.k} data-standing={s.k} className="flex flex-col gap-0.5 min-w-0">
              <span className="font-mono text-[22px] font-light leading-none tabular-nums" style={{ color: s.c }}>{s.n}</span>
              <span className="text-[12px] text-ash leading-snug">{s.k}</span>
            </div>
          ))}
        </div>
      </div>
      {onOrder.length > 0 && (
        <div className="flex flex-col gap-2 min-w-0">
          <span className="flex items-center gap-2 text-[13px] font-semibold text-bone"><Package className="w-4 h-4" strokeWidth={1.8} style={{ color: STATE_COLOR["on-order"] }} />On order</span>
          <NameList items={onOrder} color={STATE_COLOR["on-order"]} />
        </div>
      )}
      {gone.length > 0 && (
        <div className="flex flex-col gap-2 min-w-0">
          <span className="flex items-center gap-2 text-[13px] font-semibold text-bone"><PackageX className="w-4 h-4" strokeWidth={1.8} style={{ color: STATE_COLOR.gone }} />No longer owned</span>
          <NameList items={gone} color={STATE_COLOR.gone} />
        </div>
      )}
      {shelf.todos.length > 0 && (
        <div className="flex flex-col gap-2 min-w-0">
          <span className="flex items-center gap-2 text-[13px] font-semibold text-bone"><ClipboardList className="w-4 h-4" strokeWidth={1.8} style={{ color: "var(--warn)" }} />Still to record <span className="font-mono text-[12px] text-pewter font-normal">{shelf.todos.length}</span></span>
          <ul className="flex flex-col gap-1.5 min-w-0">
            {todos.map((t, i) => (
              <li key={i} className="flex items-start gap-2 text-[13px] text-ash leading-snug min-w-0">
                <span aria-hidden className="mt-[6px] w-1.5 h-1.5 rounded-full shrink-0" style={{ background: AREA[t.section.area].accent }} />
                <span className="min-w-0"><span className="font-semibold text-bone">{t.section.label}: </span><Txt s={t.text} /></span>
              </li>
            ))}
          </ul>
          {shelf.todos.length > 3 && <Expander open={todosOpen} onToggle={() => setTodosOpen(!todosOpen)} more={"Show all " + shelf.todos.length} less="Show fewer" />}
        </div>
      )}
      </div>
    </Region>
  );
}

export function AreaCards({ shelf, now, onPick }: { shelf: Shelf; now: number; onPick: (a: AreaId) => void }) {
  const span = yearSpan(shelf, now);
  const from = span ? Math.max(span[0], span[1] - 7) : 0;
  return (
    <div data-area-cards={shelf.areas.length} className="flex flex-wrap gap-4 min-w-0">
      {shelf.areas.map((a) => <AreaCard key={a.def.id} area={a} from={from} to={span?.[1] ?? 0} onPick={onPick} />)}
    </div>
  );
}

function AreaCard({ area, from, to, onPick }: { area: AreaSummary; from: number; to: number; onPick: (a: AreaId) => void }) {
  const sampled = useContext(GearSampled);
  const Icon = AREA_ICON[area.def.id];
  const accent = area.def.accent;
  const items = area.sections.flatMap((s) => s.items);
  const counts = to ? yearCounts(items.map((i) => (i.firstDate && Number(i.firstDate.slice(0, 4)) < from ? { ...i, firstDate: from + "-01" } : i)), from, to) : [];
  const headline = items.filter((i) => i.state === "owned").slice(0, 6);
  const dated = items.filter((i) => i.firstDate).length;
  const shades = [100, 70, 48, 32, 22];
  return (
    <section data-area-card={area.def.id} className="min-w-0 flex" style={{ flex: "1 1 300px" }} aria-label={area.def.label + ", " + plural(area.count, "item")}>
        <Panel variant="crystal" className="w-full relative flex flex-col gap-3" onClick={() => onPick(area.def.id)}
          style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 13) + ", transparent 60%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 24) }}>
          <span aria-hidden className="absolute left-0 top-3 bottom-3 w-[3px] rounded-r" style={{ background: accent }} />
          <div className="flex items-start gap-2.5 min-w-0">
            <Icon className="w-4 h-4 mt-[3px] shrink-0" strokeWidth={1.8} style={{ color: accent }} />
            <div className="flex flex-col min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                <h3 className="text-[16px] font-bold text-halo leading-tight">{area.def.label}</h3>
                {sampled && <SampleChip />}
              </span>
              <span className="text-[12.5px] text-pewter leading-snug">{area.def.blurb}</span>
            </div>
            <span className="font-light text-[30px] leading-none tabular-nums" style={{ color: accent }}>{area.count}</span>
          </div>
          <SegmentBar height={7} label={area.sections.map((s) => s.label + " " + s.items.length).join(", ")}
            parts={area.sections.map((s, i) => ({ key: s.category, n: s.items.length, color: tint(accent, shades[i % shades.length]!) }))} />
          <ul className="flex flex-col gap-1 min-w-0">
            {area.sections.map((s, i) => (
              <li key={s.category} className="flex items-baseline gap-2 text-[13px] min-w-0">
                <span aria-hidden className="w-2 h-2 rounded-sm shrink-0 self-center" style={{ background: tint(accent, shades[i % shades.length]!) }} />
                <span className="text-bone min-w-0 flex-1">{s.label}</span>
                <span className="font-mono text-[12px] text-ash tabular-nums">{s.items.length}</span>
              </li>
            ))}
          </ul>
          {headline.length > 0 && (
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-[12px] text-pewter">First on the list</span>
              <span className="text-[13px] text-ash leading-snug">{headline.map((i) => i.name).join(" · ")}</span>
            </div>
          )}
          <div className="grid grid-cols-3 gap-2 min-w-0">
            {[
              { k: "with a date", v: dated },
              { k: "with a price", v: area.priced },
              { k: noun(area.sections.length, "section"), v: area.sections.length },
            ].map((s) => (
              <div key={s.k} className="flex flex-col min-w-0">
                <span className="font-mono text-[15px] text-halo tabular-nums">{s.v}</span>
                <span className="text-[12px] text-pewter leading-snug">{s.k}</span>
              </div>
            ))}
          </div>
          <div className="mt-auto flex flex-col gap-1.5 min-w-0">
            {counts.some((n) => n > 0) && (
              <>
                <YearSpark counts={counts} from={from} color={accent} />
                <span className="flex justify-between font-mono text-[12px] text-pewter"><span>{from === to ? from : "≤" + from}</span><span>{to}</span></span>
              </>
            )}
            <div className="flex flex-wrap gap-1.5">
              {area.onOrder > 0 && <Capsule color={STATE_COLOR["on-order"]} dashed>{area.onOrder} on order</Capsule>}
              {area.gone > 0 && <Capsule color={STATE_COLOR.gone}>{area.gone} no longer owned</Capsule>}
              {area.todos > 0 && <Capsule color={sampled ? "var(--ash)" : "var(--warn)"}>{plural(area.todos, "thing", "things")} to record</Capsule>}
              {area.last && <Capsule color="var(--ash)">latest {dateWords(area.last.slice(0, 7))}</Capsule>}
            </div>
          </div>
        </Panel>
    </section>
  );
}

/** Every dated item as a dot on a time axis, one row per area. Earlier items gather at the left edge. */
export function Timeline({ shelf, now }: { shelf: Shelf; now: number }) {
  const span = yearSpan(shelf, now);
  if (!span) return null;
  const to = span[1];
  const from = Math.max(span[0], to - 7);
  const years = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const nowPos = new Date(now).getUTCFullYear() + new Date(now).getUTCMonth() / 12 + new Date(now).getUTCDate() / 365;
  const end = Math.max(to + 1, nowPos);
  const x = (d: string) => Math.max(0, Math.min(1, (Math.max(from, yearPos(d)) - from) / (end - from)));
  const dated = shelf.sections.flatMap((s) => s.items).filter((i) => i.firstDate).length;
  const earlier = shelf.sections.flatMap((s) => s.items).filter((i) => i.firstDate && Number(i.firstDate.slice(0, 4)) < from).length;
  return (
    <Region name="timeline" accent={AREA.studio.accent} icon={History} title="When things came on record" meta={plural(dated, "dated item")} className="xl:col-span-8">
      <p className="text-[13px] text-ash leading-snug -mt-1">Each dot is an item, placed at the first date its entry names.{earlier ? " " + earlier + " older ones sit at the left edge." : ""}</p>
      <div className="flex flex-col gap-2 min-w-0" data-timeline={dated}>
        {shelf.areas.map((a) => {
          const items = a.sections.flatMap((s) => s.items).filter((i) => i.firstDate);
          const Icon = AREA_ICON[a.def.id];
          return (
            <div key={a.def.id} className="grid items-center gap-3 min-w-0" style={{ gridTemplateColumns: "minmax(84px, 120px) minmax(0,1fr) 28px" }}>
              <span className="flex items-center gap-1.5 min-w-0">
                <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: a.def.accent }} />
                <span className="text-[12.5px] font-semibold text-bone">{a.def.label}</span>
              </span>
              <div role="img" aria-label={a.def.label + ": " + plural(items.length, "dated item")} title={a.def.label + ": " + plural(items.length, "dated item")}
                className="relative h-[22px] rounded-full" style={{ background: tint(a.def.accent, 6), boxShadow: "inset 0 0 0 1px " + tint(a.def.accent, 14) }}>
                {items.map((i) => (
                  <span key={i.key} aria-hidden className="absolute top-1/2 w-[8px] h-[8px] -mt-[4px] -ml-[4px] rounded-full"
                    style={{ left: (x(i.firstDate!) * 100).toFixed(2) + "%", background: i.state === "on-order" ? "transparent" : a.def.accent, border: "1.5px solid " + a.def.accent, opacity: i.state === "gone" ? 0.45 : 0.85 }} />
                ))}
              </div>
              <span className="font-mono text-[12px] text-ash text-right tabular-nums">{items.length}</span>
            </div>
          );
        })}
        <div className="grid gap-3 min-w-0" style={{ gridTemplateColumns: "minmax(84px, 120px) minmax(0,1fr) 28px" }}>
          <span />
          <div className="flex min-w-0" aria-hidden>
            {years.map((y, i) => (
              <span key={y} className="font-mono text-[12px] text-pewter" style={{ flex: "0 0 " + (100 / (end - from)).toFixed(3) + "%" }}>
                <span className={i % 2 && years.length > 5 ? "hidden sm:inline" : ""}>{y}</span>
              </span>
            ))}
          </div>
          <span />
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ash">
        {[
          { k: "owned", fill: true, o: 0.85 },
          { k: "on order", fill: false, o: 0.85 },
          { k: "no longer owned", fill: true, o: 0.45 },
        ].map((l) => (
          <span key={l.k} className="inline-flex items-center gap-1.5">
            <span aria-hidden className="w-[8px] h-[8px] rounded-full" style={{ background: l.fill ? "var(--bone)" : "transparent", border: "1.5px solid var(--bone)", opacity: l.o }} />
            {l.k}
          </span>
        ))}
      </div>
    </Region>
  );
}

export function RecentPanel({ shelf, now }: { shelf: Shelf; now: number }) {
  const items = recentlyNoted(shelf, now, 120);
  const [open, setOpen] = useState(false);
  const shown = open ? items : items.slice(0, 7);
  return (
    <Region name="recent" accent={AREA.body.accent} icon={Clock} title="Lately" meta={items.length ? plural(items.length, "entry", "entries") + " · 120 days" : undefined} className="xl:col-span-4">
      {items.length === 0 ? (
        <p className="text-[13.5px] text-ash">Nothing in the inventory names a date from the last four months.</p>
      ) : (
        <>
          <ol className="flex flex-col gap-2 min-w-0" data-recent={items.length}>
            {shown.map((i) => (
              <li key={i.key} className="grid items-start gap-x-3 min-w-0" style={{ gridTemplateColumns: "64px minmax(0,1fr)" }}>
                <span className="font-mono text-[12px] text-ash pt-[2px] whitespace-nowrap">{dateWords(i.lastDate).replace(/ \d{4}$/, "")}</span>
                <span className="flex flex-col min-w-0" style={{ boxShadow: "inset 2px 0 0 " + AREA[i.area].accent, paddingLeft: 10 }}>
                  <span className="text-[14px] font-semibold text-bone leading-snug"><Txt s={i.name} /></span>
                  <span className="text-[12px] text-pewter">{AREA[i.area].label}{calmCaps(i.category) === AREA[i.area].label ? "" : " · " + calmCaps(i.category)}</span>
                </span>
              </li>
            ))}
          </ol>
          {items.length > 7 && <Expander open={open} onToggle={() => setOpen(!open)} more={"Show all " + items.length} less="Show fewer" />}
        </>
      )}
    </Region>
  );
}

/** A table of time spent per app, as bars. */
export function TimedBars({ section, caption, limit = 8, accent, wide = false }: { section: Section; caption?: string; limit?: number; accent: string; wide?: boolean }) {
  const timed = section.items.filter((i) => i.minutes !== null).sort((a, b) => b.minutes! - a.minutes!);
  const [open, setOpen] = useState(false);
  const shown = open ? timed : timed.slice(0, limit);
  const max = Math.max(1, ...timed.map((i) => i.minutes!));
  const hm = (m: number) => Math.floor(m / 60) + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
  return (
    <div className="flex flex-col gap-2 min-w-0" data-timed={timed.length}>
      {caption && <p className="text-[13px] text-ash leading-snug">{caption}</p>}
      <ol className={"grid gap-y-1.5 gap-x-10 min-w-0 " + (wide ? "xl:grid-flow-col xl:grid-cols-2 xl:[grid-template-rows:repeat(var(--rows),auto)]" : "")}
        style={wide ? ({ "--rows": Math.ceil(shown.length / 2) } as CSSProperties) : undefined}
        data-wide={wide || undefined}>
        {shown.map((i, n) => (
          <li key={i.key} className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "18px minmax(0,1fr) auto" }}>
            <span className="font-mono text-[12px] text-pewter text-right">{n + 1}</span>
            <span className="flex flex-col gap-1 min-w-0">
              <span className="text-[13.5px] font-semibold text-bone leading-snug">{i.name}</span>
              <MeterBar n={i.minutes!} max={max} color={accent} height={5} />
            </span>
            <span className="font-mono text-[12.5px] text-halo tabular-nums whitespace-nowrap">{hm(i.minutes!)}</span>
          </li>
        ))}
      </ol>
      {timed.length > limit && <Expander open={open} onToggle={() => setOpen(!open)} more={"Show all " + timed.length} less="Show fewer" />}
    </div>
  );
}

export function MostUsedPanel({ shelf }: { shelf: Shelf }) {
  const section = shelf.sections.find((s) => s.timed);
  if (!section) return null;
  const caption = section.notes.find((n) => /^most used/i.test(n)) ?? section.notes.find((n) => /most used/i.test(n)) ?? (section.columns ? section.columns.name + " by " + section.columns.detail.toLowerCase() : undefined);
  return (
    <Region name="most-used" accent={AREA.software.accent} icon={BarChart3} title={"Most used " + section.label.toLowerCase()} meta={section.columns?.detail} className="xl:col-span-6">
      <TimedBars section={section} caption={caption} accent={AREA.software.accent} />
    </Region>
  );
}

export function SectionRanking({ shelf, onPick, wide }: { shelf: Shelf; onPick: (a: AreaId) => void; wide: boolean }) {
  const ranked = [...shelf.sections].sort((a, b) => b.items.length - a.items.length);
  const [open, setOpen] = useState(false);
  const shown = open ? ranked : ranked.slice(0, 9);
  const max = Math.max(1, ranked[0]?.items.length ?? 1);
  return (
    <Region name="ranking" accent={AREA.network.accent} icon={Boxes} title="Largest sections" meta={plural(ranked.length, "section")} className={wide ? "xl:col-span-12" : "xl:col-span-6"}>
      <ol className="flex flex-col gap-1.5 min-w-0">
        {shown.map((s) => (
          <li key={s.category} className="min-w-0">
            <button type="button" onClick={() => onPick(s.area)} className="group w-full grid items-center gap-x-3 text-left cursor-pointer min-w-0" style={{ gridTemplateColumns: "18px minmax(0,1fr) auto" }}>
              {(() => { const Icon = sectionIcon(s.category); return <Icon className="w-4 h-4" strokeWidth={1.8} style={{ color: AREA[s.area].accent }} />; })()}
              <span className="flex flex-col gap-1 min-w-0">
                <span className="text-[13.5px] font-semibold text-bone group-hover:text-halo leading-snug">{s.label} <span className="font-normal text-[12px] text-pewter">· {AREA[s.area].label}</span></span>
                <MeterBar n={s.items.length} max={max} color={AREA[s.area].accent} height={5} />
              </span>
              <span className="font-mono text-[12.5px] text-halo tabular-nums">{s.items.length}</span>
            </button>
          </li>
        ))}
      </ol>
      {ranked.length > 9 && <Expander open={open} onToggle={() => setOpen(!open)} more={"Show all " + ranked.length} less="Show fewer" />}
    </Region>
  );
}

export function GearOverview({ shelf, now, onPick }: { shelf: Shelf; now: number; onPick: (a: AreaId) => void }) {
  const hasTimed = shelf.sections.some((s) => s.timed);
  return (
    <div className="flex flex-col gap-6 min-w-0" data-view="overview">
      <div className="grid gap-6 xl:grid-cols-12 min-w-0">
        <InventoryPanel shelf={shelf} onPick={onPick} />
        <StandingPanel shelf={shelf} now={now} />
      </div>
      <AreaCards shelf={shelf} now={now} onPick={onPick} />
      <div className="grid gap-6 xl:grid-cols-12 min-w-0">
        <Timeline shelf={shelf} now={now} />
        <RecentPanel shelf={shelf} now={now} />
      </div>
      <div className="grid gap-6 xl:grid-cols-12 min-w-0">
        {hasTimed && <MostUsedPanel shelf={shelf} />}
        <SectionRanking shelf={shelf} onPick={onPick} wide={!hasTimed} />
      </div>
    </div>
  );
}

// ────────── An area ──────────

/** How many items a section shows before its expander. */
export const SECTION_PREVIEW = 8;
/** Text longer than this shows its opening sentences and a "Read more". */
const TILE_TEXT = 260;

export function ItemTile({ item, accent }: { item: Item; accent: string }) {
  const columns = item.columns;
  const [open, setOpen] = useState(false);
  const gone = item.state === "gone";
  const onOrder = item.state === "on-order";
  const tableRow = !!columns;
  const title = tableRow && item.detail ? item.detail : item.name;
  const blocks = (tableRow ? [item.use] : [item.detail, item.use]).filter(Boolean);
  const first = blocks[0] ?? "";
  const over = blocks.join(" ").length > TILE_TEXT;
  const firstShort = over ? lede(first, 200) : null;
  const long = over && (firstShort !== null || blocks.length > 1);
  const closed = long && !open;
  const shown = closed ? [firstShort ?? first] : blocks;
  const dates = item.firstDate && item.lastDate && item.firstDate.slice(0, 7) !== item.lastDate.slice(0, 7)
    ? dateWords(item.firstDate.slice(0, 7)) + " → " + dateWords(item.lastDate.slice(0, 7))
    : item.firstDate ? dateWords(item.firstDate.slice(0, 7)) : null;
  return (
    <article data-item={item.state} className="relative flex flex-col gap-1.5 rounded-md pl-3.5 pr-3 py-2.5 min-w-0"
      style={{
        background: gone ? tint("var(--pewter)", 5) : tint(accent, 6),
        border: "1px " + (onOrder ? "dashed " + tint(STATE_COLOR["on-order"], 55) : "solid " + tint(accent, gone ? 10 : 18)),
      }}>
      <span aria-hidden className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r" style={{ background: gone ? "var(--slate)" : onOrder ? STATE_COLOR["on-order"] : accent }} />
      {tableRow && item.name && item.detail && <span className="text-[12px] font-semibold" style={{ color: accent }}>{columns!.name}: {item.name}</span>}
      <div className="flex items-start gap-2 min-w-0">
        <h4 className={"flex-1 min-w-0 text-[15px] font-semibold leading-snug " + (gone ? "text-ash line-through" : "text-halo")}><Txt s={title} /></h4>
        {item.stateWord && <Capsule color={STATE_COLOR[item.state]} dashed={onOrder}>{item.stateWord}</Capsule>}
      </div>
      {shown.map((b, i) => (
        <p key={i} className={(i === 0 && !tableRow ? "text-[13.5px] font-medium text-bone" : "text-[13px] text-ash") + " leading-snug"}>
          {tableRow && columns!.use && words1(columns!.use) && <span className="text-pewter">{columns!.use}: </span>}
          <Txt s={b} />
        </p>
      ))}
      {long && <Expander open={open} onToggle={() => setOpen(!open)} more="Read more" less="Read less" />}
      {(item.price || dates) && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {item.price && <Capsule color={accent} title="The first price the entry names"><Tag className="w-3 h-3" strokeWidth={2} />{item.price}</Capsule>}
          {dates && <Capsule color="var(--ash)" title="The first and last dates the entry names"><CalendarDays className="w-3 h-3" strokeWidth={2} />{dates}</Capsule>}
        </div>
      )}
    </article>
  );
}

const YEAR_MS = 365.25 * 86_400_000;

/** How long an item has been on record, in years from the first date it names; null with no date. Pure. */
export function yearsOnRecord(item: Pick<Item, "firstDate">, now: number): number | null {
  if (!item.firstDate) return null;
  const t = Date.parse(item.firstDate.slice(0, 7) + "-01T00:00:00Z");
  return Number.isNaN(t) ? null : Math.max(0, (now - t) / YEAR_MS);
}

const yearsWords = (y: number) => (y < 1 ? Math.max(1, Math.round(y * 12)) + " mo" : (y < 10 ? y.toFixed(1).replace(/\.0$/, "") : String(Math.round(y))) + " y");

/**
 * A section's items drawn as one chart: each item a row with its state as a dot (owned in the area's colour, on order
 * dashed, no longer owned in slate), its name, a bar of how long it has been on record against the oldest, and its price.
 * The full written entries sit behind one expander under it.
 */
export function ItemChart({ items, accent, now }: { items: Item[]; accent: string; now: number }) {
  const ages = items.map((i) => yearsOnRecord(i, now));
  const oldest = Math.max(1, ...ages.filter((a): a is number => a !== null));
  return (
    <div data-item-chart={items.length} className="flex flex-col min-w-0">
      <div className="grid gap-x-3 pb-1 text-[12px] text-pewter min-w-0" style={{ gridTemplateColumns: "12px minmax(0,1.5fr) minmax(70px,1fr) auto" }}>
        <span /><span>Item</span><span>On record</span><span className="text-right">Price</span>
      </div>
      {items.map((i, k) => {
        const a = ages[k] ?? null;
        const gone = i.state === "gone";
        const onOrder = i.state === "on-order";
        const c = gone ? "var(--slate)" : onOrder ? STATE_COLOR["on-order"] : accent;
        const name = i.columns && i.detail ? i.detail : i.name;
        return (
          <div key={i.key} data-chart-row={i.state} className="grid items-center gap-x-3 py-1 min-w-0" style={{ gridTemplateColumns: "12px minmax(0,1.5fr) minmax(70px,1fr) auto", borderBottom: "1px solid var(--line-1)" }}>
            <span aria-hidden className="w-2.5 h-2.5 rounded-full" style={onOrder ? { boxShadow: "inset 0 0 0 1.5px " + c } : { background: c }} title={i.stateWord ?? undefined} />
            <span className={"text-[13.5px] leading-snug min-w-0 break-words " + (gone ? "text-ash line-through" : "text-bone")}><Txt s={name} />{i.columns && i.detail && i.name && <span className="text-[12px] text-pewter"> · {i.columns.name}: <Txt s={i.name} /></span>}{i.stateWord && <span className="text-[12px] text-pewter"> · {i.stateWord}</span>}</span>
            <span className="flex items-center gap-2 min-w-0">
              <span aria-hidden className="flex-1 h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                {a !== null && <span className="block h-full rounded-full" style={{ width: Math.max(3, (a / oldest) * 100) + "%", background: c }} />}
              </span>
              <span className="font-mono text-[12px] text-ash whitespace-nowrap w-[44px] text-right">{a !== null ? yearsWords(a) : "no date"}</span>
            </span>
            <span className="font-mono text-[12.5px] text-halo text-right whitespace-nowrap">{i.price ?? <span className="text-pewter">·</span>}</span>
          </div>
        );
      })}
    </div>
  );
}

/** The first amount a price names, in its units ("$1,699" is 1699, "~$2.4k" is 2400); null when it names none. Pure. */
export function priceValue(price: string | null): number | null {
  if (!price) return null;
  const m = /(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?/.exec(price);
  if (!m) return null;
  const n = parseFloat(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return m[2] && /k/i.test(m[2]) ? n * 1e3 : m[2] && /m/i.test(m[2]) ? n * 1e6 : n;
}

/**
 * Three small marks that lead a section, each from its own facts: a pip per item in its state's colour, a strip of when
 * the dated items came on record, and the priced items as bars, dearest first. A mark with nothing to draw says so.
 */
export function SectionMarks({ items, accent, now }: { items: Item[]; accent: string; now: number }) {
  const priced = items.map((i) => ({ i, v: priceValue(i.price) })).filter((x): x is { i: Item; v: number } => x.v !== null).sort((a, b) => b.v - a.v);
  const top = priced.slice(0, 5);
  const dearest = Math.max(1, ...top.map((x) => x.v));
  const dated = items.filter((i) => i.firstDate);
  const years = dated.map((i) => Number(i.firstDate!.slice(0, 4)) + (Number(i.firstDate!.slice(5, 7)) - 1) / 12);
  const nowY = new Date(now).getUTCFullYear() + new Date(now).getUTCMonth() / 12;
  const lo = Math.min(nowY - 1, ...years), hi = nowY;
  const pos = (y: number) => ((y - lo) / Math.max(0.1, hi - lo)) * 100;
  const counts = { owned: items.filter((i) => i.state === "owned").length, "on-order": items.filter((i) => i.state === "on-order").length, gone: items.filter((i) => i.state === "gone").length };
  const nameOf = (i: Item) => (i.columns && i.detail ? i.detail : i.name);
  return (
    <div data-section-marks className="grid gap-x-6 gap-y-4 sm:grid-cols-2 min-w-0">
      <div className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-col gap-1.5 min-w-0">
        <span className="text-[12px] font-semibold text-pewter">State · {counts.owned} owned{counts["on-order"] ? " · " + counts["on-order"] + " on order" : ""}{counts.gone ? " · " + counts.gone + " gone" : ""}</span>
        <div role="img" aria-label={"Items by state: " + counts.owned + " owned, " + counts["on-order"] + " on order, " + counts.gone + " no longer owned"} className="flex flex-wrap gap-[4px]">
          {items.map((i) => {
            const c = i.state === "gone" ? "var(--slate)" : i.state === "on-order" ? STATE_COLOR["on-order"] : accent;
            return <span key={i.key} data-pip={i.state} title={nameOf(i) + (i.stateWord ? " · " + i.stateWord : "")} className="w-[12px] h-[12px] rounded-[3px]"
              style={i.state === "on-order" ? { boxShadow: "inset 0 0 0 1.5px " + c } : { background: c, opacity: i.state === "gone" ? 0.6 : 1 }} />;
          })}
        </div>
      </div>
      <div className="flex flex-col gap-1.5 min-w-0">
        <span className="text-[12px] font-semibold text-pewter">Came on record · {dated.length} of {items.length} dated</span>
        {dated.length === 0 ? <span className="text-[12.5px] text-ash">No entry here names a date yet.</span> : (
          <>
            <div role="img" aria-label={"When items came on record, " + Math.floor(lo) + " to " + Math.floor(hi)} className="relative h-[18px] rounded-full" style={{ background: tint(accent, 6), boxShadow: "inset 0 0 0 1px " + tint(accent, 16) }}>
              {dated.map((i, k) => (
                <span key={i.key} data-strip-dot title={nameOf(i) + " · " + dateWords(i.firstDate!.slice(0, 7))} className="absolute top-1/2 w-[8px] h-[8px] -mt-[4px] -ml-[4px] rounded-full"
                  style={{ left: Math.min(100, Math.max(0, pos(years[k]!))).toFixed(2) + "%", background: i.state === "gone" ? "var(--slate)" : accent }} />
              ))}
            </div>
            <span className="flex justify-between font-mono text-[12px] text-pewter"><span>{Math.floor(lo)}</span><span>now</span></span>
          </>
        )}
      </div>
      </div>
      <div className="flex flex-col gap-1 min-w-0">
        <span className="text-[12px] font-semibold text-pewter">Price by item · {priced.length} priced</span>
        {top.length === 0 ? <span className="text-[12.5px] text-ash">No entry here names a price.</span> : top.map(({ i, v }) => (
          <div key={i.key} data-price-bar className="grid items-center gap-x-2 min-w-0" style={{ gridTemplateColumns: "minmax(0,1fr) minmax(40px,0.8fr) auto" }}>
            <span className="text-[12.5px] text-bone leading-snug min-w-0 break-words"><Txt s={nameOf(i)} /></span>
            <span aria-hidden className="h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
              <span className="block h-full rounded-full" style={{ width: Math.max(4, (v / dearest) * 100) + "%", background: accent }} />
            </span>
            <span className="font-mono text-[12px] text-halo whitespace-nowrap">{i.price}</span>
          </div>
        ))}
        {priced.length > top.length && <span className="text-[12px] text-pewter">and {priced.length - top.length} more priced below</span>}
      </div>
    </div>
  );
}

function groupsOf(items: Item[]): Array<{ label?: string; items: Item[] }> {
  const order: Array<string | undefined> = [];
  for (const i of items) if (!order.includes(i.subgroup)) order.push(i.subgroup);
  return order.map((label) => ({ label, items: items.filter((i) => i.subgroup === label) }));
}

export function SectionCard({ section, accent, filter, className }: { section: Section; accent: string; filter: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [entries, setEntries] = useState(false);
  const now = Date.now();
  const Icon = sectionIcon(section.category);
  const items = section.items.filter((i) => matches(filter, i) && !(section.timed && i.minutes !== null));
  const timed = section.timed && !filter.trim();
  const shownItems = open || filter.trim() ? items : items.slice(0, SECTION_PREVIEW);
  const groups = groupsOf(shownItems);
  const allGroups = groupsOf(items);
  const onOrder = section.items.filter((i) => i.state === "on-order").length;
  const gone = section.items.filter((i) => i.state === "gone").length;
  const caption = section.timed ? section.notes.find((n) => /^most used/i.test(n)) ?? section.notes.find((n) => /most used/i.test(n)) : undefined;
  const firstNote = section.notes.find((n) => n !== caption);
  const restNotes = section.notes.filter((n) => n !== firstNote && n !== caption);
  const shades = [100, 68, 46, 32, 22, 15];
  return (
    <Region id={section.anchor} name={"section-" + section.anchor} accent={accent} icon={Icon} title={section.label} className={className}
      meta={plural(section.items.length, "item")}>
      {(onOrder > 0 || gone > 0 || section.todos.length > 0 || allGroups.length > 1) && (
        <div className="flex flex-col gap-2 -mt-1 min-w-0">
          {allGroups.length > 1 && (
            <SegmentBar height={6} label={allGroups.map((g) => (g.label ?? "Main") + " " + g.items.length).join(", ")}
              parts={allGroups.map((g, i) => ({ key: g.label ?? "_", n: g.items.length, color: tint(accent, shades[i % shades.length]!) }))} />
          )}
          <div className="flex flex-wrap gap-1.5">
            {onOrder > 0 && <Capsule color={STATE_COLOR["on-order"]} dashed>{onOrder} on order</Capsule>}
            {gone > 0 && <Capsule color={STATE_COLOR.gone}>{gone} no longer owned</Capsule>}
            {section.todos.length > 0 && <Capsule color="var(--warn)">{plural(section.todos.length, "thing", "things")} to record</Capsule>}
            {allGroups.length > 1 && allGroups.map((g, i) => (
              <span key={g.label ?? "_"} className="inline-flex items-center gap-1.5 text-[12px] text-ash whitespace-nowrap">
                <span aria-hidden className="w-2 h-2 rounded-sm" style={{ background: tint(accent, shades[i % shades.length]!) }} />
                {g.label ?? "Main"} <span className="font-mono text-pewter">{g.items.length}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {firstNote && <Notes notes={[firstNote]} accent={accent} />}
      {restNotes.length > 0 && (
        <>
          {notesOpen && <Notes notes={restNotes} accent={accent} />}
          <Expander open={notesOpen} onToggle={() => setNotesOpen(!notesOpen)} more={"Read " + plural(restNotes.length, "more note")} less="Hide the notes" />
        </>
      )}
      {!filter.trim() && !section.timed && items.length > 1 && <SectionMarks items={items} accent={accent} now={now} />}
      {timed && <TimedBars section={section} caption={caption} accent={accent} limit={10} wide />}
      {groups.map((g) => (
        <div key={g.label ?? "_"} className="flex flex-col gap-2 min-w-0">
          {g.label && (
            <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-bone">
              <span aria-hidden className="h-[2px] w-4 rounded" style={{ background: accent }} />
              <Txt s={g.label} />
              <span className="font-mono text-[12px] text-pewter font-normal">{allGroups.find((x) => x.label === g.label)?.items.length ?? g.items.length}</span>
            </h3>
          )}
          <ItemChart items={g.items} accent={accent} now={now} />
          {(entries || filter.trim()) && (
            <div className="grid gap-2.5 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 270px), 1fr))" }}>
              {g.items.map((i) => <ItemTile key={i.key} item={i} accent={accent} />)}
            </div>
          )}
        </div>
      ))}
      {!filter.trim() && shownItems.length > 0 && (
        <Expander open={entries} onToggle={() => setEntries(!entries)} more={"Read the full " + plural(shownItems.length, "entry", "entries")} less="Hide the full entries" />
      )}
      {!filter.trim() && items.length > SECTION_PREVIEW && (
        <Expander open={open} onToggle={() => setOpen(!open)} more={"Show all " + items.length} less={"Show the first " + SECTION_PREVIEW} />
      )}
      {section.todos.length > 0 && !filter.trim() && (
        <div data-todos={section.todos.length} className="flex flex-col gap-1.5 rounded-md px-3 py-2.5 min-w-0" style={{ border: "1px dashed " + tint("var(--warn)", 45), background: tint("var(--warn)", 5) }}>
          <span className="flex items-center gap-2 text-[13px] font-semibold text-bone"><ClipboardList className="w-4 h-4" strokeWidth={1.8} style={{ color: "var(--warn)" }} />Still to record</span>
          <ul className="flex flex-col gap-1 min-w-0">
            {section.todos.map((t, i) => <li key={i} className="text-[13.5px] text-ash leading-snug"><Txt s={t} /></li>)}
          </ul>
        </div>
      )}
    </Region>
  );
}

/** Sections with few items and little prose sit two to a row; a lone one, and every big one, takes the full width. */
export function packSections(sections: readonly Section[]): Array<Section[]> {
  const small = (s: Section) => !s.timed && s.items.length <= 4 && s.notes.join(" ").length < 500;
  const rows: Array<Section[]> = [];
  const used = new Set<Section>();
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    if (used.has(s)) continue;
    used.add(s);
    const mate = small(s) ? sections.slice(i + 1).find((t) => small(t) && !used.has(t)) : undefined;
    if (mate) { used.add(mate); rows.push([s, mate]); }
    else rows.push([s]);
  }
  return rows;
}

function NetworkPanel({ devices, accent }: { devices: RawAsset[]; accent: string }) {
  return (
    <Region name="network-live" accent={accent} icon={Network} title="Seen on the network" meta={plural(devices.length, "device")}>
      <div className="grid gap-2.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))" }}>
        {devices.map((a, i) => (
          <div key={a.name + i} className="flex flex-col gap-0.5 rounded-md px-3 py-2 min-w-0" style={{ background: tint(accent, 6), boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}>
            <span className="text-[14px] font-semibold text-halo leading-snug"><Txt s={a.name} /></span>
            {a.detail && <span className="text-[13px] text-ash leading-snug"><Txt s={a.detail} /></span>}
            {a.ip && <span className="font-mono text-[12px] text-pewter" data-sensitive>{a.ip}</span>}
          </div>
        ))}
      </div>
    </Region>
  );
}

/** An area's dated items as dots on a time axis, a lane per section, each in its section's shade. Earlier items gather at the left. */
/**
 * An area's sections in two columns of about the same height, in reading order down each column: the first column takes
 * sections until it holds half the weight (items plus a line for every 120 characters of notes). Pure.
 */
export function balanceSections(sections: readonly Section[]): Section[][] {
  const weight = (s: Section) => 3 + Math.min(s.items.length, SECTION_PREVIEW) * 1.2 + s.notes.join(" ").length / 120 + 4;
  const total = sections.reduce((n, s) => n + weight(s), 0);
  const left: Section[] = [], right: Section[] = [];
  let acc = 0;
  for (const s of sections) {
    if (left.length === 0 || acc + weight(s) / 2 <= total / 2) { left.push(s); acc += weight(s); } else right.push(s);
  }
  return right.length ? [left, right] : [left];
}

export function AreaTimeline({ area, shelf, now, colors }: { area: AreaSummary; shelf: Shelf; now: number; colors: string[] }) {
  const span = yearSpan(shelf, now);
  if (!span) return null;
  const to = span[1];
  const from = Math.max(span[0], to - 7);
  const years = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const nowPos = new Date(now).getUTCFullYear() + new Date(now).getUTCMonth() / 12 + new Date(now).getUTCDate() / 365;
  const end = Math.max(to + 1, nowPos);
  const x = (d: string) => Math.max(0, Math.min(1, (Math.max(from, yearPos(d)) - from) / (end - from)));
  const accent = area.def.accent;
  const dated = area.sections.flatMap((s) => s.items).filter((i) => i.firstDate).length;
  if (dated === 0) return <p className="text-[13px] text-ash">None of these entries names a date yet, so there is no timeline to draw.</p>;
  const grid = { gridTemplateColumns: "minmax(96px, 170px) minmax(0,1fr) 28px" };
  return (
    <div data-area-timeline={dated} className="flex flex-col gap-2 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">When each item came on record, by section · {plural(dated, "dated item")}</span>
      {area.sections.map((s, k) => {
        const items = s.items.filter((i) => i.firstDate);
        const c = colors[k % colors.length]!;
        return (
          <div key={s.category} className="grid items-center gap-3 min-w-0" style={grid}>
            <span className="text-[12.5px] font-semibold text-bone leading-snug min-w-0 break-words">{s.label}</span>
            <div role="img" aria-label={s.label + ": " + plural(items.length, "dated item")} title={s.label + ": " + plural(items.length, "dated item")}
              className="relative h-[22px] rounded-full" style={{ background: tint(accent, 6), boxShadow: "inset 0 0 0 1px " + tint(accent, 14) }}>
              {items.map((i) => (
                <span key={i.key} aria-hidden className="absolute top-1/2 w-[9px] h-[9px] -mt-[4.5px] -ml-[4.5px] rounded-full"
                  style={{ left: (x(i.firstDate!) * 100).toFixed(2) + "%", background: i.state === "on-order" ? "transparent" : i.state === "gone" ? "var(--slate)" : c, border: "1.5px solid " + (i.state === "gone" ? "var(--slate)" : i.state === "on-order" ? STATE_COLOR["on-order"] : c) }} />
              ))}
            </div>
            <span className="font-mono text-[12px] text-ash text-right tabular-nums">{items.length}</span>
          </div>
        );
      })}
      <div className="grid gap-3 min-w-0" style={grid}>
        <span />
        <div className="flex min-w-0" aria-hidden>
          {years.map((y, i) => (
            <span key={y} className="font-mono text-[12px] text-pewter" style={{ flex: "0 0 " + (100 / (end - from)).toFixed(3) + "%" }}>
              <span className={i % 2 && years.length > 5 ? "hidden sm:inline" : ""}>{y}</span>
            </span>
          ))}
        </div>
        <span />
      </div>
    </div>
  );
}

export function AreaView({ area, shelf, now, filter }: { area: AreaSummary; shelf: Shelf; now: number; filter: string }) {
  const accent = area.def.accent;
  const Icon = AREA_ICON[area.def.id];
  const span = yearSpan(shelf, now);
  const from = span ? Math.max(span[0], span[1] - 7) : 0;
  const items = area.sections.flatMap((s) => s.items);
  const counts = span ? yearCounts(items.map((i) => (i.firstDate && Number(i.firstDate.slice(0, 4)) < from ? { ...i, firstDate: from + "-01" } : i)), from, span[1]) : [];
  const max = Math.max(1, ...area.sections.map((s) => s.items.length));
  // Each section has its own colour, the area's first, then the other series colours, so the sections read apart everywhere.
  const colors = [accent, ...SERIES.filter((c) => c !== accent)];
  const colorOf = (i: number) => colors[i % colors.length]!;
  // The inner ring: every item of the area by its state.
  const states: Array<{ key: string; label: string; value: number; color: string }> = [
    { key: "owned", label: "owned", value: items.filter((i) => i.state === "owned").length, color: STATE_COLOR.owned },
    { key: "on-order", label: "on order", value: items.filter((i) => i.state === "on-order").length, color: STATE_COLOR["on-order"] },
    { key: "gone", label: "no longer owned", value: items.filter((i) => i.state === "gone").length, color: STATE_COLOR.gone },
  ];
  const devices = area.def.id === "network" ? shelf.network.filter((a) => !filter.trim() || [a.name, a.detail, a.ip].some((f) => f?.toLowerCase().includes(filter.trim().toLowerCase()))) : [];
  const visible = filter.trim() ? area.sections.filter((s) => s.items.some((i) => matches(filter, i))) : area.sections;
  return (
    <div className="flex flex-col gap-6 min-w-0" data-view={area.def.id}>
      <Region name={"area-" + area.def.id} accent={accent} icon={Icon} title={area.def.label} meta={area.def.blurb}>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-center min-w-0">
          <HaloDial name={"area-" + area.def.id} centre={String(area.count)} sub="items"
            note={states.find((p) => p.key === "on-order")?.value ? states.find((p) => p.key === "on-order")!.value + " on order" : undefined}
            parts={area.sections.map((s, i) => ({ key: s.category, label: s.label, value: s.items.length, color: colorOf(i) }))}
            inner={states}
            label={area.def.label + ", one tick per item: " + area.sections.map((s) => s.label + " " + s.items.length).join(", ") + "; inner ring by state: " + states.map((p) => p.label + " " + p.value).join(", ")} />
          <div className="flex flex-col gap-5 min-w-0">
          <ul className="flex flex-col gap-1.5 min-w-0">
            {area.sections.map((s, i) => (
              <li key={s.category} className="min-w-0">
                <a href={"#" + s.anchor} className="group grid items-center gap-x-2.5 gap-y-1 min-w-0" style={{ gridTemplateColumns: "10px minmax(0,1fr) auto" }}>
                  <span aria-hidden className="w-2.5 h-2.5 rounded-sm" style={{ background: colorOf(i) }} />
                  <span className="text-[14px] font-semibold text-bone group-hover:text-halo leading-snug">{s.label}</span>
                  <span className="font-mono text-[13px] text-halo tabular-nums">{s.items.length}</span>
                  <span className="col-start-2 col-span-2"><MeterBar n={s.items.length} max={max} color={colorOf(i)} height={4} /></span>
                </a>
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-3 min-w-0">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 min-w-0">
              {[
                { k: noun(area.sections.length, "section"), v: String(area.sections.length), c: accent },
                { k: "with a price", v: String(area.priced), c: accent },
                { k: "on order", v: String(area.onOrder), c: STATE_COLOR["on-order"] },
                { k: "to record", v: String(area.todos), c: "var(--warn)" },
              ].map((s) => (
                <div key={s.k} data-area-stat={s.k} className="flex flex-col gap-0.5 min-w-0">
                  <dt className="order-2 text-[12px] text-ash">{s.k}</dt>
                  <dd className="order-1 font-mono text-[20px] font-light leading-none tabular-nums" style={{ color: s.c }}>{s.v}</dd>
                </div>
              ))}
            </dl>
            {counts.some((n) => n > 0) && span && (
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-[12px] text-pewter">Came on record, by year</span>
                <YearSpark counts={counts} from={from} color={accent} />
                <span className="flex justify-between font-mono text-[12px] text-pewter"><span>{"≤" + from}</span><span>{span[1]}</span></span>
              </div>
            )}
          </div>
          </div>
        </div>
        <AreaTimeline area={area} shelf={shelf} now={now} colors={colors} />
      </Region>
      {visible.length === 0 && devices.length === 0 && (
        <p className="text-[14px] text-ash">Nothing in {area.def.label.toLowerCase()} matches “{filter.trim()}”.</p>
      )}
      <div data-section-columns className="grid gap-6 xl:grid-cols-2 items-start min-w-0">
        {balanceSections(visible).map((col, c) => (
          <div key={c} className="flex flex-col gap-6 min-w-0">
            {col.map((s) => <SectionCard key={s.category} section={s} accent={colorOf(area.sections.indexOf(s))} filter={filter} />)}
          </div>
        ))}
      </div>
      {devices.length > 0 && <NetworkPanel devices={devices} accent={accent} />}
    </div>
  );
}

// ────────── Search across everything ──────────

export function SearchResults({ shelf, filter }: { shelf: Shelf; filter: string }) {
  const hits = shelf.sections.filter((s) => s.items.some((i) => matches(filter, i)));
  const n = hits.reduce((k, s) => k + s.items.filter((i) => matches(filter, i)).length, 0);
  return (
    <div className="flex flex-col gap-6 min-w-0" data-view="search">
      <p className="text-[14px] text-ash">{n ? plural(n, "item") + " in " + plural(hits.length, "section") + " match “" + filter.trim() + "”." : "Nothing matches “" + filter.trim() + "”."}</p>
      {packSections(hits).map((row) => (
        <div key={row.map((s) => s.category).join("|")} className={"grid gap-6 min-w-0 " + (row.length > 1 ? "xl:grid-cols-2" : "")}>
          {row.map((s) => <SectionCard key={s.category} section={s} accent={AREA[s.area].accent} filter={filter} />)}
        </div>
      ))}
    </div>
  );
}

// ────────── States ──────────

export function GearLoading() {
  return (
    <div data-gear-loading className="flex items-center gap-3 text-[14px] text-ash" role="status">
      <Boxes className="w-5 h-5 text-pewter" strokeWidth={1.6} />
      Reading the inventory…
    </div>
  );
}

export function GearEmpty({ reason }: { reason?: string }) {
  return (
    <Region name="empty" accent={AREA.home.accent} icon={Boxes} title="Nothing listed yet">
      <p className="text-[14px] text-ash leading-snug max-w-xl">{reason ?? "The inventory has no items in it yet. Once things are added, they show here by area, with their state, price and dates."}</p>
      <p className="text-[13.5px] text-pewter leading-snug max-w-xl mt-2">Ask your assistant to start the list: &ldquo;help me start my gear inventory&rdquo;.</p>
    </Region>
  );
}
