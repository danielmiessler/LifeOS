"use client";
// The Now tab of /work (Pulse ISA F19, drawn per F42): what to do next and why, how healthy the work is, what is
// moving, then the dispatch board. Prioritize is the one ranker; this view shows its order unchanged (ISC-551).
//
// Each section draws its facts as marks in theme colours (ISC-799): Next's cards carry rank, score, kind and age;
// State of work draws status and priority as coloured bars; In motion gives each session a progress ring, a state
// pill and its maker's mark. The views below take their data as props, so the tests render them without a server;
// NextPanel and InMotionLive are the thin readers the page mounts.
import { useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronUp, X, Pin } from "lucide-react";
import { useApi, apiSend } from "@/lib/api";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { own, sampleOf, type SampleTag } from "@/lib/samples";
import { Panel, PanelHeader } from "@/components/ui/chrome";
import { VendorMark } from "@/components/ui/VendorMark";
import { modelName } from "@/lib/activity-attribution";
import { statePill } from "@/components/activity/kanban-model";
import type { AlgorithmState } from "@/types/algorithm";
import { STATS, countStat, type StatDef, type StatIssue } from "./workStats";
import { PRIORITY_ACCENT, kindAccent, sessionAccent, statusAccent, tint, urgencyTone } from "./workPalette";

export interface Recommendation {
  id: string;
  category: string;
  title: string;
  why: string;
  next_action: string;
  priority: string;
  confidence: number;
  evidence?: Array<{ ref: string; source: string; label: string; url?: string }>;
  first_seen?: string;
  seen_count?: number;
}

export interface NowSession {
  slug: string;
  task: string;
  phase: string;
  progress?: string;
}

export interface Attention {
  goals_without_work?: string[];
  stale_projects?: string[];
  overdue?: Array<{ number: number; title: string }>;
}

function daysSince(iso: string | undefined, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((now - t) / 86_400_000));
}

/** A region of the Now tab: one glass card, named for the probes (data-region). */
/** One panel of the Now tab. `sampled`: it draws a shipped sample (Pulse ISA F67), so its alarm tones read calm. */
function Region({ name, sessions, sampled, children, className }: { name: string; sessions?: boolean; sampled?: boolean; children: ReactNode; className?: string }) {
  return (
    <section data-region={name} {...(sessions ? { "data-sessions": "" } : {})} {...sampledScope(sampled)} className={`min-w-0 ${className ?? ""}`}>
      <Panel variant="crystal" className="h-full">{children}</Panel>
    </section>
  );
}

const CAPTION = "text-[12.5px] font-semibold text-pewter";

/** A capsule in a colour: the word in the colour on a faint wash of it. */
function Capsule({ color, children, title, data }: { color: string; children: ReactNode; title?: string; data?: Record<string, string> }) {
  return (
    <span
      {...data}
      title={title}
      className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: `inset 0 0 0 1px ${tint(color, 30)}` }}
    >
      {children}
    </span>
  );
}

// ── Next ─────────────────────────────────────────────────────────────────────

/** The rank as a numbered disc in the card's accent; the first move is larger and lit. */
function RankDisc({ n, accent, lead }: { n: number; accent: string; lead: boolean }) {
  const size = lead ? 40 : 32;
  return (
    <span
      data-rec-rank={n}
      aria-label={`Rank ${n}`}
      className={`inline-flex items-center justify-center rounded-full shrink-0 font-mono font-bold ${lead ? "text-[18px]" : "text-[15px]"}`}
      style={{
        width: size,
        height: size,
        color: lead ? "var(--abyss)" : accent,
        background: lead ? accent : tint(accent, 14),
        boxShadow: lead ? `0 0 0 3px ${tint(accent, 22)}, 0 0 22px ${tint(accent, 35)}` : `inset 0 0 0 1.5px ${tint(accent, 60)}`,
      }}
    >
      {n}
    </span>
  );
}

/** Prioritize's confidence as five pips, filled to the score. */
function ScorePips({ score, accent }: { score: number; accent: string }) {
  const s = Math.max(0, Math.min(5, Math.round(score)));
  // The pips round to whole steps; the exact score stays in the title, as the page showed it before.
  const exact = String(score);
  return (
    <span data-rec-score={s} role="img" aria-label={`confidence ${exact} of 5`} title={`confidence ${exact}/5`} className="inline-flex items-end gap-[2px] shrink-0">
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className="w-[4px] rounded-[1px]" style={{ height: 6 + i * 2, background: i < s ? accent : "var(--lead)" }} />
      ))}
    </span>
  );
}

