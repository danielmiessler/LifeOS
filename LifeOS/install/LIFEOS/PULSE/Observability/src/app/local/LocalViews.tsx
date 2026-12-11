"use client";
// The views of /local (Pulse ISA F44, ISC-887..889): what is happening in the principal's town, by section and by
// recency, drawn as marks in theme colours, one accent per section. Every view takes its data as props; page.tsx
// reads the routes and lays them out, and tests/glow-local.test.tsx renders these on made-up digests.
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Briefcase,
  Building2,
  CalendarRange,
  ChevronDown,
  Gavel,
  LayoutGrid,
  MapPin,
  Newspaper,
  Radio,
  RefreshCw,
  ScrollText,
  Shield,
  Users,
  Vote,
  type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { HaloDial } from "@/app/atlas/atlasMarks";
import {
  RECENCY_META,
  RECENCY_ORDER,
  SECTION_KEYS,
  SECTION_META,
  ageWords,
  agoWords,
  cardRows,
  crimeKind,
  crimeKinds,
  dayBins,
  digestSummary,
  feedNotes,
  lane,
  monthBins,
  newestFirst,
  recencyMix,
  recencyOf,
  shortDay,
  sourceCounts,
  whenOf,
  type Digest,
  type FeedNote,
  type History,
  type HistoryItem,
  type Item,
  type Range,
  type SectionKey,
  type SourceStatus,
} from "./localData";

export const SECTION_ICON: Record<SectionKey, LucideIcon> = {
  construction: Building2,
  crime: Shield,
  business: Briefcase,
  officials: Users,
  legislation: ScrollText,
  elections: Vote,
  arrests: Gavel,
  news: Newspaper,
};

const CAPTION = "text-[12.5px] font-semibold text-pewter";
const SOURCES_ACCENT = SERIES[1];
const LANES_ACCENT = SERIES[5];
const YEAR_ACCENT = SERIES[4];
const STATUS_TONE: Record<SourceStatus, { word: string; color: string }> = {
  ok: { word: "answered", color: SERIES[2] },
  empty: { word: "nothing new", color: "var(--pewter)" },
  unavailable: { word: "down", color: "var(--flare)" },
};
const RANGE_WORD: Record<Range, string> = { day: "today", week: "this week", month: "this month", year: "this year" };

// ────────── Marks ──────────

/** A coloured section: one glass card with an accent line along its top and a faint wash of the accent (as /life draws). */
export function Region({ name, accent, children, className }: { name: string; accent: string; children: ReactNode; className?: string }) {
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative overflow-hidden flex flex-col"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {children}
      </Panel>
    </section>
  );
}

/**
 * The shipped sample's tag while /local draws a digest never made (Pulse ISA F67), so each region's head carries the
 * compact Sample mark; the page header holds the one action. Null on the reader's own digest.
 */
export const LocalSampleContext = createContext<SampleTag | null>(null);

function RegionHead({ icon: Icon, title, accent, meta }: { icon: LucideIcon; title: ReactNode; accent: string; meta?: ReactNode }) {
  const sample = useContext(LocalSampleContext);
  return (
    <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-4 min-w-0">
      <Icon className="w-4 h-4 shrink-0 self-center" strokeWidth={1.7} style={{ color: accent }} />
      <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{title}</h2>
      {sample && <SampleMark sample={sample} compact className="self-center" />}
      {meta != null && <span className="ml-auto font-mono text-[12px] text-pewter">{meta}</span>}
    </header>
  );
}

/** A capsule in a colour: the word in the colour on a faint wash of it. */
export function Capsule({ color, children }: { color: string; children: ReactNode }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
function SegmentBar({ parts, label, name, height = 8 }: { parts: { key: string; value: number; color: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} className="flex rounded-full overflow-hidden gap-px w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} style={{ width: (p.value / Math.max(1, total)) * 100 + "%", background: p.color }} />
      ))}
    </div>
  );
}

function Legend({ rows }: { rows: { key: string; label: string; value: number; color: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 min-w-0">
      {rows.map((r) => (
        <span key={r.key} className="inline-flex items-center gap-1.5 text-[12.5px] text-ash whitespace-nowrap">
          <span aria-hidden className="w-2 h-2 rounded-[2px] shrink-0" style={{ background: r.value > 0 ? r.color : "var(--lead)" }} />
          {r.label}
          <span className="font-mono text-[12px]" style={{ color: r.value > 0 ? "var(--halo)" : "var(--pewter)" }}>{r.value}</span>
        </span>
      ))}
    </div>
  );
}

/** Counts per day (or month) as a row of bars in a colour; an empty bin is a faint stub so the run of days still reads. */
export function Spark({ bins, color, label, height = 28, name }: { bins: number[]; color: string; label: string; height?: number; name: string }) {
  const max = Math.max(1, ...bins);
  return (
    <div data-spark={name} role="img" aria-label={label} className="flex items-end gap-[2px] w-full" style={{ height }}>
      {bins.map((n, i) => (
        <span key={i} className="flex-1 rounded-[1.5px] min-w-[2px]" style={{ height: n > 0 ? Math.max(14, (n / max) * 100) + "%" : "2px", background: n > 0 ? color : "var(--lead)" }} />
      ))}
    </div>
  );
}

/** Today's items by section as one ring, the total inside. */
function RecencyDot({ item, now }: { item: Item | HistoryItem; now: number }) {
  return <span aria-hidden className="w-2 h-2 rounded-full shrink-0 self-center" style={{ background: RECENCY_META[recencyOf(item, now)].color }} />;
}

// ────────── Header ──────────

export function LocalHeaderStats({ digest, now }: { digest: Digest; now: number }) {
  const m = digest.meta;
  const parts: { k: string; v: string; c: string }[] = [];
  if (m.zip) parts.push({ k: "zip", v: m.zip, c: "var(--ash)" });
  if (m.county) parts.push({ k: "county", v: m.county + " County", c: "var(--ash)" });
  parts.push({ k: "refreshed", v: "refreshed " + agoWords(m.generated_at, now), c: digestSummary(digest, now).stale ? "var(--warn)" : "var(--ash)" });
  return (
    <div data-header-stats className="flex items-center gap-x-3 gap-y-1 flex-wrap font-mono text-[12.5px]">
      {parts.map((p) => (
        <span key={p.k} className="inline-flex items-center gap-1.5 whitespace-nowrap" style={{ color: p.c }}>
          <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: p.k === "refreshed" ? p.c : "var(--slate)" }} />
          {p.v}
        </span>
      ))}
    </div>
  );
}

