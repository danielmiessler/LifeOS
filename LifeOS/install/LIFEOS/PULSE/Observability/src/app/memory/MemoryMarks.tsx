"use client";
// What the memory system itself holds, drawn (Pulse ISA F44, ISC-982): the two hot-memory files and their entries by
// kind, how many load resident and how many are withheld, the proposals waiting for a decision and when each was filed,
// the reviewer's recent runs, and how fresh every source is. It reads the memory module's existing routes
// (/api/memory and /api/memory/proposals), adds none, and draws in the marks /work, /life and /atlas use. Colours are
// theme variables only (HALO-13). Paths the health report carries are never drawn (ISC-830).
import Link from "next/link";
import { Activity, Brain, Inbox, RefreshCw } from "lucide-react";
import { useApi, ApiError } from "@/lib/api";
import { Capsule, Donut, Legend, QuietState, Region, Ring, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime, fmtDayKeyParts, zonedDayKey } from "@/lib/time";
import SampleMark from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";

export interface HotFile { entries: string[]; count: number; charsUsed: number }
export interface HealthFinding { id: string; severity: string; message: string }
export interface MemorySnapshot {
  ts: string;
  cadenceConfig?: { turn_threshold?: number; max_hours_since_review?: number } | null;
  reviewState?: { turn_count_since_last_review?: number; last_review_at?: string; last_message_at?: string; pending_review?: boolean } | null;
  health?: {
    ts: string;
    overall: string;
    counts?: { critical?: number; warn?: number; ok?: number };
    withheld_at_load?: { principal?: number; da?: number; total?: number };
    actions?: Array<{ text: string; severity: string }>;
    findings?: HealthFinding[];
    evidence?: {
      thresholds?: { reviewerStaleMs?: number; retrievalStaleMs?: number; proposalBacklog?: number; indexStaleMs?: number };
      reviewer?: { status?: string; ts?: string; priorSuccesses?: number; streak?: number };
      retrieval?: { status?: string; ts?: string; returnedCount?: number; durationMs?: number };
      index?: { status?: string };
    };
  } | null;
  lastFireCount?: number;
  recentFires?: Array<{ ts: string; trigger?: string; spawned?: boolean }>;
  pendingProposals?: number;
  principalMemory?: HotFile | null;
  daMemory?: HotFile | null;
  recentRuns?: Array<{ runId: string; ts: string; itemsTotal: number; itemsOk: number; itemsFailed: number; byType?: Record<string, number> }>;
  /** The newest rows of the proposal queue, as filed. */
  proposalsRecent?: MemoryProposal[];
}
export interface MemoryProposal { id: string; ts: string; status: string; target_kind?: string; confidence?: number }

/** The hot-memory entry cap MemoryWriter enforces (MAX_ENTRIES). */
export const ENTRY_CAP = 48;
/** The longest an entry's text may be (MemoryWriter MAX_CHARS_PER_ENTRY), so a file holds at most cap × this. */
export const ENTRY_CHARS = 256;
const DAY = 86_400_000;
/** One calm accent for every memory section, so the four read as one band (F44 ISC-984: the judge read a colour per section as noise). */
export const BAND_ACCENT = "var(--halo)";

const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s);
const plain = (s: string) => sentence(s.replace(/[-_]+/g, " "));

/** An entry's kind is its prefix before the colon (PREFERENCE, ROLE, …); one without a prefix is a note. Pure. */
export function entryKind(entry: string): string {
  const m = /^([A-Z][A-Z_-]{1,30}):/.exec(entry.trim());
  return m ? plain(m[1]!) : "Note";
}
/** The entry text after its kind prefix. Pure. */
export function entryText(entry: string): string {
  return entry.trim().replace(/^[A-Z][A-Z_-]{1,30}:\s*/, "");
}