/** How long Prioritize has carried the move: an arc that fills over a week, the days beside it, and how often it was seen. */
function AgeMark({ days, seen, accent }: { days: number | null; seen?: number; accent: string }) {
  const r = 6, c = 2 * Math.PI * r;
  const frac = days === null ? 0 : Math.min(1, days / 7);
  const text = days === null ? "new" : days === 0 ? "today" : `${days}d`;
  const title = `first seen ${days === null ? "now" : days === 0 ? "today" : `${days}d ago`} · seen ${seen ?? 1}×`;
  return (
    <span data-rec-age={days ?? 0} title={title} className="inline-flex items-center gap-1 shrink-0 font-mono text-[12px] text-ash whitespace-nowrap">
      <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden>
        <circle cx={8} cy={8} r={r} fill="none" stroke="var(--lead)" strokeWidth={2} />
        {frac > 0 && (
          <circle cx={8} cy={8} r={r} fill="none" stroke={accent} strokeWidth={2} strokeDasharray={`${(c * frac).toFixed(2)} ${c.toFixed(2)}`} transform="rotate(-90 8 8)" />
        )}
      </svg>
      {text}
      <span className="text-pewter">· {seen ?? 1}×</span>
    </span>
  );
}

/** A recommendation's category as the rest of Pulse writes it: "LifeOS" and "TELOS" keep their own capitals, others start with one. */
export const CATEGORY_LABEL: Record<string, string> = { lifeos: "LifeOS", telos: "TELOS" };
export const categoryLabel = (c: string) => CATEGORY_LABEL[c.toLowerCase()] ?? (c ? c[0]!.toUpperCase() + c.slice(1) : c);