export function RefreshButton({ refreshing, onClick }: { refreshing: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={refreshing}
      className="inline-flex items-center gap-2 h-9 rounded-md border border-[color:var(--line-2)] hover:border-[color:var(--line-3)] hover:text-halo disabled:opacity-50 px-3 text-[13px] font-semibold text-bone transition-colors cursor-pointer"
    >
      <RefreshCw className={refreshing ? "w-4 h-4 animate-spin" : "w-4 h-4"} />
      {refreshing ? "Researching…" : "Refresh now"}
    </button>
  );
}

/** The digest is more than a day and a half old: say so, in plain words, with what to do. */
export function StaleNote({ digest, now }: { digest: Digest; now: number }) {
  return (
    <div role="status" data-stale className="flex items-start gap-3 rounded-md px-3.5 py-2.5"
      style={{ background: "linear-gradient(90deg, " + tint("var(--warn)", 10) + ", " + tint("var(--warn)", 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 24) }}>
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--warn)" }} />
      <p className="text-[14px] text-ash leading-snug">
        This digest is <span className="text-halo font-semibold">{agoWords(digest.meta.generated_at, now).replace(" ago", "")}</span> old: the scheduled daily update may not be landing. Refresh now to fetch today&apos;s.
      </p>
    </div>
  );
}

// ────────── Today ──────────