/** Entries counted by kind, largest first, each a series colour (stable across both files by first sight). Pure. */
export function entryKindParts(entries: readonly string[], order: readonly string[] = []): Part[] {
  const n = new Map<string, number>();
  for (const e of entries) n.set(entryKind(e), (n.get(entryKind(e)) ?? 0) + 1);
  const keys = [...n.keys()];
  const all = [...order, ...keys.filter((k) => !order.includes(k))];
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => ({ key: k, label: k.toLowerCase(), value: v, color: SERIES[all.indexOf(k) % SERIES.length]! }));
}

/** How long ago, in plain words. Pure. */
export function agoWords(ms: number): string {
  if (!Number.isFinite(ms)) return "never";
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  if (h < 48) return h + " h ago";
  return Math.round(h / 24) + " days ago";
}

export interface Freshness { key: string; label: string; ageMs: number | null; limitMs: number; color: string; words: string }
/** One source's age against the age at which it counts as stale: green under half, warning under the line, alarm past it. Pure. */
export function freshness(key: string, label: string, ts: string | null | undefined, limitMs: number, now: number): Freshness {
  const t = ts ? Date.parse(ts) : NaN;
  if (!Number.isFinite(t)) return { key, label, ageMs: null, limitMs, color: QUIET, words: "no record" };
  const age = Math.max(0, now - t);
  const share = age / Math.max(1, limitMs);
  return { key, label, ageMs: age, limitMs, color: share < 0.5 ? GOOD : share < 1 ? WARN : BAD, words: agoWords(age) };
}

/**
 * How many days the "When they were filed" strip spans: back to the oldest open proposal, at least a week and at most 30
 * days, so a queue filed this week draws as a week of bars rather than two bars at the end of an empty month (F67). Pure.
 */
export function proposalSpan(rows: readonly MemoryProposal[], now: number): number {
  const times = rows.map((r) => Date.parse(r.ts)).filter(Number.isFinite);
  if (!times.length) return 7;
  const back = Math.ceil((now - Math.min(...times)) / DAY) + 1;
  return Math.min(30, Math.max(7, back));
}

/** Proposals filed per day over the last n days, oldest first, in the principal's time zone. Pure but for the clock it is given. */
export function proposalDays(rows: readonly MemoryProposal[], now: number, n = 30): Array<{ day: string; count: number }> {
  const days = Array.from({ length: n }, (_, i) => zonedDayKey(new Date(now - (n - 1 - i) * DAY)));
  const at = new Map(days.map((d, i) => [d, i]));
  const counts = days.map(() => 0);
  for (const r of rows) {
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t)) continue;
    const i = at.get(zonedDayKey(new Date(t)));
    if (i !== undefined) counts[i]!++;
  }
  return days.map((day, i) => ({ day, count: counts[i]! }));
}

/** The open proposals by what they would change, largest first. Pure. */
export function proposalKindParts(rows: readonly MemoryProposal[]): Part[] {
  const n = new Map<string, number>();
  for (const r of rows) { const k = plain(r.target_kind || "unsorted"); n.set(k, (n.get(k) ?? 0) + 1); }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v], i) => ({ key: k, label: k.toLowerCase(), value: v, color: SERIES[(i + 3) % SERIES.length]! }));
}

/** The open proposals by the reviewer's confidence: under 0.7, 0.7 to 0.85, above. Pure. */
export function confidenceParts(rows: readonly MemoryProposal[]): Part[] {
  let lo = 0, mid = 0, hi = 0;
  for (const r of rows) { const c = r.confidence ?? 0; if (c < 0.7) lo++; else if (c < 0.85) mid++; else hi++; }
  return [
    { key: "hi", label: "sure (0.85 and up)", value: hi, color: GOOD },
    { key: "mid", label: "fairly sure", value: mid, color: SERIES[4]! },
    { key: "lo", label: "unsure (under 0.7)", value: lo, color: QUIET },
  ];
}