function RecCard({ r, rank, now, onDismiss, open, onToggle }: { r: Recommendation; rank: number; now: number; onDismiss?: (r: Recommendation) => void; open: boolean; onToggle: () => void }) {
  const accent = kindAccent(r.category);
  const tone = urgencyTone(r.priority);
  const lead = rank === 1;
  const age = daysSince(r.first_seen, now);
  const hasEvidence = (r.evidence?.length ?? 0) > 0;
  return (
    <article
      data-rec={r.id}
      data-rec-kind={r.category}
      data-accent={accent}
      className="relative min-w-0 rounded-md pl-3.5 pr-3 py-2.5"
      style={{
        background: `linear-gradient(135deg, ${tint(accent, lead ? 16 : 10)}, ${tint(accent, 2)} 72%)`,
        boxShadow: lead ? `inset 0 0 0 1.5px ${tint(accent, 55)}, 0 0 26px ${tint(accent, 14)}` : `inset 0 0 0 1px ${tint(accent, 24)}`,
      }}
    >
      <span aria-hidden data-card-edge className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md" style={{ backgroundColor: accent }} />
      <div className="flex gap-3 min-w-0">
        <RankDisc n={rank} accent={accent} lead={lead} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5 min-w-0">
            <Capsule color={accent} data={{ "data-rec-kind-chip": r.category }}>{categoryLabel(r.category)}</Capsule>
            <Capsule color={tone} title={`Prioritize says: ${r.priority}`} data={{ "data-rec-urgency": r.priority }}>
              <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: tone }} />
              {r.priority}
            </Capsule>
            <ScorePips score={r.confidence} accent={accent} />
            <AgeMark days={age} seen={r.seen_count} accent={accent} />
            <span className="ml-auto flex items-center gap-1.5 shrink-0">
              {hasEvidence && (
                <button aria-label={open ? "Hide evidence" : "Show evidence"} title={open ? "Hide evidence" : "Show evidence"} onClick={onToggle} className="text-pewter hover:text-halo">
                  {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>
              )}
              {onDismiss && (
                <button aria-label="Dismiss" title="Dismiss in Prioritize" onClick={() => onDismiss(r)} className="text-pewter hover:text-flare">
                  <X className="w-4 h-4" />
                </button>
              )}
            </span>
          </div>
          <h3 className={lead ? "text-[17px] sm:text-[18px] font-bold text-halo leading-snug" : "text-[15px] font-semibold text-bone leading-snug"}>{r.title}</h3>
          <div className="hidden sm:block mt-1">
            <p className="text-[13.5px] text-ash leading-snug [overflow-wrap:anywhere]">
              <span className={`${CAPTION} mr-1.5`}>Why</span>
              {r.why}
            </p>
          </div>
          <p className="text-[13.5px] text-bone mt-1 leading-snug [overflow-wrap:anywhere]">
            <span className="text-[12.5px] font-bold mr-1.5" style={{ color: tone }}>Next →</span>
            {r.next_action}
          </p>
          {open && hasEvidence && (
            <ul className="mt-2 text-[13px] text-ash space-y-0.5">
              {r.evidence!.map((e) => (
                <li key={e.ref} className="truncate" title={`${e.ref} ${e.label}`}>
                  <span className="font-mono text-[12px] text-pewter mr-1.5">{e.ref}</span>
                  {e.url ? <a href={e.url} target="_blank" rel="noreferrer" className="hover:text-halo underline decoration-dotted">{e.label}</a> : e.label}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </article>
  );
}

/** How many moves show before "Show all". Four keep Next and State of work above the fold at 1440 (ISC-557). */
export const NEXT_TOP = 4;

/** Prioritize's recommendations as ranked cards, in the order given: this view never sorts them (ISC-551). */
export function NextList({ recs, onDismiss, now = Date.now() }: { recs: Recommendation[]; onDismiss?: (r: Recommendation) => void; now?: number }) {
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const shown = showAll ? recs : recs.slice(0, NEXT_TOP);
  const urgency = ["now", "soon", "later"].map((p) => [p, recs.filter((r) => r.priority.toLowerCase() === p).length] as const).filter(([, n]) => n > 0);
  return (
    <>
      {(urgency.length > 0 || recs.length > NEXT_TOP) && (
        <div data-urgency-split className="flex items-center gap-x-3 gap-y-1 mb-3 min-w-0 flex-wrap">
          <div className="flex h-[6px] flex-1 min-w-[60px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }} role="img" aria-label={urgency.map(([p, n]) => `${n} ${p}`).join(", ")}>
            {urgency.map(([p, n]) => (
              <span key={p} title={`${n} ${p}`} style={{ width: `${(n / recs.length) * 100}%`, background: urgencyTone(p) }} />
            ))}
          </div>
          <span className="flex items-center gap-3 font-mono text-[12px] whitespace-nowrap shrink-0">
            {urgency.map(([p, n]) => (
              <span key={p} style={{ color: urgencyTone(p) }}>{n} {p}</span>
            ))}
          </span>
          {recs.length > NEXT_TOP && (
            <button onClick={() => setShowAll((v) => !v)} className="ml-auto text-[13px] font-semibold text-ash hover:text-halo whitespace-nowrap border-b border-line-2 hover:border-[color:var(--halo)]">
              {showAll ? `Show top ${NEXT_TOP}` : `Show all ${recs.length}`}
            </button>
          )}
        </div>
      )}
      <div className="grid gap-2.5 lg:grid-cols-2 items-stretch">
        {shown.map((r, i) => (
          <RecCard key={r.id} r={r} rank={i + 1} now={now} onDismiss={onDismiss} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
        ))}
      </div>
    </>
  );
}

export function NextHeading({ count }: { count: number }) {
  return (
    <PanelHeader
      title={<>Next · {count} ranked by <a href="/prioritize" className="underline decoration-[color:var(--line-2)] underline-offset-4 hover:decoration-[color:var(--halo)]">Prioritize</a></>}
      meta="hourly"
    />
  );
}

export function NextPanel({ className }: { className?: string }) {
  const { data, error, refetch } = useApi<{ latest?: { recommendations?: Recommendation[] } | null; reason?: string; sample?: SampleTag }>("/api/prioritize", { refetchInterval: 300_000 });
  const recs = data?.latest?.recommendations ?? [];
  // Prioritize never run: its shipped sample draws here under the mark, with nothing to dismiss (Pulse ISA F67).
  const sample = sampleOf(data);

  const dismiss = async (r: Recommendation) => {
    try {
      await apiSend("/api/prioritize/dismiss", "POST", { id: r.id, title: r.title });
      await refetch();
    } catch { /* the list stays as it was */ }
  };

  return (
    <Region name="next" sampled={!!sample} className={className}>
      <NextHeading count={recs.length} />
      {sample && <div className="mb-3 min-w-0"><SampleMark sample={sample} /></div>}
      {error && <p className="text-[14px] text-flare">Prioritize did not answer: {String(error)}</p>}
      {!data && !error && <p className="text-[14px] text-pewter">Loading recommendations…</p>}
      {data && recs.length === 0 && <p className="text-[14px] text-ash">{data.reason ?? "Prioritize has no open recommendations."}</p>}
      {recs.length > 0 && <NextList recs={recs} onDismiss={sample ? undefined : (r) => void dismiss(r)} />}
    </Region>
  );
}

// ── State of work ────────────────────────────────────────────────────────────

/** Each State of work number's colour: a status its board colour, a priority its heat. */
export function statColor(s: StatDef): string {
  if (s.group === "priority") return PRIORITY_ACCENT[s.key] ?? "var(--pewter)";
  return statusAccent(s.key === "in-progress" ? "running" : s.key);
}

/** One number as a row: its swatch, its full label, a bar of its share, the count. The row opens Backlog on exactly what it counts. */
function StatRow({ s, value, max, onClick }: { s: StatDef; value: number; max: number; onClick: () => void }) {
  const color = statColor(s);
  const alarm = s.tone === "err" && value > 0;
  return (
    <button
      type="button"
      data-stat={s.key}
      onClick={onClick}
      title={`${s.label}: ${value} open — open in Backlog`}
      className="group grid items-center gap-x-2 w-full min-h-[26px] py-[2px] text-left rounded-sm hover:bg-surface-1"
      style={{ gridTemplateColumns: "8px auto minmax(24px,1fr) auto" }}
    >
      <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: color }} />
      <span className="text-[13.5px] font-medium text-bone group-hover:text-halo whitespace-nowrap">{s.label}</span>
      <span className="h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }} aria-hidden>
        <span data-stat-bar className="block h-full rounded-full" style={{ width: `${max > 0 ? Math.max(value > 0 ? 3 : 0, (value / max) * 100) : 0}%`, background: color }} />
      </span>
      <span data-stat-count className={`font-mono text-[13.5px] text-right min-w-[3ch] ${alarm ? "font-bold" : ""}`} style={{ color: value > 0 ? (alarm ? "var(--flare)" : "var(--halo)") : "var(--pewter)" }}>
        {value}
      </span>
    </button>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
function SegmentBar({ parts, total, label, name }: { parts: { key: string; label: string; value: number; color: string }[]; total: number; label: string; name: string }) {
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex h-[10px] rounded-full overflow-hidden gap-px mb-2.5" style={{ background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={`${p.label} ${p.value}`} style={{ width: `${(p.value / Math.max(1, total)) * 100}%`, background: p.color }} />
      ))}
    </div>
  );
}