/** What today's digest holds: the verdict, a ring of the sections, each section's count, how fresh it is, and the newest three. */
export function TodayHero({ digest, now, onOpen }: { digest: Digest; now: number; onOpen: (k: SectionKey) => void }) {
  const s = digestSummary(digest, now);
  const counts = SECTION_KEYS.map((k) => ({ key: k, n: digest[k].items.length }));
  const max = Math.max(1, ...counts.map((c) => c.n));
  const all = SECTION_KEYS.flatMap((k) => digest[k].items.map((item) => ({ k, item })));
  const mix = recencyMix(all.map((a) => a.item), now);
  const ahead = all.filter((a) => recencyOf(a.item, now) === "ahead").sort((a, b) => (whenOf(a.item) ?? 0) - (whenOf(b.item) ?? 0));
  // With nothing coming up, the newest list takes both columns.
  const newest = all.filter((a) => recencyOf(a.item, now) !== "ahead").sort((a, b) => (whenOf(b.item) ?? -Infinity) - (whenOf(a.item) ?? -Infinity)).slice(0, ahead.length > 0 ? 3 : 4);
  const city = digest.meta.city + (digest.meta.state ? ", " + digest.meta.state : "");
  return (
    <Region name="today" accent="var(--hand)">
      <RegionHead icon={MapPin} title={"Today in " + digest.meta.city} accent="var(--hand)" meta={"digest made " + agoWords(digest.meta.generated_at, now)} />
      <p data-verdict className="leading-snug text-halo font-light mb-5" style={{ fontSize: "clamp(21px, 2.2vw, 28px)" }}>
        <span className="font-mono">{s.todayItems}</span> item{s.todayItems === 1 ? "" : "s"} in today&apos;s digest
        {s.down > 0 ? (
          <>, <span className="font-mono" style={{ color: "var(--flare)" }}>{s.down}</span> of <span className="font-mono">{s.total}</span> sources down.</>
        ) : (
          <> from all <span className="font-mono">{s.total}</span> sources.</>
        )}
      </p>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
        <div data-ring="sections" className="min-w-0">
          <HaloDial name="local-today" centre={String(s.todayItems)} sub="items today"
            note={(mix.fresh + mix.week) + " this week"}
            parts={counts.map((c) => ({ key: c.key, label: SECTION_META[c.key].label, value: c.n, color: SECTION_META[c.key].accent }))}
            inner={RECENCY_ORDER.map((r) => ({ key: r, label: RECENCY_META[r].label, value: mix[r], color: RECENCY_META[r].color }))}
            label={s.todayItems + " items today across " + counts.filter((c) => c.n > 0).length + " sections, one tick per item: " + counts.filter((c) => c.n > 0).map((c) => SECTION_META[c.key].label + " " + c.n).join(", ") + "; inner ring by how fresh each item is"} />
        </div>
        <ul data-section-counts aria-label={"Today's items by section in " + city} className="grid grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-x-5 gap-y-2.5 min-w-0 w-full">
          {counts.map(({ key, n }) => {
            const Icon = SECTION_ICON[key];
            const meta = SECTION_META[key];
            const st = digest[key].source_status;
            return (
              <li key={key} className="min-w-0">
                <button type="button" onClick={() => onOpen(key)} className="w-full text-left cursor-pointer group min-w-0" aria-label={"Open " + meta.label + ", " + n + " today"}>
                  <span className="flex items-center gap-1.5 min-w-0">
                    <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: meta.accent }} />
                    <span className="text-[13px] font-semibold text-bone group-hover:text-halo min-w-0">{meta.label}</span>
                    <span className="ml-auto font-mono text-[13px]" style={{ color: n > 0 ? "var(--halo)" : "var(--pewter)" }}>{n}</span>
                  </span>
                  <span className="mt-1 flex items-center gap-2">
                    <span className="h-[5px] flex-1 rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                      <span className="block h-full rounded-full" style={{ width: (n / max) * 100 + "%", background: meta.accent }} />
                    </span>
                    {st !== "ok" && <span className="text-[12px] font-semibold" style={{ color: STATUS_TONE[st].color }}>{STATUS_TONE[st].word}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="mt-5 pt-4 border-t border-[color:var(--line-1)] flex flex-col gap-2 min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className={CAPTION}>How fresh today&apos;s items are</span>
          <span className="font-mono text-[12px] text-pewter">by the date each story carries</span>
        </div>
        <SegmentBar name="recency" label={"Today's items by age"} parts={RECENCY_ORDER.map((r) => ({ key: r, value: mix[r], color: RECENCY_META[r].color }))} />
        <Legend rows={RECENCY_ORDER.filter((r) => mix[r] > 0 || r === "fresh").map((r) => ({ key: r, label: RECENCY_META[r].label, value: mix[r], color: RECENCY_META[r].color }))} />
      </div>
      {(newest.length > 0 || ahead.length > 0) && (
        <div className="mt-4 pt-4 border-t border-[color:var(--line-1)] grid grid-cols-1 lg:grid-cols-2 gap-x-6 gap-y-4 min-w-0">
          {newest.length > 0 && (
            <div className={"min-w-0" + (ahead.length === 0 ? " lg:col-span-2" : "")}>
              <div className={CAPTION + " mb-2"}>Newest</div>
              <ul className={"grid grid-cols-1 gap-x-6 gap-y-2.5" + (ahead.length === 0 ? " lg:grid-cols-2" : "")}>
                {newest.map(({ k, item }, i) => <MiniRow key={i} k={k} item={item} now={now} />)}
              </ul>
            </div>
          )}
          {ahead.length > 0 && (
            <div className="min-w-0">
              <div className={CAPTION + " mb-2"}>Coming up</div>
              <ul className="flex flex-col gap-2.5">
                {ahead.slice(0, 3).map(({ k, item }, i) => <MiniRow key={i} k={k} item={item} now={now} />)}
              </ul>
            </div>
          )}
        </div>
      )}
    </Region>
  );
}

function MiniRow({ k, item, now }: { k: SectionKey; item: Item | HistoryItem; now: number }) {
  const meta = SECTION_META[k];
  return (
    <li className="min-w-0">
      <a href={item.url || undefined} target="_blank" rel="noreferrer" className="group flex gap-2.5 min-w-0">
        <span aria-hidden className="w-[3px] rounded-full shrink-0" style={{ background: meta.accent }} />
        <span className="min-w-0 flex flex-col gap-0.5">
          <span className="text-[14px] font-semibold text-bone leading-snug group-hover:text-halo break-words">{item.title}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
            <span className="font-semibold" style={{ color: meta.accent }}>{meta.label}</span>
            <span className="font-mono text-pewter">{ageWords(item, now)}</span>
          </span>
        </span>
      </a>
    </li>
  );
}

// ────────── Sources ──────────

/** Which sections answered today, the ones that did not, and every source error said in plain words. */
export function SourcesPanel({ digest, now }: { digest: Digest; now: number }) {
  const s = digestSummary(digest, now);
  const notes = feedNotes(digest.meta.errors);
  const [open, setOpen] = useState(false);
  const noteFor = (k: SectionKey): FeedNote[] => notes.filter((n) => n.section === k);
  const failedNames = digest.meta.sources_failed.map((k) => SECTION_META[k as SectionKey]?.label ?? k);
  return (
    <Region name="sources" accent={SOURCES_ACCENT}>
      <RegionHead icon={Radio} title="Sources" accent={SOURCES_ACCENT} meta={s.used + "/" + s.total + " sources answered"} />
      <div className="flex items-baseline gap-2 mb-2">
        <span className="font-light text-halo text-[34px] leading-none font-mono">{s.answered}</span>
        <span className="text-[14px] text-ash">of {SECTION_KEYS.length} sections answered today</span>
      </div>
      <SegmentBar name="source-status" label={s.answered + " answered, " + s.empty + " with nothing new, " + s.unavailable + " down"}
        parts={[{ key: "ok", value: s.answered, color: STATUS_TONE.ok.color }, { key: "empty", value: s.empty, color: "var(--slate)" }, { key: "unavailable", value: s.unavailable, color: STATUS_TONE.unavailable.color }]} />
      <div className="mt-2 mb-4">
        <Legend rows={[
          { key: "ok", label: "answered", value: s.answered, color: STATUS_TONE.ok.color },
          { key: "empty", label: "nothing new", value: s.empty, color: "var(--slate)" },
          { key: "down", label: "down", value: s.unavailable, color: STATUS_TONE.unavailable.color },
        ]} />
      </div>
      {failedNames.length > 0 && (
        <p className="text-[13px] mb-3" style={{ color: "var(--flare)" }}>Down: {failedNames.join(", ")}</p>
      )}
      <ul data-source-rows className="flex flex-col divide-y divide-[color:var(--line-1)] min-w-0">
        {SECTION_KEYS.map((k) => {
          const Icon = SECTION_ICON[k];
          const meta = SECTION_META[k];
          const st = digest[k].source_status;
          const mine = noteFor(k);
          const n = digest[k].items.length;
          const line = st === "unavailable" ? "No answer from this section's sources today." : mine[0]?.kind === "nofeed" ? "Filled by the daily research pass." : mine.length > 0 ? mine[0]!.text : n > 0 ? "Read cleanly." : "Read cleanly, nothing new.";
          return (
            <li key={k} data-source={k} className="py-2 flex items-start gap-2.5 min-w-0">
              <Icon className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.7} style={{ color: meta.accent }} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-[13.5px] font-semibold text-bone">{meta.label}</span>
                  <span className="font-mono text-[12px] text-pewter">{n} item{n === 1 ? "" : "s"}</span>
                  <span className="ml-auto"><Capsule color={STATUS_TONE[st].color}>{STATUS_TONE[st].word}</Capsule></span>
                </div>
                <p className="text-[12.5px] text-pewter leading-snug mt-0.5">{line}{mine.length > 1 ? " " + (mine.length - 1) + " more note" + (mine.length > 2 ? "s" : "") + " below." : ""}</p>
              </div>
            </li>
          );
        })}
      </ul>
      {notes.length > 0 && (
        <div className="mt-3 pt-3 border-t border-[color:var(--line-1)]">
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
            className="inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer hover:text-halo" style={{ color: "var(--warn)" }}>
            <ChevronDown className={"w-4 h-4 transition-transform " + (open ? "rotate-180" : "")} />
            {notes.length} source error{notes.length === 1 ? "" : "s"}, in plain words
          </button>
          {open && (
            <ul data-feed-notes className="mt-2.5 flex flex-col gap-2">
              {notes.map((n, i) => (
                <li key={i} className="flex gap-2 min-w-0 text-[13px] leading-snug">
                  <span aria-hidden className="w-[3px] rounded-full shrink-0" style={{ background: n.kind === "nofeed" ? "var(--slate)" : "var(--warn)" }} />
                  <span className="min-w-0">
                    <span className="font-semibold" style={{ color: n.section ? SECTION_META[n.section].accent : "var(--ash)" }}>{n.section ? SECTION_META[n.section].label : "General"}</span>
                    <span className="text-ash"> · {n.text}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Region>
  );
}

// ────────── Last 30 days ──────────

const LANE_DAYS = 30;

/** Every section as a lane over the last thirty days: a dot on each day that had news, larger for more. */
export function RecentLanes({ month, now, onOpen, failed }: { month: History | null; now: number; onOpen: (k: SectionKey) => void; failed?: ReactNode }) {
  const lanes = SECTION_KEYS.map((k) => ({ k, ...lane(month?.sections?.[k]?.items ?? [], LANE_DAYS, now) }));
  const inWindow = lanes.reduce((a, l) => a + l.bins.reduce((x, y) => x + y, 0), 0);
  const peak = Math.max(1, ...lanes.flatMap((l) => l.bins));
  return (
    <Region name="lanes" accent={LANES_ACCENT}>
      <RegionHead icon={CalendarRange} title="Last 30 days" accent={LANES_ACCENT} meta={month ? inWindow + " dated in the window" : undefined} />
      {failed}
      {!month && !failed && <p className="text-[13.5px] text-pewter">Reading the last month of digests…</p>}
      {month && (
        <div className="flex flex-col gap-3 min-w-0">
          {lanes.map(({ k, bins, older, ahead }) => {
            const meta = SECTION_META[k];
            const Icon = SECTION_ICON[k];
            const n = bins.reduce((a, b) => a + b, 0);
            return (
              <div key={k} data-lane={k} className="grid grid-cols-1 sm:grid-cols-[150px_minmax(0,1fr)_88px] items-center gap-x-3 gap-y-1 min-w-0">
                <button type="button" onClick={() => onOpen(k)} className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer group">
                  <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: meta.accent }} />
                  <span className="text-[13px] font-semibold text-bone group-hover:text-halo">{meta.label}</span>
                  <span className="ml-auto sm:ml-1 font-mono text-[12.5px]" style={{ color: n > 0 ? "var(--halo)" : "var(--pewter)" }}>{n}</span>
                </button>
                <div role="img" aria-label={meta.label + ": " + n + " items over the last 30 days"} className="relative h-6 min-w-0">
                  <span aria-hidden className="absolute left-0 right-0 top-1/2 h-px" style={{ background: tint(meta.accent, 22) }} />
                  {[7, 14, 21].map((w) => (
                    <span key={w} aria-hidden className="absolute top-1 bottom-1 w-px" style={{ left: ((LANE_DAYS - w - 0.5) / LANE_DAYS) * 100 + "%", background: "var(--line-1)" }} />
                  ))}
                  {bins.map((c, i) => {
                    if (c === 0) return null;
                    const d = 6 + Math.round(Math.sqrt(c / peak) * 8);
                    return (
                      <span key={i} data-dot={c} aria-hidden className="absolute top-1/2 rounded-full"
                        style={{ left: ((i + 0.5) / LANE_DAYS) * 100 + "%", width: d, height: d, marginLeft: -d / 2, marginTop: -d / 2, background: meta.accent, boxShadow: "0 0 0 2px " + tint(meta.accent, 18) }} />
                    );
                  })}
                </div>
                <div className="hidden sm:flex flex-col items-end font-mono text-[12px] leading-tight text-pewter whitespace-nowrap">
                  {older > 0 && <span>+{older} older</span>}
                  {ahead > 0 && <span style={{ color: "var(--glow)" }}>{ahead} ahead</span>}
                </div>
                {(older > 0 || ahead > 0) && (
                  <div className="sm:hidden flex gap-3 font-mono text-[12px] text-pewter">
                    {older > 0 && <span>+{older} older</span>}
                    {ahead > 0 && <span style={{ color: "var(--glow)" }}>{ahead} ahead</span>}
                  </div>
                )}
              </div>
            );
          })}
          <div className="grid grid-cols-1 sm:grid-cols-[150px_minmax(0,1fr)_88px] gap-x-3 min-w-0">
            <span className="hidden sm:block" />
            <div className="flex justify-between font-mono text-[12px] text-pewter">
              <span>30 days ago</span>
              <span>2 weeks</span>
              <span style={{ color: "var(--hand)" }}>today</span>
            </div>
          </div>
        </div>
      )}
    </Region>
  );
}

// ────────── This year ──────────

/** Twelve months by section: a cell per month, as bright as that month was busy, each row in its section's colour. */
export function YearGrid({ year, now, failed }: { year: History | null; now: number; failed?: ReactNode }) {
  const rows = SECTION_KEYS.map((k) => {
    const items = year?.sections?.[k]?.items ?? [];
    return { k, months: monthBins(items, now), total: items.length, days: year?.sections?.[k]?.days_with_data ?? 0 };
  });
  const total = rows.reduce((a, r) => a + r.total, 0);
  const header = rows[0]?.months ?? monthBins([], now);
  return (
    <Region name="year" accent={YEAR_ACCENT}>
      <RegionHead icon={LayoutGrid} title="This year" accent={YEAR_ACCENT} meta={year ? total + " items · " + year.days_covered + "/" + year.window_days + " days covered" : undefined} />
      {failed}
      {!year && !failed && <p className="text-[13.5px] text-pewter">Reading the year of digests…</p>}
      {year && (
        <div className="flex flex-col gap-2.5 min-w-0">
          <div className="hidden sm:grid grid-cols-[118px_minmax(0,1fr)_44px] gap-x-2 items-end">
            <span />
            <div className="grid grid-cols-12 gap-[3px]">
              {header.map((m, i) => (
                <span key={m.key} className="text-center font-mono text-[12px]" style={{ color: i === 11 ? "var(--hand)" : "var(--pewter)" }}>{m.label.slice(0, 1)}</span>
              ))}
            </div>
            <span className="text-right font-mono text-[12px] text-pewter">year</span>
          </div>
          {rows.map(({ k, months, total: t, days }) => {
            const meta = SECTION_META[k];
            const Icon = SECTION_ICON[k];
            const max = Math.max(1, ...months.map((m) => m.count));
            return (
              <div key={k} data-year-row={k} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[118px_minmax(0,1fr)_44px] gap-x-2 gap-y-1 items-center min-w-0">
                <span className="flex items-center gap-1.5 min-w-0">
                  <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: meta.accent }} />
                  <span className="text-[12.5px] font-semibold text-bone">{meta.label}</span>
                </span>
                <span className="sm:hidden text-right font-mono text-[12.5px] text-halo">{t} <span className="text-pewter">· {days}d</span></span>
                <div role="img" aria-label={meta.label + " by month: " + months.map((m) => m.label + " " + m.count).join(", ")} className="col-span-2 sm:col-span-1 grid grid-cols-12 gap-[3px]">
                  {months.map((m) => (
                    <span key={m.key} data-cell={m.count} className="h-[22px] rounded-[3px] flex items-center justify-center font-mono text-[12px]"
                      style={{ background: m.count > 0 ? tint(meta.accent, 16 + Math.round((m.count / max) * 70)) : "var(--lead)", color: m.count / max > 0.55 ? "var(--abyss)" : "var(--halo)" }}>
                      <span className="hidden sm:inline">{m.count > 0 ? m.count : ""}</span>
                    </span>
                  ))}
                </div>
                <span className="hidden sm:block text-right font-mono text-[12.5px] text-halo">{t}</span>
              </div>
            );
          })}
          <div className="sm:hidden flex justify-between font-mono text-[12px] text-pewter">
            <span>{header[0]?.label}</span>
            <span style={{ color: "var(--hand)" }}>{header[11]?.label}</span>
          </div>
          <p className="text-[12.5px] text-pewter pt-1">Each cell is one month, by the date the story carries; brighter is busier.</p>
        </div>
      )}
    </Region>
  );
}

// ────────── Browse ──────────

export type SectionTab = "all" | SectionKey;

/** The section picker: All and the eight sections as tiles with their counts, a grid on a phone and one row on a wide screen. */
export function SectionPicker({ active, counts, total, onChange }: { active: SectionTab; counts: Record<SectionKey, number>; total: number; onChange: (t: SectionTab) => void }) {
  const tabs: { id: SectionTab; label: string; icon: LucideIcon; accent: string; n: number }[] = [
    { id: "all", label: "All", icon: LayoutGrid, accent: "var(--hand)", n: total },
    ...SECTION_KEYS.map((k) => ({ id: k as SectionTab, label: SECTION_META[k].label, icon: SECTION_ICON[k], accent: SECTION_META[k].accent, n: counts[k] })),
  ];
  return (
    <div role="tablist" aria-label="Sections" data-section-picker className="grid grid-cols-3 sm:grid-cols-5 xl:grid-cols-9 gap-2">
      {tabs.map((t) => {
        const on = active === t.id;
        const Icon = t.icon;
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} onClick={() => onChange(t.id)}
            className="min-h-[52px] rounded-md px-2.5 py-1.5 flex flex-col items-start justify-center gap-0.5 text-left cursor-pointer transition-colors min-w-0"
            style={on ? { background: tint(t.accent, 16), boxShadow: "inset 0 0 0 1.5px " + t.accent } : { background: tint(t.accent, 4), boxShadow: "inset 0 0 0 1px " + tint(t.accent, 20) }}>
            <span className="flex items-center gap-1.5 w-full">
              <Icon className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: t.accent }} />
              <span className="ml-auto font-mono text-[13px]" style={{ color: t.n > 0 ? "var(--halo)" : "var(--pewter)" }}>{t.n}</span>
            </span>
            <span className={"text-[12.5px] font-semibold leading-tight " + (on ? "text-halo" : "text-ash")}>{t.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** One section in the All grid: its count, its last thirty days, and its newest items (topped up from earlier days when today is thin). */
export function SectionCard({ k, rows, count, range, status, daysWithData, spark, loading, now, onOpen }: {
  k: SectionKey;
  rows: { item: Item | HistoryItem; earlier: boolean }[];
  count: number;
  range: Range;
  status?: SourceStatus;
  daysWithData?: number;
  spark: number[];
  loading?: boolean;
  now: number;
  onOpen: () => void;
}) {
  const meta = SECTION_META[k];
  const Icon = SECTION_ICON[k];
  const shown = rows.filter((r) => !r.earlier).length;
  return (
    <Region name={"card-" + k} accent={meta.accent}>
      <header className="flex items-center gap-2 min-w-0 mb-3">
        <button type="button" onClick={onOpen} className="inline-flex items-center gap-2 cursor-pointer min-w-0 group">
          <Icon className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: meta.accent }} />
          <span className="text-[16px] font-bold text-halo group-hover:underline underline-offset-4">{meta.label}</span>
        </button>
        <span className="ml-auto">
          {status ? <Capsule color={STATUS_TONE[status].color}>{STATUS_TONE[status].word}</Capsule>
            : daysWithData != null ? <Capsule color={meta.accent}>{daysWithData}d with news</Capsule> : null}
        </span>
      </header>
      <div className="flex items-end gap-3 mb-3 min-w-0">
        <div className="shrink-0">
          <div className="font-light text-halo text-[32px] leading-none">{count}</div>
          <div className="text-[12px] text-pewter mt-1">{RANGE_WORD[range]}</div>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-right font-mono text-[12px] text-pewter mb-1">per day, last 30 days</div>
          <Spark name={k} bins={spark} color={meta.accent} label={meta.label + ", items per day over the last 30 days"} />
        </div>
      </div>
      {loading ? (
        <p className="text-[13.5px] text-pewter">Reading this window…</p>
      ) : rows.length === 0 ? (
        <div data-empty className="flex-1 flex items-start gap-2.5 rounded-md px-3 py-3" style={{ background: tint(meta.accent, 5) }}>
          <Icon className="w-4 h-4 shrink-0 mt-0.5 text-pewter" strokeWidth={1.6} />
          <p className="text-[13.5px] text-ash leading-snug">
            {status === "unavailable" ? "This section's sources did not answer today, so nothing could be read." : meta.empty}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-3 flex-1 min-w-0">
          {rows.map(({ item, earlier }, i) => (
            <li key={i} className="min-w-0">
              {earlier && (i === 0 || !rows[i - 1]!.earlier) && (
                <div className="text-[12px] font-semibold text-pewter mb-1.5">{shown === 0 ? "Nothing new today · earlier" : "Earlier"}</div>
              )}
              <a href={item.url || undefined} target="_blank" rel="noreferrer" className="group flex gap-2.5 min-w-0">
                <span aria-hidden className="w-[2px] rounded-full shrink-0" style={{ background: earlier ? tint(meta.accent, 35) : meta.accent }} />
                <span className="min-w-0 flex flex-col gap-0.5">
                  <span className={"text-[14px] font-semibold leading-snug group-hover:text-halo break-words " + (earlier ? "text-ash" : "text-bone")}>{item.title}</span>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[12px] text-pewter">
                    <RecencyDot item={item} now={now} />
                    <span>{ageWords(item, now)}</span>
                    <span className="break-words">{item.source}</span>
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {count > shown && shown > 0 ? (
        <button type="button" onClick={onOpen} className="mt-3 self-start font-mono text-[12.5px] text-ash hover:text-halo cursor-pointer">+{count - shown} more →</button>
      ) : (
        <button type="button" onClick={onOpen} className="mt-3 self-start font-mono text-[12.5px] text-pewter hover:text-halo cursor-pointer">Open {meta.label} →</button>
      )}
    </Region>
  );
}

const FIRST_ROWS = 20;
const RENDER_CAP = 120;

/** One section opened: its numbers drawn (per day, by source, by kind for crime, by age), then every item, grouped by day in a range. */
export function SectionDetail({ k, items, range, status, daysWithData, month, notes, now }: {
  k: SectionKey;
  items: (Item | HistoryItem)[];
  range: Range;
  status?: SourceStatus;
  daysWithData?: number;
  month: History | null;
  notes: FeedNote[];
  now: number;
}) {
  const meta = SECTION_META[k];
  const Icon = SECTION_ICON[k];
  const [all, setAll] = useState(false);
  const sources = sourceCounts(items);
  const kinds = k === "crime" ? crimeKinds(items) : [];
  const mix = recencyMix(items, now);
  const perDay = dayBins(month?.sections?.[k]?.items ?? items, LANE_DAYS, now);
  const palette = [meta.accent, tint(meta.accent, 70), tint(meta.accent, 48), tint(meta.accent, 30), "var(--slate)"];
  const top = (rows: { name: string; n: number }[]) => {
    const head = rows.slice(0, 4);
    const rest = rows.slice(4).reduce((a, r) => a + r.n, 0);
    return rest > 0 ? [...head, { name: "Others", n: rest }] : head;
  };
  const ordered = range === "day" ? newestFirst(items) : items;
  const capped = ordered.slice(0, RENDER_CAP);
  const visible = all ? capped : capped.slice(0, FIRST_ROWS);
  const groups: { label: string; items: (Item | HistoryItem)[] }[] = [];
  if (range === "day") groups.push({ label: "", items: visible });
  else {
    const map = new Map<string, (Item | HistoryItem)[]>();
    for (const it of visible) {
      const d = (it as HistoryItem).digest_date || it.date || "undated";
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(it);
    }
    for (const [d, list] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
      const t = Date.parse(d.length === 10 ? d + "T12:00:00Z" : d);
      groups.push({ label: d === "undated" ? "Undated" : Number.isFinite(t) ? shortDay(t, now) : d, items: list });
    }
  }
  return (
    <div className="flex flex-col gap-6 min-w-0" data-section-detail={k}>
      <Region name={"detail-" + k} accent={meta.accent}>
        <div className="grid grid-cols-1 lg:grid-cols-[220px_minmax(0,1fr)_minmax(0,1fr)] gap-x-8 gap-y-5 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 mb-2">
              <Icon className="w-5 h-5 shrink-0" strokeWidth={1.6} style={{ color: meta.accent }} />
              <h2 className="text-[19px] font-bold text-halo">{meta.label}</h2>
            </div>
            <div className="font-light text-halo text-[44px] leading-none">{items.length}</div>
            <div className="text-[13px] text-ash mt-1.5">item{items.length === 1 ? "" : "s"} {RANGE_WORD[range]}</div>
            <div className="flex flex-wrap gap-2 mt-3">
              {status && <Capsule color={STATUS_TONE[status].color}>{STATUS_TONE[status].word}</Capsule>}
              {daysWithData != null && <Capsule color={meta.accent}>{daysWithData}d with news</Capsule>}
            </div>
          </div>
          <div className="min-w-0 flex flex-col gap-2">
            <div className={CAPTION}>Per day, last 30 days</div>
            <Spark name={"detail-" + k} bins={perDay} color={meta.accent} height={64} label={meta.label + ", items per day over the last 30 days"} />
            <div className="flex justify-between font-mono text-[12px] text-pewter"><span>30 days ago</span><span>today</span></div>
            <div className={CAPTION + " mt-2"}>By age</div>
            <SegmentBar name={"age-" + k} label={meta.label + " items by age"} parts={RECENCY_ORDER.map((r) => ({ key: r, value: mix[r], color: RECENCY_META[r].color }))} />
            <Legend rows={RECENCY_ORDER.filter((r) => mix[r] > 0).map((r) => ({ key: r, label: RECENCY_META[r].label, value: mix[r], color: RECENCY_META[r].color }))} />
          </div>
          <div className="min-w-0 flex flex-col gap-2">
            {kinds.length > 0 && (
              <>
                <div className={CAPTION}>By kind</div>
                <SegmentBar name={"kinds-" + k} label={meta.label + " by kind"} parts={top(kinds).map((r, i) => ({ key: r.name, value: r.n, color: palette[i] ?? "var(--slate)" }))} />
                <Legend rows={top(kinds).map((r, i) => ({ key: r.name, label: r.name, value: r.n, color: palette[i] ?? "var(--slate)" }))} />
              </>
            )}
            <div className={CAPTION + (kinds.length > 0 ? " mt-2" : "")}>By source</div>
            {sources.length > 0 ? (
              <>
                <SegmentBar name={"sources-" + k} label={meta.label + " by source"} parts={top(sources).map((r, i) => ({ key: r.name, value: r.n, color: palette[i] ?? "var(--slate)" }))} />
                <Legend rows={top(sources).map((r, i) => ({ key: r.name, label: r.name, value: r.n, color: palette[i] ?? "var(--slate)" }))} />
              </>
            ) : (
              <p className="text-[13px] text-pewter">No sources in this window.</p>
            )}
            {notes.length > 0 && (
              <ul className="mt-2 flex flex-col gap-1.5">
                {notes.map((n, i) => (
                  <li key={i} className="flex gap-2 text-[12.5px] text-ash leading-snug">
                    <span aria-hidden className="w-[3px] rounded-full shrink-0" style={{ background: n.kind === "nofeed" ? "var(--slate)" : "var(--warn)" }} />
                    {n.text}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Region>
      <Region name={"items-" + k} accent={meta.accent}>
        {items.length === 0 ? (
          <div data-empty className="flex flex-col items-center text-center gap-2 py-10">
            <span className="w-12 h-12 rounded-full flex items-center justify-center" style={{ background: tint(meta.accent, 10), boxShadow: "inset 0 0 0 1px " + tint(meta.accent, 30) }}>
              <Icon className="w-5 h-5" strokeWidth={1.6} style={{ color: meta.accent }} />
            </span>
            <p className="text-[15px] font-semibold text-ash">{status === "unavailable" ? "This section's sources did not answer today." : meta.empty}</p>
            <p className="text-[13px] text-pewter">Pick Week, Month or Year above to look further back.</p>
          </div>
        ) : (
          <div className="flex flex-col gap-6 min-w-0">
            {ordered.length > RENDER_CAP && all && (
              <p className="font-mono text-[12.5px] text-pewter">showing newest {RENDER_CAP} of {ordered.length} items</p>
            )}
            {groups.map((g, gi) => (
              <div key={gi} className="min-w-0">
                {g.label && (
                  <div className="flex items-center gap-2 mb-3 pb-1.5 border-b border-[color:var(--line-1)]">
                    <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: meta.accent }} />
                    <span className="font-mono text-[12.5px] text-ash">{g.label}</span>
                    <span className="font-mono text-[12px] text-pewter">· {g.items.length}</span>
                  </div>
                )}
                <ul className="grid grid-cols-1 xl:grid-cols-2 gap-x-10 gap-y-5">
                  {g.items.map((item, i) => <ItemRow key={i} item={item} accent={meta.accent} kind={k === "crime" ? crimeKind(item.title) : null} absolute={range === "month" || range === "year"} now={now} />)}
                </ul>
              </div>
            ))}
            {capped.length > FIRST_ROWS && (
              <button type="button" aria-expanded={all} onClick={() => setAll((a) => !a)}
                className="self-start inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer hover:text-halo" style={{ color: meta.accent }}>
                <ChevronDown className={"w-4 h-4 transition-transform " + (all ? "rotate-180" : "")} />
                {all ? "Show the newest " + FIRST_ROWS : "Show all " + Math.min(ordered.length, RENDER_CAP) + (ordered.length > RENDER_CAP ? " newest of " + ordered.length : "")}
              </button>
            )}
          </div>
        )}
      </Region>
    </div>
  );
}

function ItemRow({ item, accent, kind, absolute, now }: { item: Item | HistoryItem; accent: string; kind: string | null; absolute: boolean; now: number }) {
  const t = whenOf(item);
  return (
    <li className="min-w-0">
      <a href={item.url || undefined} target="_blank" rel="noreferrer" className="group block pl-3.5 border-l-2 transition-colors min-w-0" style={{ borderColor: tint(accent, 55) }}>
        <div className="text-[15px] font-semibold text-bone leading-snug group-hover:text-halo break-words">{item.title}</div>
        {item.summary && item.summary.toLowerCase() !== item.title.toLowerCase() ? (
          <p className="mt-1 text-[13.5px] text-ash leading-relaxed break-words">{item.summary}</p>
        ) : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[12px] text-pewter">
          {kind && <Capsule color={accent}>{kind}</Capsule>}
          <RecencyDot item={item} now={now} />
          <span>{absolute && t !== null ? shortDay(t, now) : ageWords(item, now)}</span>
          {item.source && <span className="break-words">· {item.source}</span>}
        </div>
      </a>
    </li>
  );
}

/** First load: the page's frame drawn quietly, no motion. */
export function LocalLoading() {
  return (
    <div data-loading className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-6">
      {[0, 1].map((i) => (
        <div key={i} className="glass rounded-lg p-5 h-[280px] flex flex-col gap-3">
          <span className="h-4 w-40 rounded" style={{ background: "var(--lead)" }} />
          <span className="h-3 w-64 rounded" style={{ background: tint("var(--lead)", 60) }} />
          <span className="mt-auto text-[13.5px] text-pewter">Reading today&apos;s local digest…</span>
        </div>
      ))}
    </div>
  );
}

/** No digest has been made yet: what that means and the one thing to do. */
export function NotYetMade({ action, reason, note }: { action: ReactNode; reason?: string; note?: string | null }) {
  return (
    <Region name="not-yet" accent="var(--hand)">
      <div className="flex items-start gap-4">
        <span className="w-11 h-11 rounded-full flex items-center justify-center shrink-0" style={{ background: tint("var(--hand)", 10), boxShadow: "inset 0 0 0 1px " + tint("var(--hand)", 30) }}>
          <MapPin className="w-5 h-5" style={{ color: "var(--hand)" }} />
        </span>
        <div className="min-w-0">
          <p className="text-[16px] font-bold text-halo">No local digest yet.</p>
          <p className="text-[14px] text-ash mt-1 leading-snug">{reason ?? "The first one has not been made. Refresh now to make it, or the scheduled daily update will."}</p>
          <div className="mt-4">{action}</div>
          {note && <p role="status" className="text-[13.5px] text-ash mt-3 leading-snug">{note}</p>}
        </div>
      </div>
    </Region>
  );
}