/** A reviewer run's state as a colour and words: wrote, filed proposals, failed, or found nothing to write. Pure. */
export function runState(r: { itemsOk: number; itemsFailed: number; byType?: Record<string, number> }): { color: string; words: string } {
  if (r.itemsFailed > 0) return { color: BAD, words: r.itemsFailed + " failed" };
  if (r.itemsOk > 0) return { color: GOOD, words: r.itemsOk + " written" };
  const filed = Object.values(r.byType ?? {}).reduce((s, v) => s + v, 0);
  if (filed > 0) return { color: SERIES[4]!, words: filed + " proposed" };
  return { color: QUIET, words: "nothing new" };
}

/** Index states the health check reports, in plain words. */
const INDEX_WORDS: Record<string, string> = { ok: "Current", stale: "Out of date", "no-index-v1": "Not built yet", missing: "Not built yet" };

function FreshRow({ f }: { f: Freshness }) {
  const share = f.ageMs === null ? 0 : Math.min(1, f.ageMs / Math.max(1, f.limitMs));
  return (
    <div data-fresh={f.key} className="grid grid-cols-[minmax(0,1fr)_minmax(64px,1.1fr)_auto] items-center gap-x-3 py-1 min-w-0"
      title={f.label + ": " + f.words + " · stale after " + agoWords(f.limitMs).replace(" ago", "")}>
      <span className="min-w-0 text-[13px] text-bone leading-snug break-words">{f.label}</span>
      <span aria-hidden className="relative h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: Math.max(f.ageMs === null ? 0 : 3, share * 100) + "%", background: f.color }} />
      </span>
      <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap" style={{ color: f.color === QUIET ? "var(--pewter)" : "var(--halo)" }}>{f.words}</span>
    </div>
  );
}

function HotFileCard({ name, file, withheld, order, accent }: { name: string; file: HotFile | null | undefined; withheld: number; order: string[]; accent: string }) {
  if (!file) return <QuietState title={name + ": no file yet"} body="This memory file has not been written. It appears here once the reviewer records its first entry." />;
  const parts = entryKindParts(file.entries, order);
  const resident = Math.max(0, file.count - withheld);
  return (
    <div data-hot-file={name} className="flex flex-col gap-3 min-w-0">
      <div className="flex items-center gap-3 min-w-0">
        <Ring pct={(file.count / ENTRY_CAP) * 100} color={accent} size={64} label={name + ": " + file.count + " of " + ENTRY_CAP + " entries"} display={String(file.count)} />
        <div className="min-w-0">
          <div className="text-[14.5px] font-bold text-halo leading-tight">{name}</div>
          <div className="text-[12.5px] text-ash leading-snug mt-0.5">{file.count} of {ENTRY_CAP} entries · {fmt(file.charsUsed)} characters</div>
        </div>
      </div>
      <div className="flex flex-col gap-1 min-w-0" title={fmt(file.charsUsed) + " of " + fmt(ENTRY_CAP * ENTRY_CHARS) + " characters the file can hold"}>
        <div className="flex justify-between gap-2 text-[12px] font-semibold text-pewter"><span>Room used</span><span className="font-mono font-normal">{Math.round((file.charsUsed / (ENTRY_CAP * ENTRY_CHARS)) * 100)}%</span></div>
        <span aria-hidden className="block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
          <span className="block h-full rounded-full" style={{ width: Math.max(2, Math.min(100, (file.charsUsed / (ENTRY_CAP * ENTRY_CHARS)) * 100)) + "%", background: accent }} />
        </span>
      </div>
      <SegmentBar parts={parts} name={"kinds-" + name} label={name + " entries by kind: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
      <KindRows name={name} parts={parts} />
      <QuietStats name={"load-" + name} stats={[
        { k: "Resident", v: fmt(resident), title: "Entries loaded into every session" },
        { k: "Withheld", v: fmt(withheld), alarm: withheld > 0 ? WARN : undefined, title: "Entries held back at load" },
      ]} />
    </div>
  );
}

/**
 * A file's entries by kind as rows, each kind with its count drawn against the file's largest kind (Pulse ISA F67: at
 * 1440 a two-chip legend left the hot-memory card a band of empty space under its neighbour's taller charts).
 */
function KindRows({ name, parts }: { name: string; parts: Part[] }) {
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <ul data-kind-rows={name} className="flex flex-col gap-1 min-w-0 m-0 p-0 list-none">
      {parts.map((p) => (
        <li key={p.key} className="grid grid-cols-[8px_minmax(0,1fr)_minmax(40px,1.1fr)_24px] items-center gap-x-2.5 min-h-[20px] min-w-0">
          <Swatch color={p.color} round />
          <span className="min-w-0 truncate text-[13px] text-bone" title={p.label}>{p.label}</span>
          <span aria-hidden className="block h-[4px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
            <span className="block h-full rounded-full" style={{ width: Math.max(4, (p.value / max) * 100) + "%", background: p.color }} />
          </span>
          <span className="font-mono text-[12.5px] text-right tabular-nums text-halo">{p.value}</span>
        </li>
      ))}
    </ul>
  );
}

