"use client";
// The drawn parts of /prioritize (Pulse ISA F44, ISC-1042): the summary and the three in focus as ranked cards, every
// recommendation on one ranked chart with its priority, confidence, how often it was seen and its category, what the
// ranking read from each source, and each category in its own colour with its items, sources and dismiss. Each view
// takes its data as props so tests/glow-prioritize.test.tsx renders them without a server. Colours are theme variables
// only (HALO-13): the series palette for categories and sources, the hand accent for what is due now.
import { useState } from "react";
import { ExternalLink, Inbox, ListOrdered, Sparkles } from "lucide-react";
import { Capsule, HaloDial, Legend, QuietState, Region, SegmentBar, Swatch, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { countWord } from "@/lib/count-words";
import { fmtClock, fmtDate, zonedDayKey } from "@/lib/time";

export interface Evidence { ref: string; source: string; label: string; url?: string }
export interface Recommendation {
  id: string; category: string; title: string; why: string; next_action: string;
  priority: "now" | "soon" | "later"; confidence: 1 | 2 | 3 | 4 | 5; evidence?: Evidence[]; first_seen: string; seen_count: number;
}

export const PRIORITY_TONE: Record<Recommendation["priority"], string> = { now: "var(--hand)", soon: SERIES[1]!, later: QUIET };
const CATEGORY_ORDER = ["work", "lifeos", "research", "project", "telos", "content"];
export const CATEGORY_LABEL: Record<string, string> = { work: "Work queue", lifeos: "LifeOS", research: "Research", project: "New projects", telos: "TELOS updates", content: "Content ideas" };
export const categoryLabel = (c: string) => CATEGORY_LABEL[c] ?? c.replace(/[-_]/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());

/** The categories in the page's order (the known ones first, then the rest as they come). Pure. */
export function orderCategories(recs: readonly Recommendation[]): string[] {
  const present = [...new Set(recs.map((r) => r.category))];
  return [...CATEGORY_ORDER.filter((c) => present.includes(c)), ...present.filter((c) => !CATEGORY_ORDER.includes(c))];
}
export const categoryColor = (order: readonly string[], c: string) => SERIES[Math.max(0, order.indexOf(c)) % SERIES.length]!;

/** The recommendations by priority, now first. Pure. */
export function priorityParts(recs: readonly Recommendation[]): Part[] {
  return (["now", "soon", "later"] as const).map((p) => ({ key: p, label: p, value: recs.filter((r) => r.priority === p).length, color: PRIORITY_TONE[p] }));
}

/** What the ranking read, source by source, largest first, a source that failed to read marked. Pure. */
export function inputRows(inputs: Record<string, number>, errors: Record<string, string>): Array<{ source: string; count: number; error: string | null; color: string }> {
  const keys = [...new Set([...Object.keys(inputs), ...Object.keys(errors)])];
  return keys.map((k, i) => ({ source: k, count: inputs[k] ?? 0, error: errors[k] ? plainSourceError(errors[k]!) : null, color: SERIES[(i + 2) % SERIES.length]! }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));
}

const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The sources a run reads, in words a new reader knows; an unknown key reads as its own words, never as a slug. */
const SOURCE_LABEL: Record<string, string> = {
  work: "Work queue", achilles: "Security findings", telos: "TELOS goals", captures: "Captures", capture: "Captures",
  knowledge: "Knowledge notes", upgrades: "Upgrade ideas", errata: "Complaints", workflows: "Workflows", synapse: "Synapse", review: "Review queue",
};
export const sourceLabel = (k: string) => SOURCE_LABEL[k] ?? sentence(k.replace(/[-_]+/g, " ").trim());

/**
 * What one piece of evidence is, in a word, for its chip: a work card keeps its number ("Card #41"), a goal or strategy
 * says so, and every other source names its kind; the raw ref stays in the chip's title for the reader who wants it. Pure.
 */
export function evidenceKind(ev: Evidence): string {
  const ref = ev.ref.trim();
  if (ev.source === "work") return /^#\d+$/.test(ref) ? "Card " + ref : "Card";
  if (ev.source === "telos") return /^G\d/i.test(ref) ? "Goal" : /^S\d/i.test(ref) ? "Strategy" : "TELOS";
  const KIND: Record<string, string> = { achilles: "Finding", errata: "Complaint", workflows: "Workflow", knowledge: "Note", captures: "Capture", capture: "Capture", upgrades: "Upgrade", synapse: "Capture", review: "Proposal" };
  return KIND[ev.source] ?? sourceLabel(ev.source);
}

/**
 * The category cards split into two columns of near-equal height, each keeping the page's order: every card goes to the
 * shorter column so far, a card's height read from its rows and evidence lines. Pure.
 */
export function balanceColumns(order: readonly string[], recs: readonly Recommendation[]): [string[], string[]] {
  const cols: [string[], string[]] = [[], []];
  const h = [0, 0];
  for (const c of order) {
    const rows = recs.filter((r) => r.category === c);
    const weight = 2 + rows.reduce((s, r) => s + 5 + (r.evidence?.length ?? 0), 0);
    const i = h[0]! <= h[1]! ? 0 : 1;
    cols[i].push(c);
    h[i] += weight;
  }
  return cols;
}

/** A source's read failure in plain words. Pure. */
export function plainSourceError(msg: string): string {
  if (/JSON|parse|unterminated|unexpected token/i.test(msg)) return "its saved list could not be read";
  if (/timed? ?out|timeout/i.test(msg)) return "it did not answer in time";
  if (/ENOENT|no such file|not found/i.test(msg)) return "it has nothing saved yet";
  // a reader that was stopped (exit null) or failed (exit N) before it answered; its own error text is not for the page
  if (/\bexit (null|\d+)\b|ENOBUFS|SIGTERM|SIGKILL/i.test(msg)) return "its reader stopped before it answered";
  return withLocalTimes(msg.replace(/^error:\s*/i, "").replace(/:\s*$/, ""));
}

/** Every ISO time in a line of words, read as local HH:mm (or "30 Nov HH:mm" when not today). Pure but for the clock. */
export function withLocalTimes(s: string, now = Date.now()): string {
  return s.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, (iso) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return iso;
    const sameDay = zonedDayKey(new Date(t)) === zonedDayKey(new Date(now));
    return sameDay ? fmtClock(t) : fmtDate(t) + " " + fmtClock(t);
  });
}