function GapTile({ value, label, tone, children, href, onClick, statKey }: { value: number; label: string; tone: string; children?: ReactNode; href?: string; onClick?: () => void; statKey?: string }) {
  const color = value > 0 ? tone : "var(--pewter)";
  const body = (
    <>
      <span className="flex items-baseline gap-2 min-w-0">
        <span data-stat-count className="font-light text-[28px] leading-none" style={{ color }}>{value}</span>
        <span className="text-[13.5px] font-semibold text-bone group-hover:text-halo whitespace-nowrap">{label}</span>
      </span>
      {children}
    </>
  );
  const cls = "group flex flex-col gap-1.5 min-w-0 rounded-md px-3 py-2.5 text-left transition-colors hover:brightness-110";
  const style: CSSProperties = { background: `linear-gradient(135deg, ${tint(color, 12)}, ${tint(color, 2)} 75%)`, boxShadow: `inset 0 0 0 1px ${tint(color, 24)}` };
  if (href) return <a href={href} className={cls} style={style} data-gap={label}>{body}</a>;
  return <button type="button" data-stat={statKey} data-gap={label} onClick={onClick} className={cls} style={style}>{body}</button>;
}

export function StateOfWork({ items, attention, onStat, onProjects, className, sample = null }: { items: StatIssue[]; attention?: Attention | null; onStat: (key: string) => void; onProjects: () => void; className?: string; sample?: SampleTag | null }) {
  const open = items.filter((i) => !/closed/i.test(i.state));
  const n = (s: StatDef) => countStat(items, s);
  const statusStats = STATS.filter((s) => s.group === "status");
  const prioStats = STATS.filter((s) => s.group === "priority");
  const barPrio = prioStats.filter((s) => s.key !== "stale");
  const goals = attention?.goals_without_work ?? [];
  const quiet = attention?.stale_projects ?? [];
  const statusMax = Math.max(1, ...statusStats.map(n));
  const prioMax = Math.max(1, ...prioStats.map(n));
  const statusParts = statusStats.map((s) => ({ key: s.key, label: s.label, value: n(s), color: statColor(s) }));
  const prioParts = barPrio.map((s) => ({ key: s.key, label: s.label, value: n(s), color: statColor(s) }));
  const sentence = (parts: { label: string; value: number }[]) => parts.map((p) => `${p.label} ${p.value}`).join(", ");
  return (
    <Region name="state" sampled={!!sample} className={className}>
      <PanelHeader title={sample ? <>State of work <SampleMark sample={sample} compact /></> : "State of work"} ask="State of work" meta={`${open.length} open`} />
      <div className="grid sm:grid-cols-2 gap-x-6 gap-y-5">
        <div className="min-w-0">
          <div className={`${CAPTION} mb-1.5`}>Status</div>
          <SegmentBar name="status" parts={statusParts} total={open.length} label={`${open.length} open by status: ${sentence(statusParts)}`} />
          {statusStats.map((s) => <StatRow key={s.key} s={s} value={n(s)} max={statusMax} onClick={() => onStat(s.key)} />)}
        </div>
        <div className="min-w-0">
          <div className={`${CAPTION} mb-1.5`}>Priority</div>
          <SegmentBar name="priority" parts={prioParts} total={open.length} label={`${open.length} open by priority: ${sentence(prioParts)}`} />
          {prioStats.map((s) => <StatRow key={s.key} s={s} value={n(s)} max={prioMax} onClick={() => onStat(s.key)} />)}
        </div>
      </div>
      <div className={`${CAPTION} mt-4 mb-1.5`}>Gaps</div>
      <div className="grid sm:grid-cols-2 gap-3">
        <GapTile value={goals.length} label={goals.length === 1 ? "Goal with no work" : "Goals with no work"} tone="var(--flare)" href="/telos">
          {goals.length > 0 && (
            <span className="flex flex-wrap gap-1 items-center" title={`No open work: ${goals.join(", ")}`}>
              <span className="sr-only">No open work: {goals.join(", ")}</span>
              {goals.map((g) => (
                <span key={g} data-goal={g} className="font-mono text-[12px] leading-[18px] px-1.5 rounded-sm text-flare" style={{ background: tint("var(--flare)", 14) }}>{g}</span>
              ))}
            </span>
          )}
        </GapTile>
        <GapTile value={quiet.length} label="Projects quiet 14d+" tone="var(--warn)" onClick={onProjects} statKey="quiet">
          <span className="font-mono text-[12px] text-pewter">no commits in 14 days</span>
        </GapTile>
      </div>
    </Region>
  );
}