/** A few readouts in a row, label over value, with no box: a value takes a colour only when it is a warning. */
function QuietStats({ name, stats }: { name: string; stats: Array<{ k: string; v: string; alarm?: string; title?: string }> }) {
  return (
    <dl data-quiet-stats={name} className="grid gap-4 min-w-0 m-0" style={{ gridTemplateColumns: "repeat(" + stats.length + ", minmax(0, 1fr))" }}>
      {stats.map((s) => (
        <div key={s.k} title={s.title} className="min-w-0">
          <dt className="text-[12px] font-semibold text-pewter leading-tight">{s.k}</dt>
          <dd className="m-0 font-mono text-[17px] leading-snug tabular-nums" style={{ color: s.alarm ?? "var(--halo)" }}>{s.v}</dd>
        </div>
      ))}
    </dl>
  );
}

function DayColumns({ days, color }: { days: Array<{ day: string; count: number }>; color: string }) {
  const max = Math.max(1, ...days.map((d) => d.count));
  const W = 300, H = 64, gap = 2, w = (W - gap * (days.length - 1)) / days.length;
  const total = days.reduce((s, d) => s + d.count, 0);
  return (
    <figure data-proposal-days className="m-0 min-w-0">
      <svg viewBox={"0 0 " + W + " " + H} preserveAspectRatio="none" className="block w-full h-[64px]" role="img" aria-label={total + " proposals filed in the last " + days.length + " days"}>
        {days.map((d, i) => {
          const h = d.count > 0 ? Math.max(3, (d.count / max) * (H - 2)) : 2;
          return <rect key={d.day} x={i * (w + gap)} y={H - h} width={w} height={h} rx={1.5} fill={d.count > 0 ? color : "var(--lead)"}><title>{fmtDayKeyParts(d.day, { month: "short", day: "numeric" }) + ": " + d.count}</title></rect>;
        })}
      </svg>
      <figcaption className="flex justify-between gap-2 mt-1 text-[12px] font-semibold text-pewter">
        <span>{fmtDayKeyParts(days[0]!.day, { month: "short", day: "numeric" })}</span>
        <span>{total} filed in {days.length} days</span>
        <span>today</span>
      </figcaption>
    </figure>
  );
}

/** The reviewer's recent runs on a time line, oldest at the left and now at the right: each run a bar in its state's
 * colour, each time the hook started the reviewer a dot above. Words for the ends sit under it in HTML. */