/** How long ago, short. Pure but for the clock given. */
export function ago(iso: string, now: number): string {
  const m = Math.floor((now - Date.parse(iso)) / 60000);
  if (!Number.isFinite(m)) return "—";
  if (m < 1) return "now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

/** Confidence as five pips, the held ones in the tone. */
export function ConfidencePips({ n, tone }: { n: number; tone: string }) {
  return (
    <span role="img" aria-label={"confidence " + n + " of 5"} title={"confidence " + n + " of 5"} className="inline-flex items-center gap-[3px]">
      {[1, 2, 3, 4, 5].map((i) => <span key={i} className="w-[5px] rounded-[1px]" style={{ height: 6 + i * 2, background: i <= n ? tone : "var(--lead)" }} />)}
    </span>
  );
}

/** The page's answer: the summary, then the three in focus as ranked cards. */
export function FocusRegion({ summary, focus, now }: { summary: string; focus: Recommendation[]; now: number }) {
  return (
    <Region name="prioritize-focus" accent={"var(--hand)"} icon={<Sparkles size={16} />} title="What to work on" meta={focus.length ? focus.length + " in focus" : undefined}>
      <p className="m-0 text-bone text-[17px] sm:text-[19px] leading-relaxed max-w-[80ch]">{summary}</p>
      {focus.length > 0 && (
        <div className="grid gap-3 md:grid-cols-3 min-w-0">
          {focus.slice(0, 3).map((rec, i) => {
            const tone = PRIORITY_TONE[rec.priority];
            return (
              <article key={rec.id} data-focus={i + 1} className="relative flex flex-col gap-2 rounded-lg p-4 min-w-0"
                style={{ background: "linear-gradient(150deg, " + tint(tone, i === 0 ? 16 : 10) + ", " + tint(tone, 2) + " 80%)", boxShadow: "inset 0 0 0 " + (i === 0 ? 2 : 1) + "px " + tint(tone, i === 0 ? 60 : 28) }}>
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex items-center justify-center w-9 h-9 rounded-full font-mono text-[16px] font-bold shrink-0" style={{ background: tint(tone, 22), color: "var(--halo)", boxShadow: "inset 0 0 0 2px " + tint(tone, 70) }}>{i + 1}</span>
                  <Capsule color={tone}>{rec.priority}</Capsule>
                  <ConfidencePips n={rec.confidence} tone={tone} />
                  <span className="ml-auto font-mono text-[12px] text-pewter whitespace-nowrap">{rec.seen_count}× · {ago(rec.first_seen, now)}</span>
                </div>
                <div className={i === 0 ? "text-[16.5px] font-bold text-halo leading-snug" : "text-[15px] font-semibold text-bone leading-snug"}>{rec.title}</div>
                <div className="text-[13.5px] text-ash leading-relaxed"><span className="text-[12.5px] font-semibold text-pewter mr-1.5">Why</span>{rec.why}</div>
                <div className="text-[13.5px] text-bone leading-relaxed"><span className="text-[12.5px] font-semibold mr-1.5" style={{ color: tone }}>Next →</span>{rec.next_action}</div>
              </article>
            );
          })}
        </div>
      )}
    </Region>
  );
}

/** Ranking rows shown before "Show all". */
const RANK_ROWS = 8;

/** Every recommendation on one ranked chart: its rank, priority, confidence, how often it came back, and its category. */
export function RankChart({ recs, order, now }: { recs: Recommendation[]; order: string[]; now: number }) {
  // the first rows show, the rest open in place: every one also sits in its category's section below, and a full list
  // left a tall empty column beside the ranking (F44 ISC-1044)
  const [all, setAll] = useState(false);
  const prio = priorityParts(recs);
  const cats: Part[] = order.map((c) => ({ key: c, label: categoryLabel(c), value: recs.filter((r) => r.category === c).length, color: categoryColor(order, c) }));
  const maxSeen = Math.max(1, ...recs.map((r) => r.seen_count));
  return (
    <Region name="prioritize-rank" accent={SERIES[1]!} icon={<ListOrdered size={16} />} title="The ranking" meta={countWord(recs.length, "recommendation")}>
      <div className="grid gap-5 md:grid-cols-[minmax(0,330px)_minmax(0,1fr)] items-center min-w-0">
        {/* the legend beside names every category and priority, so the ring draws without its small sector labels */}
        <HaloDial parts={cats} inner={prio} centre={fmt(recs.length)} sub="ranked" name="prioritize-dial" sectorLabels={false} label={recs.length + " recommendations: by category " + cats.map((p) => p.label + " " + p.value).join(", ") + "; by priority " + prio.map((p) => p.label + " " + p.value).join(", ")} />
        <div className="flex flex-col gap-4 min-w-0">
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="text-[12.5px] font-semibold text-pewter">By priority (inner ring)</div>
          <SegmentBar parts={prio} name="prio" label={"By priority: " + prio.map((p) => p.label + " " + p.value).join(", ")} />
          <Legend parts={prio} />
        </div>
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="text-[12.5px] font-semibold text-pewter">By category (outer ring)</div>
          <SegmentBar parts={cats} name="cats" label={"By category: " + cats.map((p) => p.label + " " + p.value).join(", ")} />
          <Legend parts={cats} />
        </div>
        </div>
      </div>
      <ol id="prioritize-rank-list" className="flex flex-col min-w-0" data-rank-chart>
        {(all ? recs : recs.slice(0, RANK_ROWS)).map((r, i) => {
          const tone = PRIORITY_TONE[r.priority];
          const cc = categoryColor(order, r.category);
          return (
            <li key={r.id} className="grid items-center gap-x-3 py-1.5 border-b border-[color:var(--line-1)] last:border-b-0 min-w-0 grid-cols-[26px_minmax(0,1fr)_auto] md:grid-cols-[26px_minmax(0,1fr)_64px_minmax(80px,140px)_auto]">
              <span className="font-mono text-[12.5px] text-pewter text-right">{i + 1}</span>
              <span className="min-w-0 flex items-center gap-2">
                <span aria-hidden className="w-[3px] self-stretch rounded-full shrink-0" style={{ background: tone }} />
                <span className="min-w-0">
                  <span className="block text-[13.5px] font-semibold text-bone leading-snug break-words">{r.title}</span>
                  <span className="flex items-center gap-1.5 text-[12px] text-pewter"><Swatch color={cc} round />{categoryLabel(r.category)} · {r.priority} · first seen {ago(r.first_seen, now)}</span>
                </span>
              </span>
              <span className="hidden md:inline-flex justify-center"><ConfidencePips n={r.confidence} tone={tone} /></span>
              <span className="hidden md:block" title={"seen " + r.seen_count + " times"}>
                <span aria-hidden className="block h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(4, (r.seen_count / maxSeen) * 100) + "%", background: cc }} /></span>
              </span>
              <span className="font-mono text-[12px] text-halo whitespace-nowrap">{r.seen_count}×</span>
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-[12px] text-pewter">
        {recs.length > RANK_ROWS
          ? <button type="button" aria-expanded={all} aria-controls="prioritize-rank-list" onClick={() => setAll((v) => !v)}
              className="min-h-11 text-[13px] font-semibold text-ash underline decoration-[color:var(--slate)] underline-offset-4 hover:text-halo">{all ? "Show the first " + RANK_ROWS : "Show all " + recs.length}</button>
          : <span />}
        <span className="hidden md:flex gap-6"><span>confidence</span><span>times seen</span></span>
      </div>
    </Region>
  );
}

/** What the ranking read from each source, a source that failed marked in plain words. */
export function InputsRegion({ inputs, errors, model, runs, skips, dismissed }: { inputs: Record<string, number>; errors: Record<string, string>; model?: string | null; runs?: number; skips?: number; dismissed: number }) {
  const rows = inputRows(inputs, errors);
  const max = Math.max(1, ...rows.map((r) => r.count));
  const total = rows.reduce((s, r) => s + r.count, 0);
  return (
    <Region name="prioritize-inputs" accent={SERIES[5]!} icon={<Inbox size={16} />} title="What it read" meta={countWord(total, "input") + (model ? " · " + model : "")}>
      <ul className="flex flex-col gap-1.5 min-w-0">
        {rows.map((r) => (
          <li key={r.source} data-input={r.source} className="grid grid-cols-[minmax(0,1fr)_minmax(60px,1.3fr)_auto] items-center gap-x-3 min-w-0">
            <span className="inline-flex items-center gap-2 min-w-0 text-[13px] text-bone"><Swatch color={r.error ? WARN : r.color} /><span className="break-words min-w-0">{sourceLabel(r.source)}</span></span>
            {r.error && r.count === 0
              ? <span className="col-span-2 justify-self-end"><Capsule color={WARN}>not read this run</Capsule></span>
              : <>
                  <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>{r.count > 0 && <span className="block h-full rounded-full" style={{ width: Math.max(4, (r.count / max) * 100) + "%", background: r.color }} />}</span>
                  <span className="font-mono text-[12.5px] text-halo text-right">{r.count}</span>
                </>}
            {r.error && <span data-input-error className="col-span-3 text-[12.5px] leading-snug text-ash pl-[22px]">{sentence(r.error)}; the ranking used the other sources.</span>}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2 pt-1">
        {runs !== undefined && <Capsule color={GOOD}>{fmt(runs)} runs</Capsule>}
        {skips !== undefined && <Capsule color={QUIET}>{fmt(skips)} skipped, nothing new</Capsule>}
        <Capsule color={dismissed ? SERIES[4]! : QUIET}>{dismissed} dismissed</Capsule>
      </div>
    </Region>
  );
}

/** How the ranking weighs: every recommendation in a cell of priority against confidence, the cell deeper the more it holds. */
export function PriorityMatrix({ recs }: { recs: Recommendation[] }) {
  const rows = ["now", "soon", "later"] as const;
  const max = Math.max(1, ...rows.flatMap((p) => [1, 2, 3, 4, 5].map((c) => recs.filter((r) => r.priority === p && r.confidence === c).length)));
  return (
    <Region name="prioritize-matrix" accent={"var(--hand)"} icon={<ListOrdered size={16} />} title="Priority against confidence">
      <div data-priority-matrix className="grid gap-1.5 min-w-0" style={{ gridTemplateColumns: "56px repeat(5, minmax(0, 1fr))" }}>
        <span />
        {[1, 2, 3, 4, 5].map((c) => <span key={c} className="text-center text-[12px] font-semibold text-pewter">{c}/5</span>)}
        {rows.map((p) => (
          <div key={p} className="contents">
            <span className="text-[13px] font-semibold self-center" style={{ color: p === "later" ? "var(--ash)" : PRIORITY_TONE[p] }}>{p}</span>
            {[1, 2, 3, 4, 5].map((c) => {
              const n = recs.filter((r) => r.priority === p && r.confidence === c).length;
              const tone = PRIORITY_TONE[p];
              return (
                <span key={c} title={n + " " + p + " at confidence " + c} className="aspect-square rounded-md flex items-center justify-center font-mono text-[15px]"
                  style={{ background: n ? tint(tone, 14 + (n / max) * 56) : "var(--lead)", color: n ? "var(--halo)" : "var(--pewter)", boxShadow: n ? "inset 0 0 0 1px " + tint(tone, 50) : undefined }}>{n || ""}</span>
              );
            })}
          </div>
        ))}
      </div>
      <p className="m-0 text-[12.5px] text-ash leading-snug">Each item ranks by how soon it matters, then how sure the ranking is. The top-right of the grid is what to do now with the most confidence.</p>
    </Region>
  );
}

/** One category: its items, each with priority, confidence, first seen, why, next, its sources, and dismiss. */
export function CategoryRegion({ category, recs, color, now, onDismiss }: { category: string; recs: Recommendation[]; color: string; now: number; onDismiss?: (id: string) => void }) {
  return (
    <Region name={"prioritize-cat-" + category} accent={color} title={categoryLabel(category)} meta={recs.length}>
      {recs.length === 0 ? <QuietState title="Nothing here right now" /> : (
        <div className="flex flex-col min-w-0">
          {recs.map((rec, i) => {
            const tone = PRIORITY_TONE[rec.priority];
            return (
              <div key={rec.id} data-rec={rec.id} className={"py-3.5 min-w-0 flex flex-col gap-1.5 " + (i === 0 ? "pt-0" : "border-t border-[color:var(--line-1)]")}>
                <div className="text-[15px] font-semibold text-bone leading-snug">{rec.title}</div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Capsule color={tone}>{rec.priority}</Capsule>
                  <ConfidencePips n={rec.confidence} tone={tone} />
                  <span className="font-mono text-[12px] text-pewter">{rec.confidence}/5 · first seen {ago(rec.first_seen, now)} · seen {rec.seen_count}×</span>
                </div>
                <div className="text-[14px] text-ash leading-relaxed">{rec.why}</div>
                <div className="text-[14px] text-ash"><span className="text-[12.5px] font-semibold mr-1.5" style={{ color }}>Next:</span>{rec.next_action}</div>
                {rec.evidence && rec.evidence.length > 0 && (
                  <div className="flex flex-col pt-1 min-w-0">
                    {rec.evidence.map((ev, j) => {
                      const body = (
                        <>
                          <Capsule color={tint(color, 85)} title={ev.ref}>{evidenceKind(ev)}</Capsule>
                          {/* the source's own title, quoted as itself */}
                          <span data-literal title={ev.label} className="min-w-0 break-words sm:truncate">{ev.label}</span>
                          {ev.url ? <ExternalLink size={12} className="shrink-0 self-center text-pewter group-hover:text-halo" /> : <span />}
                        </>
                      );
                      const cls = "group grid items-center gap-x-2.5 min-h-[26px] py-[2px] min-w-0 text-[13px] text-ash";
                      const style = { gridTemplateColumns: "auto minmax(0,1fr) auto" };
                      return ev.url
                        ? <a key={j} href={ev.url} target="_blank" rel="noopener noreferrer" title={ev.label} className={cls + " hover:text-halo transition-colors"} style={style}>{body}</a>
                        : <div key={j} title={ev.label} className={cls} style={style}>{body}</div>;
                    })}
                  </div>
                )}
                <div>
                  {onDismiss && <button type="button" onClick={() => onDismiss(rec.id)} className="text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] cursor-pointer">Dismiss</button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Region>
  );
}