// ── In motion ────────────────────────────────────────────────────────────────

/** "382/416" → its parts; an unreadable progress is 0 of 0. */
export function parseProgress(p?: string): { done: number; total: number; pct: number } {
  const m = p?.match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return { done: 0, total: 0, pct: 0 };
  const done = parseInt(m[1]!, 10), total = parseInt(m[2]!, 10);
  // Rounded as the ring always drew it, and never 100 until every criterion is closed.
  const pct = total <= 0 ? 0 : done >= total ? 100 : Math.min(99, Math.round((done / total) * 100));
  return { done, total, pct };
}

const RING = 44, RING_R = 18, RING_C = 2 * Math.PI * RING_R;

/** A session's criteria closed, as a ring in its accent with the percent inside. */
function SessionRing({ done, total, pct, accent, live }: { done: number; total: number; pct: number; accent: string; live: boolean }) {
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <svg data-progress-ring={pct} width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`} className="shrink-0" role="img" aria-label={total > 0 ? `${done} of ${total} criteria closed` : "no criteria yet"}>
      <circle cx={RING / 2} cy={RING / 2} r={RING_R} fill={tint(accent, live ? 9 : 4)} stroke={tint(accent, 20)} strokeWidth={4} />
      {frac > 0 && (
        <circle cx={RING / 2} cy={RING / 2} r={RING_R} fill="none" stroke={accent} strokeWidth={4} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={`${(frac * RING_C).toFixed(2)} ${RING_C.toFixed(2)}`} transform={`rotate(-90 ${RING / 2} ${RING / 2})`} opacity={live ? 1 : 0.75} />
      )}
      <text x={RING / 2} y={RING / 2 + 4} textAnchor="middle" fontSize={12} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {total > 0 ? pct : "–"}
        {total > 0 && <tspan fontSize={10} fill="var(--pewter)" fontWeight={500}>%</tspan>}
      </text>
    </svg>
  );
}

/** What the run feed says about a session: its model and its state pill. */
export interface SessionRun {
  model: string | null;
  pill: { label: string; tone: string; live: boolean };
}

/** The run feed's rows (GET /api/algorithm) keyed by the session slug In motion lists. */
export function sessionRuns(rows: AlgorithmState[] | undefined, now: number): Record<string, SessionRun> {
  const out: Record<string, SessionRun> = {};
  for (const s of rows ?? []) out[s.sessionId] = { model: s.model ?? null, pill: statePill(s, now) };
  return out;
}

function SessionCard({ s, i, focus, run }: { s: NowSession; i: number; focus: boolean; run?: SessionRun }) {
  const accent = focus ? "var(--hand)" : sessionAccent(i);
  const p = parseProgress(s.progress);
  const phase = (s.phase || "").toLowerCase();
  const pill = run?.pill ?? { label: phase || "open", tone: "var(--ash)", live: false };
  const model = run?.model ?? null;
  return (
    <div
      data-session={s.slug}
      data-accent={accent}
      className="relative grid items-center gap-x-3 min-w-0 rounded-md pl-3.5 pr-3 py-2"
      style={{
        gridTemplateColumns: `${RING}px minmax(0,1fr)`,
        background: `linear-gradient(135deg, ${tint(accent, focus ? 14 : 9)}, ${tint(accent, 2)} 75%)`,
        boxShadow: focus ? `inset 0 0 0 1.5px ${tint(accent, 60)}, 0 0 18px ${tint(accent, 14)}` : `inset 0 0 0 1px ${tint(accent, 22)}`,
      }}
      data-sensitive
    >
      <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md" style={{ backgroundColor: accent }} />
      <SessionRing done={p.done} total={p.total} pct={p.pct} accent={accent} live={pill.live} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <span
            data-state-pill={pill.label}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
            style={{ color: pill.tone, backgroundColor: tint(pill.tone, 13), boxShadow: `inset 0 0 0 1px ${tint(pill.tone, 28)}` }}
          >
            {pill.live && <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: pill.tone }} />}
            {pill.label}
          </span>
          {focus && (
            <span data-focus-pin className="inline-flex items-center gap-1 text-[12px] font-bold text-hand whitespace-nowrap shrink-0">
              <Pin aria-hidden className="w-3 h-3" />
              Focus
            </span>
          )}
          <span className="ml-auto font-mono text-[12px] text-ash whitespace-nowrap shrink-0" title="criteria closed / total">{s.progress}</span>
        </div>
        {/* A phone wraps the task to its whole length; from sm the row is wide enough for one line. */}
        <div className={`break-words leading-snug sm:truncate text-[14px] mt-0.5 ${focus ? "font-semibold text-halo" : "font-medium text-bone"}`} title={`${s.task} · ${s.slug}`}>{s.task}</div>
        <div className="flex items-center gap-1.5 mt-0.5 min-w-0 text-[12px]">
          <VendorMark model={model} size={14} style={{ color: model ? "var(--ash)" : "var(--pewter)" }} />
          <span data-model className={`font-mono whitespace-nowrap ${model ? "text-ash" : "text-pewter italic"}`}>{model ? modelName(model) : "model not logged"}</span>
        </div>
      </div>
    </div>
  );
}

/** `sample`: the sessions are the shipped sample's (Pulse ISA F67), listed one per row under the compact mark. */
export function InMotion({ sessions, focus, runs = {}, className, sample = null, hidden = false }: { sessions: NowSession[]; focus?: string; runs?: Record<string, SessionRun>; className?: string; sample?: SampleTag | null; hidden?: boolean }) {
  const [more, setMore] = useState(false);
  const ordered = [...sessions].sort((a, b) => (a.slug === focus ? -1 : b.slug === focus ? 1 : 0));
  const focusListed = !!focus && sessions.some((s) => s.slug === focus);
  const live = sessions.filter((s) => runs[s.slug]?.pill.live).length;
  const title = `In motion · ${sessions.length} session${sessions.length === 1 ? "" : "s"}`;
  return (
    <Region name="motion" sessions sampled={!!sample} className={className}>
      <PanelHeader
        title={sample ? <>{title} <SampleMark sample={sample} compact /></> : title}
        ask={title}
        meta={live > 0 ? `${live} live · focus pinned first` : "Focus pinned first"}
      />
      {focus && !focusListed && (
        <p className="-mt-1 mb-2 text-[13.5px] text-bone min-w-0 truncate" title={focus} data-sensitive>
          <span className="font-bold text-hand mr-2">Focus</span>
          <span className="font-mono text-[12.5px]">{focus}</span> <span className="text-pewter">(no live session)</span>
        </p>
      )}
      {sessions.length === 0 && <p className="text-[14px] text-ash">{hidden ? "Sessions hidden while observer mode is on." : "No live sessions. Start one and it shows here."}</p>}
      <div className={`grid gap-2 ${sample ? "" : "md:grid-cols-2"}`}>
        {ordered.map((s, i) => (
          <div key={s.slug} className={`min-w-0 ${i >= 3 && !more ? "hidden md:block" : ""}`}>
            <SessionCard s={s} i={i} focus={s.slug === focus} run={runs[s.slug]} />
          </div>
        ))}
      </div>
      {sessions.length > 3 && (
        <button onClick={() => setMore((v) => !v)} className="md:hidden mt-2 text-[13px] font-semibold text-ash hover:text-halo">
          {more ? "Show fewer" : `Show ${sessions.length - 3} more`}
        </button>
      )}
    </Region>
  );
}

/**
 * In motion with each session's model and state read from the run feed (GET /api/algorithm, polled each minute). The
 * sessions are the reader's own, so only the reader's own runs describe them: a run feed that is the shipped sample
 * (Pulse ISA F67, ISC-1326) lends them nothing.
 */
export function InMotionLive({ sampleable = false, observed = false, ...props }: { sessions: NowSession[]; focus?: string; className?: string; sampleable?: boolean; observed?: boolean }) {
  const { data } = useApi<{ algorithms?: AlgorithmState[] }>("/api/algorithm", { refetchInterval: 60_000 });
  const shown = sampleSessions(data, sampleable && props.sessions.length === 0);
  if (shown) return <InMotion {...props} sessions={shown.sessions} runs={shown.runs} focus={undefined} sample={shown.sample} />;
  // `observed`: observer mode withheld the sessions (Pulse ISA F73), so an empty list says they are hidden, not that none run.
  if (observed && props.sessions.length === 0) return <InMotion {...props} focus={undefined} hidden />;
  return <InMotion {...props} runs={sessionRuns(own(data)?.algorithms, Date.now())} />;
}

/**
 * The sessions In motion draws on a first install (Pulse ISA F67): while the page's own sessions source was never set up
 * (`allowed`) and the run feed is the shipped sample, its unfinished sessions stand in, under that sample's mark and
 * described by its own rows. Null whenever the reader has sessions, a session source or a run feed of their own. Pure.
 */
export function sampleSessions(data: { algorithms?: AlgorithmState[] } | null | undefined, allowed: boolean, now = Date.now()): { sessions: NowSession[]; runs: Record<string, SessionRun>; sample: SampleTag } | null {
  const sample = sampleOf(data);
  if (!allowed || !sample) return null;
  // One row per session: should a run feed ever carry the same id twice (observer mode's fill draws each example run once,
  // Pulse ISA F73), the first stands for it.
  const seen = new Set<string>();
  const open = (data?.algorithms ?? []).filter((a) => !a.completedAt && !seen.has(a.sessionId) && !!seen.add(a.sessionId));
  if (open.length === 0) return null;
  return {
    sessions: open.map((a) => ({ slug: a.sessionId, task: a.taskDescription, phase: a.currentPhase.toLowerCase(), progress: `${a.progress.done}/${a.progress.total}` })),
    runs: sessionRuns(open, now),
    sample,
  };
}