function RunTimeline({ runs, fires, now }: { runs: Array<{ runId: string; ts: string; itemsOk: number; itemsFailed: number; byType?: Record<string, number> }>; fires: Array<{ ts: string; trigger?: string }>; now: number }) {
  const times = [...runs.map((r) => Date.parse(r.ts)), ...fires.map((f) => Date.parse(f.ts))].filter(Number.isFinite);
  if (times.length === 0) return null;
  const t0 = Math.min(...times), span = Math.max(60_000, now - t0);
  const W = 300, H = 52;
  const x = (t: number) => 4 + ((t - t0) / span) * (W - 8);
  return (
    <figure data-run-timeline className="m-0 min-w-0">
      <svg viewBox={"0 0 " + W + " " + H} preserveAspectRatio="none" className="block w-full h-[52px]" role="img" aria-label={runs.length + " reviewer runs over the last " + agoWords(span).replace(" ago", "")}>
        <rect x={0} y={H - 10} width={W} height={2} rx={1} fill="var(--lead)" />
        {fires.map((f, i) => { const t = Date.parse(f.ts); return Number.isFinite(t) ? <circle key={"f" + i} cx={x(t)} cy={7} r={3.2} fill={SERIES[5]}><title>{fmtDateTime(f.ts) + ": started by " + (f.trigger ?? "the hook")}</title></circle> : null; })}
        {runs.map((r) => { const t = Date.parse(r.ts); if (!Number.isFinite(t)) return null; const s = runState(r); return <rect key={r.runId} x={x(t) - 2.5} y={16} width={5} height={H - 28} rx={2} fill={s.color}><title>{fmtDateTime(r.ts) + ": " + s.words}</title></rect>; })}
      </svg>
      <figcaption className="flex justify-between gap-2 mt-1 text-[12px] font-semibold text-pewter">
        <span>{agoWords(span)}</span>
        <span className="inline-flex items-center gap-1.5"><Swatch color={SERIES[5]!} round />started</span>
        <span>now</span>
      </figcaption>
    </figure>
  );
}

function SectionError({ what, err }: { what: string; err: unknown }) {
  return <QuietState tone="warn" title={what + " could not be read just now"} body={err instanceof ApiError ? "The memory module answered with an error (" + err.status + "). The rest of the page still works; this fills in on the next refresh." : "The memory module did not answer. This fills in on the next refresh."} />;
}

/**
 * The memory system's own state in four sections: hot memory, the proposals waiting, the reviewer, and freshness and
 * health. `graphBuilt` is when the graph the page draws was last built, so its freshness sits beside the rest; a page
 * that draws no graph leaves it out.
 */
export function MemorySystemBand({ graphBuilt, now: nowProp }: { graphBuilt?: string | null; now?: number }) {
  const snapQ = useApi<MemorySnapshot>("/api/memory", { staleTime: 60_000 });
  const propQ = useApi<{ count: number; proposals: MemoryProposal[] }>("/api/memory/proposals", { staleTime: 60_000 });
  const absent = snapQ.error instanceof ApiError && snapQ.error.status === 404;
  // A memory system that never ran draws the shipped sample under its mark (Pulse ISA F67). Its open proposals are the
  // sample's own rows, so the live queue, which decides real proposals, is never drawn beside invented ones.
  const sample = sampleOf(snapQ.data);
  const proposals = sample ? (snapQ.data?.proposalsRecent ?? []) : (propQ.data?.proposals ?? null);
  return (
    <section data-part="memory-system" aria-label="What the system remembers" data-sampled={sample ? "" : undefined} className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-[20px] leading-[26px] font-bold text-halo">What the system remembers</h2>
        <span className="text-[13px] text-ash">the hot memory every session loads, what waits for a decision, and how fresh each source is</span>
        {sample && <SampleMark sample={sample} className="self-center" />}
      </div>
      {absent ? (
        <QuietState title="This install keeps no memory module" body="The graph above still draws every note. Hot memory, proposals and the reviewer appear here once the memory module is set up." />
      ) : snapQ.isLoading ? (
        <div aria-busy className="text-[14px] font-semibold text-ash">Reading the memory system…</div>
      ) : (
        <MemorySystemView snap={snapQ.data ?? null} snapError={snapQ.error} proposals={proposals} propError={sample ? undefined : propQ.error} graphBuilt={graphBuilt} now={nowProp ?? Date.now()} sample={sample} />
      )}
    </section>
  );
}

/** The four sections, from data in hand, so tests render them without a server. */
export function MemorySystemView({ snap, snapError, proposals, propError, graphBuilt, now, sample = null }: {
  snap: MemorySnapshot | null; snapError?: unknown; proposals: MemoryProposal[] | null; propError?: unknown; /** undefined: the page draws no graph, so its row is left out */ graphBuilt?: string | null; now: number;
  /** The sample tag when the snapshot is the shipped sample: each card then carries the small mark in its own header. */
  sample?: SampleTag | null;
}) {
  const mark = sample ? <SampleMark sample={sample} compact /> : null;
  const H = snap?.health ?? null;
  const th = H?.evidence?.thresholds ?? {};
  const withheld = H?.withheld_at_load ?? {};
  const allEntries = [...(snap?.principalMemory?.entries ?? []), ...(snap?.daMemory?.entries ?? [])];
  const order = entryKindParts(allEntries).map((p) => p.key);
  const turns = snap?.reviewState?.turn_count_since_last_review ?? null;
  const turnLine = snap?.cadenceConfig?.turn_threshold ?? null;
  const runs = [...(snap?.recentRuns ?? [])].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const runParts: Part[] = (() => {
    const n = { wrote: 0, proposed: 0, failed: 0, none: 0 };
    for (const r of runs) { const s = runState(r); if (s.color === BAD) n.failed++; else if (s.color === GOOD) n.wrote++; else if (s.color === QUIET) n.none++; else n.proposed++; }
    return [
      { key: "wrote", label: "wrote entries", value: n.wrote, color: GOOD },
      { key: "proposed", label: "filed proposals", value: n.proposed, color: SERIES[4]! },
      { key: "failed", label: "failed", value: n.failed, color: BAD },
      { key: "none", label: "nothing new", value: n.none, color: QUIET },
    ];
  })();
  const triggers = new Map<string, number>();
  for (const f of snap?.recentFires ?? []) triggers.set(f.trigger ?? "unknown", (triggers.get(f.trigger ?? "unknown") ?? 0) + 1);
  const fresh: Freshness[] = [
    freshness("reviewer", "Reviewer last ran", H?.evidence?.reviewer?.ts ?? snap?.reviewState?.last_review_at, th.reviewerStaleMs ?? 7 * DAY, now),
    freshness("retrieval", "Last recall from memory", H?.evidence?.retrieval?.ts, th.retrievalStaleMs ?? DAY, now),
    // A sampled band beside a sampled graph has no build time of its own (the page never hands a sample's build over as
    // the reader's); the row then reads the sample's own health time, an invented time inside a marked card, never "no record".
    ...(graphBuilt === undefined ? [] : [freshness("graph", "Graph last built", graphBuilt ?? (sample ? H?.ts : null), th.indexStaleMs ?? 7 * DAY, now)]),
    freshness("health", "Health last checked", H?.ts, DAY, now),
    freshness("message", "Last turn seen", snap?.reviewState?.last_message_at, DAY, now),
  ];
  const checks: Part[] = [
    { key: "ok", label: "passing", value: H?.counts?.ok ?? 0, color: GOOD },
    { key: "warn", label: "warning", value: H?.counts?.warn ?? 0, color: WARN },
    { key: "critical", label: "critical", value: H?.counts?.critical ?? 0, color: BAD },
  ];
  const checkTotal = checks.reduce((s, p) => s + p.value, 0);
  const overall = H?.overall ?? "unknown";
  const healthAccent = overall === "ok" ? GOOD : overall === "critical" ? BAD : overall === "warn" ? WARN : QUIET;
  const backlogLine = th.proposalBacklog ?? 10;
  const open = proposals ?? [];
  const kinds = proposalKindParts(open);
  const conf = confidenceParts(open);
  const indexWords = H?.evidence?.index?.status ? INDEX_WORDS[H.evidence.index.status] ?? plain(H.evidence.index.status) : null;

  return (
    <div className="grid gap-5 grid-cols-1 lg:grid-cols-2 min-[1800px]:grid-cols-4 min-w-0">
        <Region name="memory-hot" accent={BAND_ACCENT} icon={<Brain size={16} />} title="Hot memory" meta={snap ? allEntries.length + " entries in two files" : undefined} actions={mark ?? undefined}>
          {snapError && !snap ? <SectionError what="Hot memory" err={snapError} /> : (
            <>
              <div className="grid gap-6 sm:grid-cols-2 sm:divide-x divide-[color:var(--line-1)] min-w-0 [&>*:nth-child(2)]:sm:pl-6">
                <HotFileCard name="About the principal" file={snap?.principalMemory} withheld={withheld.principal ?? 0} order={order} accent={SERIES[0]!} />
                <HotFileCard name="About the assistant" file={snap?.daMemory} withheld={withheld.da ?? 0} order={order} accent={SERIES[1]!} />
              </div>
            </>
          )}
        </Region>
        <Region name="memory-proposals" accent={BAND_ACCENT} icon={<Inbox size={16} />} title="Waiting for a decision"
          meta={proposals ? open.length + " open" : undefined}
          actions={mark ?? <Link href="/review" className="text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)]">Decide on Review</Link>}>
          {propError && !proposals ? <SectionError what="The proposal queue" err={propError} /> : open.length === 0 ? (
            <QuietState tone="good" title="Nothing waits for a decision" body="Every memory proposal the reviewer filed has been accepted, edited or turned down." />
          ) : (
            <>
              <div className="flex flex-col items-start sm:flex-row sm:items-center gap-5 min-w-0">
                <Donut parts={kinds} size={132} centre={fmt(open.length)} sub="open" name="proposal-kinds" label={open.length + " open proposals by what they would change: " + kinds.map((p) => p.label + " " + p.value).join(", ")} />
                <div className="flex flex-col gap-2.5 min-w-0 flex-1 w-full">
                  <div className="flex flex-wrap items-center gap-2">
                    {open.length > backlogLine
                      ? <Capsule color={WARN} title={"The health check asks for no more than " + backlogLine + " open"}>{open.length - backlogLine} over the line of {backlogLine}</Capsule>
                      : <Capsule color={GOOD} title={"The health check asks for no more than " + backlogLine + " open"}>under the line of {backlogLine}</Capsule>}
                  </div>
                  <Legend parts={kinds} />
                </div>
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="text-[12.5px] font-semibold text-pewter">When they were filed</div>
                <DayColumns days={proposalDays(open, now, proposalSpan(open, now))} color={SERIES[4]!} />
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="text-[12.5px] font-semibold text-pewter">How sure the reviewer was</div>
                <SegmentBar parts={conf} name="proposal-confidence" label={"Open proposals by confidence: " + conf.map((p) => p.label + " " + p.value).join(", ")} />
                <Legend parts={conf} />
              </div>
            </>
          )}
        </Region>
        <Region name="memory-reviewer" accent={BAND_ACCENT} icon={<RefreshCw size={16} />} title="The reviewer" meta={runs.length ? "last " + runs.length + " runs" : undefined} actions={mark ?? undefined}>
          {snapError && !snap ? <SectionError what="The reviewer's record" err={snapError} /> : runs.length === 0 && turns === null ? (
            <QuietState title="The reviewer has not run yet" body="It reads finished turns and files what is worth remembering. Its runs appear here after the first one." />
          ) : (
            <>
              <div className="flex items-center gap-4 min-w-0">
                <Ring pct={turns !== null && turnLine ? Math.min(100, (turns / turnLine) * 100) : null} color={turns !== null && turnLine && turns >= turnLine ? WARN : SERIES[2]!} size={76}
                  label={turns !== null ? turns + " turns since the last review" + (turnLine ? ", a review is due at " + turnLine : "") : "turns since the last review not recorded"}
                  display={turns !== null ? String(turns) : "–"} />
                <div className="min-w-0 flex flex-col gap-1">
                  <div className="text-[14.5px] font-bold text-halo leading-tight">{turns !== null ? turns + " turns since the last review" : "Turns not recorded"}</div>
                  <div className="text-[12.5px] text-ash leading-snug">
                    {turnLine ? "A review is due every " + turnLine + " turns" : "No turn line set"}
                    {snap?.cadenceConfig?.max_hours_since_review ? " or " + snap.cadenceConfig.max_hours_since_review + " hours" : ""}
                    {snap?.reviewState?.last_review_at ? " · last " + agoWords(now - Date.parse(snap.reviewState.last_review_at)) : ""}
                  </div>
                </div>
              </div>
              {runs.length > 0 && (
                <div className="flex flex-col gap-2 min-w-0">
                  <div className="text-[12.5px] font-semibold text-pewter">Recent runs, oldest first</div>
                  <RunTimeline runs={runs} fires={snap?.recentFires ?? []} now={now} />
                  <Legend parts={runParts} />
                </div>
              )}
              <QuietStats name="reviewer-record" stats={[
                { k: "Runs on record", v: fmt(H?.evidence?.reviewer?.priorSuccesses ?? runs.length), title: "Successful reviewer runs on record" },
                { k: "Failing streak", v: fmt(H?.evidence?.reviewer?.streak ?? 0), alarm: (H?.evidence?.reviewer?.streak ?? 0) > 0 ? BAD : undefined },
                { k: "Fires logged", v: fmt(snap?.lastFireCount ?? 0), title: "Times the review hook started a reviewer" },
              ]} />
              {triggers.size > 0 && (
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter">Last {snap?.recentFires?.length} started by</span>
                  {[...triggers.entries()].map(([k, v], i) => <Capsule key={k} color={SERIES[(i + 5) % SERIES.length]!}>{plain(k).toLowerCase()} {v}</Capsule>)}
                </div>
              )}
            </>
          )}
        </Region>
        <Region name="memory-health" accent={BAND_ACCENT} icon={<Activity size={16} />} title="Freshness and health" meta={H ? "checked " + agoWords(now - Date.parse(H.ts)) : undefined}
          actions={mark ?? (H ? <Capsule color={healthAccent}>{overall === "ok" ? "healthy" : overall === "warn" ? "needs attention" : overall === "critical" ? "critical" : "state unknown"}</Capsule> : undefined)}>
          {snapError && !snap ? <SectionError what="The health report" err={snapError} /> : !H ? (
            <QuietState title="No health report yet" body="The memory health check writes one after its first run; freshness of each source appears with it." />
          ) : (
            <>
              <div className="flex flex-col items-start sm:flex-row sm:items-center gap-5 min-w-0">
                <Donut parts={checks} size={120} centre={fmt(checkTotal)} sub="checks" name="memory-checks" label={checkTotal + " health checks: " + checks.map((p) => p.label + " " + p.value).join(", ")} />
                <div className="flex flex-col gap-2 min-w-0 flex-1">
                  <Legend parts={checks} />
                  {indexWords && <div className="flex items-center gap-2 text-[13px] text-ash"><Swatch color={indexWords === "Current" ? GOOD : WARN} round />Search index: <span className="text-bone font-semibold">{indexWords}</span></div>}
                </div>
              </div>
              <div className="flex flex-col min-w-0">
                <div className="text-[12.5px] font-semibold text-pewter mb-1">How fresh each source is</div>
                {fresh.map((f) => <FreshRow key={f.key} f={f} />)}
              </div>
              {(H.actions?.length ?? 0) > 0 && (
                <ul className="flex flex-col gap-1.5 min-w-0">
                  {H.actions!.map((a, i) => (
                    <li key={i} className="flex items-start gap-2 text-[13px] text-bone leading-snug min-w-0">
                      <Capsule color={a.severity === "critical" ? BAD : a.severity === "warn" ? WARN : GOOD}>{a.severity === "warn" ? "to do" : a.severity === "info" ? "next" : plain(a.severity).toLowerCase()}</Capsule>
                      <span className="min-w-0 break-words">{a.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Region>
    </div>
  );
}
