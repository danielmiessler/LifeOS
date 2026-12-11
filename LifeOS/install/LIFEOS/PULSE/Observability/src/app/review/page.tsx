"use client";

import { useMemo, useState } from "react";
import { useApi, apiFetch, apiSend, ApiError } from "@/lib/api";
import { fmtClock, fmtDateParts, fmtDateTime, fmtDayKeyParts, zonedDayKey } from "@/lib/time";
import { MemoryProposals } from "@/components/MemoryProposals";
import AsOfPanel from "./AsOfPanel";
import { SERIES } from "@/lib/halo-series";
import { BAD, BarRow, GOOD, QUIET, Region, WARN, fmt } from "@/app/atlas/atlasMarks";
import { AccentLine, ScoreRows, Columns, DonutKey, InstrumentTiles, Legend, SegmentBar, SourceBars, accentStyle, ageParts, cleanForReader, confidenceParts, countRows, expiryParts, outcomeParts } from "./ReviewViews";
import { StartSession, useStarts } from "@/components/StartSession";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { AskButton } from "@/components/Ask";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { openPlan } from "@/app/today/sections";
import {
  RefreshCw,
  Check,
  X,
  Inbox,
  ListChecks,
  ScanSearch,
  Target,
  XCircle,
  ScrollText,
  ChevronDown,
  ChevronUp,
  Repeat2,
  Clock,
  MessageSquareWarning,
} from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  Pill,
  TickRule,
  type Dim,
} from "@/components/ui/chrome";

type FixType = "delete" | "tool" | "check" | "prose";
type RecStatus = "open" | "accepted" | "dismissed" | "expired";

interface Prediction {
  metric: string;
  args?: unknown;
  direction: "down" | "up";
  size_pct: number;
  p: number;
  due: string;
  baseline?: unknown;
  mde_pct?: number;
}

interface Rec {
  id: string;
  kind: "change" | "deletion" | "rollback" | "idea";
  status: RecStatus;
  created: string;
  decided?: string;
  note?: string;
  title: string;
  change: string;
  fix_type: FixType;
  target?: string;
  why_not_check?: string;
  evidence?: string[];
  generators?: string[];
  key?: string;
  prediction?: Prediction;
  upgrade_id?: string;
  score?: unknown;
  /** How the decision settles (Review ISA ISC-251): one click, or a plan approved in a session. Absent is click. */
  settle?: "click" | "plan";
}

interface Alarm {
  rule: string;
  date: string;
  detail?: string;
  value?: unknown;
  class?: string;
  suspects?: string[];
}

interface Watch {
  id: string;
  label: string;
  cut: string;
  days: number;
  metrics?: unknown;
  result?: unknown;
  /** The watch's state as one plain sentence, built by the Review module (ISC-89). */
  sentence?: string;
  outcome?: OutcomeKind;
}

/** The glance label the Review module gives a watch outcome (modules/review.ts OutcomeKind). */
type OutcomeKind = "too-early" | "overdue" | "unclear" | "helped" | "worse" | "never-measured" | "no-watch-yet";

const OUTCOME: Record<OutcomeKind, { label: string; dim: Dim }> = {
  "too-early": { label: "too early", dim: "neutral" },
  overdue: { label: "overdue", dim: "warn" },
  unclear: { label: "unclear", dim: "blue" },
  helped: { label: "helped", dim: "ok" },
  worse: { label: "worse", dim: "err" },
  "never-measured": { label: "never measured", dim: "neutral" },
  "no-watch-yet": { label: "no watch yet", dim: "neutral" },
};

interface CardRow {
  generator: string;
  recommended: number;
  accepted: number;
  applied: number;
  verified: number;
  scored: number;
  hits: number;
  hit_rate: number | null;
  brier: number | null;
}

interface Scorecard {
  ts: string;
  month: string;
  card: CardRow[];
  agreement?: unknown;
  drill?: unknown;
}

interface LabelItem {
  id: string;
  ts: string;
  detector: "failure" | "pass";
  prompt: string;
  reply: string;
  label: null;
}

// The Upgrades store is Review's queue (/upgrades folded into /review, 2026-10-10).
interface QueueItem {
  id: string;
  source: string;
  claim: string;
  created: string;
  confidence: number;
  status: "recommended" | "accepted";
  target_surface: string;
  expires_in_days: number | null;
  evidence_count: number;
  recommendation: string;
  quote: string;
  category: string;
  has_patch: boolean;
  patch_target: string | null;
  proposed_patch: string;
  recurrence_count: number;
  ledger_id: string | null;
  impact_rank?: number | null;
  impact_why?: string;
}

// What a queue row's Detail shows; fetched from /api/review/detail/:id when the row opens.
interface QueueDetail {
  id: string;
  current_state: string;
  falsifier: string;
  evidence: string[];
  evidence_more: number;
  notes: string[];
  recommendation: string;
}

interface ClosedItem {
  id: string;
  source: string;
  claim: string;
  created: string;
  status: "rejected" | "expired";
  target_surface: string;
  confidence: number;
  quote: string;
  category: string;
  recurrence_count: number;
  note: string;
  /** Why it closed, one plain line (ISC-96). */
  reason?: string;
  closed_at?: string | null;
}

/** Each proof state in plain words, for the applied rows (ISC-1199). */
const PROOF_LABEL: Record<NonNullable<AppliedItem["proof_state"]>, string> = {
  proved: "Proved",
  provable: "Ready to prove",
  owed: "Proof owed",
  grandfathered: "Verified before proofs",
  unproved: "No proof",
  "not-applied": "Not applied",
};

interface AppliedItem {
  id: string;
  source: string;
  claim: string;
  created: string;
  status: "applied" | "verified";
  ledger_id: string | null;
  watch: { id: string; label: string; verdict: string } | null;
  /** Whether a proof on the change's miss says it worked, and why (ISC-1199). Optional so an older payload still draws. */
  proof_state?: "proved" | "provable" | "owed" | "grandfathered" | "unproved" | "not-applied";
  proof_reason?: string;
  /** The watch state as one plain sentence with its number (ISC-89); the row shows this, never raw watch data. */
  verdict_sentence?: string;
  verdict_kind?: OutcomeKind;
}

interface ReviewResponse {
  as_of: {
    exchanges: string | null;
    complaints: string | null;
    coverage: string | null;
    turns: string | null;
    review_runs?: { daily?: string; weekly?: string; monthly?: string };
  };
  open: Rec[];
  decided: Rec[];
  health: Record<string, "ok" | "failing" | "stale" | "never"> | null;
  alarms: Alarm[];
  watches: Watch[];
  scorecard: Scorecard | null;
  labels: LabelItem[];
  queue?: QueueItem[];
  applied?: AppliedItem[];
  closed?: ClosedItem[];
  closed_total?: number;
  next_runs?: { daily?: string | null; weekly?: string | null; monthly?: string | null };
  rank_as_of?: string | null;
}

const PAGE_SIZE = 20;

const SOURCE_LABEL: Record<string, string> = {
  directive: "you said",
  correction: "correction",
  "upgrade-skill": "upgrade scan",
  "algo-run": "/algo",
  autonomous: "autonomous",
  manual: "manual",
  coach: "coaching",
  errata: "errata",
  "assay-miss": "assay miss",
  hillclimb: "hill climb",
  review: "review",
  evidence: "evidence",
  analysis: "analysis",
};


const statusDim: Record<RecStatus, Dim> = {
  open: "blue",
  accepted: "ok",
  dismissed: "neutral",
  expired: "warn",
};

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const future = diffMs < 0;
  const abs = Math.abs(diffMs);
  const mins = Math.floor(abs / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  let s: string;
  if (mins < 1) return "now";
  if (mins < 60) s = `${mins}m`;
  else if (hours < 24) s = `${hours}h`;
  else s = `${days}d`;
  return future ? `in ${s}` : `${s} ago`;
}

function formatAbsoluteTime(iso: string): string {
  if (Number.isNaN(new Date(iso).getTime())) return iso;
  return fmtDateTime(iso);
}

function formatDate(iso: string): string {
  if (Number.isNaN(new Date(iso).getTime())) return iso;
  return fmtDateParts(iso, { year: "numeric", month: "short", day: "numeric" });
}

function fresh(iso: string | null | undefined): string {
  if (!iso) return "never";
  return `${formatRelativeTime(iso)} · ${formatAbsoluteTime(iso)}`;
}

/** A slug read as words: "done-without-check complaints" → "done without check complaints". Pure. */
const words = (s: string) => s.replace(/[-_]+/g, " ").trim();

/** The prediction in words: what moves, which way, by how much, by when, and how likely, never "p 0.7". Pure. */
function predictionText(p: Prediction): string {
  const now = typeof p.baseline === "number" ? ` · now ${(p.baseline * 100).toFixed(1)} per 100` : "";
  const mde = p.mde_pct != null ? ` · changes under ${p.mde_pct}% are noise` : "";
  const way = p.direction === "down" ? "fall" : p.direction === "up" ? "rise" : words(p.direction);
  const odds = typeof p.p === "number" && Number.isFinite(p.p) ? `, ${Math.round(p.p * 100)}% likely` : "";
  return `Predicts ${words(p.metric)} will ${way} ${p.size_pct}% by ${formatDate(p.due)}${odds}${now}${mde}`;
}

function pct(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "–";
  return `${Math.round((n <= 1 ? n * 100 : n) * 10) / 10}%`;
}

function num(n: number | null | undefined, digits = 2): string {
  if (n == null || Number.isNaN(n)) return "–";
  return n.toFixed(digits);
}

function compact(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function excerpt(s: string, max = 400): string {
  if (!s) return "";
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A future time in words: "in 2 days", "in 5 hours", "in 20 minutes". */
function untilWords(iso: string): string {
  const mins = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 60000));
  const [n, unit] = mins >= 2880 ? [Math.round(mins / 1440), "day"] : mins >= 120 ? [Math.round(mins / 60), "hour"] : [mins, "minute"];
  return `in ${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Format the next scheduled review, for example "Monday 09:00, in 2 days". Name the date if it is a week or more away. */
function nextRunText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const far = d.getTime() - Date.now() > 6 * 86_400_000;
  const when = `${fmtDateParts(d, { weekday: "long", ...(far ? { day: "numeric", month: "long" } : {}) })} ${fmtClock(d)}`;
  return `${when}, ${untilWords(iso)}`;
}

/** The next run as a short stamp for the dial's centre, e.g. "Mon 23 Nov 06:50". */
function dialWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${fmtDateParts(d, { weekday: "short", day: "numeric", month: "short" }).replace(/,/g, "")} ${fmtClock(d)}`;
}

/**
 * The page's quiet state: one compact line, so an empty section reads as a fact rather than a blank
 * band (ISC-92). Same register as the Detector check line and Vigil's "All quiet. Nothing needs you."
 */
function QuietLine({ children, sub, icon: Icon = Check }: { children: React.ReactNode; sub?: React.ReactNode; icon?: typeof Check }) {
  return (
    <div className="py-1 flex items-start gap-2.5 min-w-0">
      <Icon size={14} className="text-pewter shrink-0 mt-[4px]" aria-hidden />
      <p className="text-[14px] font-medium text-ash leading-snug min-w-0 break-words" data-part="quiet">
        {children}
        {sub && <span className="text-pewter"> {sub}</span>}
      </p>
    </div>
  );
}

/* ── The Review dial: ten weeks of decisions turning under the hand ──
 * One tick per day, six weeks back and four ahead; now sits at twelve. Bands are recommendations from
 * proposed to decided (still-open ones run up to now in full halo). Outside the ring: queue items due to
 * expire ahead, alarms behind in flare. The chartreuse flow runs from now to the next weekly review. */

const DIAL_BACK = 42;
const DIAL_AHEAD = 28;
const DIAL_SPAN = DIAL_BACK + DIAL_AHEAD;
const C = 200;
const R = 140;

function dayKeyOf(s: string | null | undefined): string | null {
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return zonedDayKey(d);
}

function keyUTC(k: string): number {
  const [y, m, d] = k.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function keyDiff(a: string, b: string): number {
  return Math.round((keyUTC(a) - keyUTC(b)) / 86_400_000);
}

function keyAdd(k: string, n: number): string {
  return new Date(keyUTC(k) + n * 86_400_000).toISOString().slice(0, 10);
}

const P = (r: number, phi: number) =>
  [C + r * Math.sin((phi * Math.PI) / 180), C - r * Math.cos((phi * Math.PI) / 180)] as const;

const arc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = P(r, a0);
  const [x1, y1] = P(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

const phiOf = (day: number) => (day * 360) / DIAL_SPAN;

function ReviewDial({
  open,
  decided,
  alarms,
  queue,
  nextWeekly,
}: {
  open: Rec[];
  decided: Rec[];
  alarms: Alarm[];
  queue: QueueItem[];
  nextWeekly: string | null | undefined;
}) {
  const today = zonedDayKey();
  const idx = (s: string | null | undefined): number | null => {
    const k = dayKeyOf(s);
    return k ? keyDiff(k, today) : null;
  };

  // Day ticks; the Monday of each week is a major tick with its date.
  const ticks = Array.from({ length: DIAL_SPAN }, (_, i) => {
    const day = i - DIAL_BACK;
    const key = keyAdd(today, day);
    const major = new Date(keyUTC(key)).getUTCDay() === 1;
    return { day, key, major, phi: phiOf(day) };
  });

  // Bands: each recommendation from proposed to decided; open ones run to now.
  const bands = [...decided.map((r) => ({ r, isOpen: false })), ...open.map((r) => ({ r, isOpen: true }))]
    .map(({ r, isOpen }) => {
      const s = idx(r.created);
      const e = isOpen ? 0 : idx(r.decided ?? r.created);
      if (s == null || e == null || e < -DIAL_BACK) return null;
      const a = Math.max(-DIAL_BACK, Math.min(s, e));
      const b = Math.min(0, Math.max(s, e));
      return { id: r.id, a0: phiOf(a), a1: phiOf(Math.max(b, a + 0.5)), isOpen };
    })
    .filter((b): b is NonNullable<typeof b> => !!b);

  // Queue items due to expire in the next four weeks, counted per day.
  const expiring = new Map<number, number>();
  for (const q of queue) {
    if (q.expires_in_days == null || q.expires_in_days < 0 || q.expires_in_days >= DIAL_AHEAD) continue;
    expiring.set(q.expires_in_days, (expiring.get(q.expires_in_days) ?? 0) + 1);
  }

  // Alarms in the last six weeks.
  const alarmDays = alarms
    .map((a) => idx(a.date))
    .filter((d): d is number => d != null && d <= 0 && d >= -DIAL_BACK);

  // Now → the next weekly review.
  const weeklyIn = nextWeekly ? (new Date(nextWeekly).getTime() - Date.now()) / 86_400_000 : NaN;
  const flowPhi = Number.isFinite(weeklyIn) && weeklyIn > 0.05 && weeklyIn < DIAL_AHEAD ? phiOf(weeklyIn) : null;

  const seamPhi = phiOf(-DIAL_BACK);
  const [s0, s1] = [P(R - 22, seamPhi), P(R + 22, seamPhi)];

  return (
    <figure className="min-w-0 m-0" data-part="review-dial">
      <svg
        viewBox="-30 -30 460 460"
        className="block w-full max-w-[420px] mx-auto overflow-visible"
        role="img"
        aria-label={`Review dial: ${open.length} decision${open.length === 1 ? "" : "s"} open; ten weeks, six back and four ahead, now at the top`}
      >
        <circle cx={C} cy={C} r={R + 30} fill="none" stroke="var(--halo)" strokeOpacity={0.06} strokeWidth={26} />
        <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeWidth={2} />
        <line x1={s0[0]} y1={s0[1]} x2={s1[0]} y2={s1[1]} stroke="var(--ash)" strokeOpacity={0.8} strokeWidth={1.2} />
        {ticks.map((t) => {
          const [a, b] = [P(R - 22, t.phi), P(t.major ? R - 8 : R - 14, t.phi)];
          return (
            <line key={t.day} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
              stroke={t.major ? "var(--halo)" : "var(--bone)"} strokeOpacity={t.major ? 1 : 0.34} strokeWidth={t.major ? 2 : 1} />
          );
        })}
        {ticks.filter((t) => t.major).map((t) => {
          const [x, y] = P(R + 38, t.phi);
          const sin = Math.sin((t.phi * Math.PI) / 180);
          const anchor = sin > 0.3 ? "start" : sin < -0.3 ? "end" : "middle";
          return (
            <text key={`l${t.day}`} x={x} y={y} textAnchor={anchor} dominantBaseline="central"
              className="font-mono max-sm:text-[19px]" fontSize={15} fill={t.day <= 0 ? "var(--pewter)" : "var(--ash)"}>
              {fmtDayKeyParts(t.key, { day: "numeric", month: "short" })}
            </text>
          );
        })}
        {bands.map((b) => (
          <path key={b.id} d={arc(R, b.a0, b.a1)} fill="none" strokeWidth={10} stroke="var(--halo)" strokeOpacity={b.isOpen ? 1 : 0.34} />
        ))}
        {[...expiring.entries()].map(([day, n]) => {
          const phi = phiOf(day);
          const [a, b] = [P(R + 9, phi), P(R + 11 + Math.min(n, 8) * 2.5, phi)];
          return <line key={`x${day}`} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--halo)" strokeOpacity={0.7} strokeWidth={2} />;
        })}
        {alarmDays.map((day, i) => {
          const phi = phiOf(day);
          const [a, b] = [P(R + 9, phi), P(R + 21, phi)];
          return <line key={`a${i}`} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--flare)" strokeWidth={2.2} />;
        })}
        {flowPhi != null && <path d={arc(R, 0, flowPhi)} className="halo-flow" />}
        <line x1={C} y1={C - R - 14} x2={C} y2={C - R + 62} stroke="var(--hand)" strokeOpacity={0.16} strokeWidth={10} />
        <line x1={C} y1={C - R - 14} x2={C} y2={C - R + 62} stroke="var(--hand)" strokeWidth={2.6} />
        <text x={C} y={C - 2} textAnchor="middle" className="font-sans font-light" fontSize={56} fill="var(--halo)">
          {open.length}
        </text>
        <text x={C} y={C + 27} textAnchor="middle" className="font-sans font-medium" fontSize={18} fill="var(--ash)">
          to decide
        </text>
        {nextWeekly && dialWhen(nextWeekly) && (
          <>
            {/* Three short lines that stay inside the inner day ticks (radius R - 22) at every width. */}
            <text x={C} y={C + 52} textAnchor="middle" className="font-sans font-semibold" fontSize={15} fill="var(--pewter)">
              Next weekly review
            </text>
            <text x={C} y={C + 72} textAnchor="middle" className="font-mono" fontSize={14.5} fill="var(--bone)">
              {dialWhen(nextWeekly)}
            </text>
            <text x={C} y={C + 91} textAnchor="middle" className="font-mono" fontSize={14.5} fill="var(--pewter)">
              {untilWords(nextWeekly)}
            </text>
          </>
        )}
      </svg>
      <figcaption className="mt-2 text-center font-mono text-[12px] leading-[17px] text-pewter">
        Ten weeks, one tick a day · bands: decisions, proposed to decided
        <br />
        outside: queue expiries ahead, alarms behind
      </figcaption>
    </figure>
  );
}

/** A small label above a block of detail text: Jura, pewter, no caps. */
const DETAIL_LABEL = "text-[12.5px] font-semibold text-pewter mb-1";

/** The rank tick at the start of a list row: taller and brighter for a higher rank. */
function RankTick({ rank }: { rank?: number | null }) {
  const cls = rank && rank <= 3 ? "h-4 bg-halo" : rank && rank <= 10 ? "h-3 bg-ash" : "h-2 bg-slate";
  return <span aria-hidden className={`block w-[3px] rounded-[1px] mt-[5px] ${cls}`} />;
}

async function postJson(url: string, body: unknown): Promise<any> {
  let text = "";
  let status = 0;
  try {
    text = await apiFetch<string>(url, { method: "POST", body: JSON.stringify(body), parse: "text" });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    text = e.body;
    status = e.status;
  }
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  if (status || (json && json.error)) {
    throw new Error((json && json.error) || `HTTP ${status}`);
  }
  return json;
}

export default function ReviewPage() {
  const { data: reviewData, error: reviewError, refetch: fetchData } = useApi<ReviewResponse>("/api/review");
  // Register text is shown without developer marks (backticks, file extensions, home paths); ids and dates stay as sent.
  const data = useMemo(() => (reviewData ? cleanForReader(reviewData) : null), [reviewData]);
  // Review never run: the page draws the shipped sample under its mark, and nothing on it decides, labels or opens a
  // session (Pulse ISA F67). Read from the answer as sent, before the reader-text pass touches the prompt.
  const sample = sampleOf(reviewData);
  // Each sampled card says so in its own header with a compact mark; the page header carries the one action (Pulse ISA F67).
  const chip = sample ? <SampleMark sample={sample} compact /> : undefined;
  const error = reviewError ? String(reviewError) : null;
  const [refreshing, setRefreshing] = useState(false);
  // Result of a decision, keyed by rec id, shown on the card after the POST.
  const [decisions, setDecisions] = useState<Record<string, Rec>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [removedLabels, setRemovedLabels] = useState<Record<string, boolean>>({});
  // Queue view state: source filter, how many rows are showing, and rows acted on this visit.
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [queueShown, setQueueShown] = useState(PAGE_SIZE);
  const [appliedShown, setAppliedShown] = useState(PAGE_SIZE);
  const [closedShown, setClosedShown] = useState(PAGE_SIZE);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Collapsed sections mount their rows only once opened: a closed <details> still lays its rows out
  // (content-visibility: hidden), and those phantom rows sat over the Scorecard below.
  const [closedOpen, setClosedOpen] = useState(false);
  const [decidedOpen, setDecidedOpen] = useState(false);
  // Detail per queue row, fetched when Detail opens: the payload for the list stays small.
  const [details, setDetails] = useState<Record<string, QueueDetail | "loading" | "error">>({});
  const openDetail = async (id: string) => {
    // A sample row's detail is the row itself; there is no record behind it to fetch.
    if (sample) return;
    if (details[id] && details[id] !== "error") return;
    setDetails((m) => ({ ...m, [id]: "loading" }));
    try {
      const d = await apiFetch<QueueDetail>(`/api/review/detail/${encodeURIComponent(id)}`);
      setDetails((m) => ({ ...m, [id]: cleanForReader(d) }));
    } catch {
      setDetails((m) => ({ ...m, [id]: "error" }));
    }
  };
  const [queueDone, setQueueDone] = useState<Record<string, "accepted" | "rejected">>({});
  const starts = useStarts();

  const handleRefresh = async () => {
    setRefreshing(true);
    setDecisions({});
    setRemovedLabels({});
    setQueueDone({});
    await fetchData();
    setRefreshing(false);
  };

  const handleDecide = async (id: string, decision: "y" | "n") => {
    setBusy((b) => ({ ...b, [id]: true }));
    setRowError((r) => {
      const { [id]: _drop, ...rest } = r;
      return rest;
    });
    try {
      const note = (notes[id] || "").trim();
      const res = await postJson("/api/review/decide", {
        id,
        decision,
        ...(note ? { note } : {}),
      });
      if (res?.rec) setDecisions((d) => ({ ...d, [id]: res.rec as Rec }));
    } catch (e) {
      setRowError((r) => ({ ...r, [id]: String((e as Error).message || e) }));
    } finally {
      setBusy((b) => ({ ...b, [id]: false }));
    }
  };

  // A decision that settles by plan opens a session on its record that shows the plan step by step and waits; Review is
  // answered there, never by one click here (Review ISA ISC-263). The same handler /today's Needs you uses (ISC-1189).
  const [planned, setPlanned] = useState<Record<string, boolean>>({});
  const handlePlan = async (rec: Rec) => {
    setBusy((b) => ({ ...b, [rec.id]: true }));
    setRowError((r) => {
      const { [rec.id]: _drop, ...rest } = r;
      return rest;
    });
    try {
      await openPlan(
        { id: rec.id, kind: rec.kind, title: rec.title, change: rec.change, upgrade_id: rec.upgrade_id ?? null, settle: "plan" },
        (path, body) => apiSend(path, "POST", body),
      );
      setPlanned((p) => ({ ...p, [rec.id]: true }));
    } catch (e) {
      setRowError((r) => ({ ...r, [rec.id]: e instanceof ApiError ? `HTTP ${e.status}` : String((e as Error).message || e) }));
    } finally {
      setBusy((b) => ({ ...b, [rec.id]: false }));
    }
  };

  const handleLabel = async (id: string, right: boolean) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setRowError((r) => {
      const { [id]: _drop, ...rest } = r;
      return rest;
    });
    try {
      await postJson("/api/review/label", { id, right });
      setRemovedLabels((m) => ({ ...m, [id]: true }));
    } catch (e) {
      setRowError((r) => ({ ...r, [id]: String((e as Error).message || e) }));
    } finally {
      setBusy((b) => ({ ...b, [id]: false }));
    }
  };

  const handleQueue = async (item: QueueItem, verb: "accept" | "reject") => {
    let note: string | undefined;
    if (verb === "accept") {
      const ok = window.confirm(
        item.source === "autonomous"
          ? "Graduate this hypothesis to its target frame?"
          : "Accept this upgrade? It moves to accepted and waits for implementation (apply happens via the ledger flow)."
      );
      if (!ok) return;
    } else {
      note = window.prompt("Reject reason (optional):") ?? "";
    }
    setBusy((b) => ({ ...b, [item.id]: true }));
    setRowError((r) => {
      const { [item.id]: _drop, ...rest } = r;
      return rest;
    });
    try {
      await postJson(`/api/upgrades/${encodeURIComponent(item.id)}/${verb}`, { note: note || undefined });
      setQueueDone((m) => ({ ...m, [item.id]: verb === "accept" ? "accepted" : "rejected" }));
    } catch (e) {
      setRowError((r) => ({ ...r, [item.id]: String((e as Error).message || e) }));
    } finally {
      setBusy((b) => ({ ...b, [item.id]: false }));
    }
  };

  if (error) {
    return (
      <PageShell>
        <div className="text-flare text-[14px] font-medium">
          Couldn&apos;t reach Review API: {error}
        </div>
      </PageShell>
    );
  }

  if (!data) {
    return (
      <PageShell>
        <div className="text-pewter text-[14px] font-medium">Loading…</div>
      </PageShell>
    );
  }

  const open = data.open ?? [];
  const decided = data.decided ?? [];
  const alarms = data.alarms ?? [];
  const watches = data.watches ?? [];
  const labels = (data.labels ?? []).filter((l) => !removedLabels[l.id]);
  const queue = (data.queue ?? []).filter((q) => queueDone[q.id] !== "rejected");
  const applied = data.applied ?? [];
  const closed = data.closed ?? [];
  const closedTotal = Math.max(data.closed_total ?? 0, closed.length);
  const sourceCounts = queue.reduce<Record<string, number>>((m, q) => ((m[q.source] = (m[q.source] ?? 0) + 1), m), {});
  const sources = Object.entries(sourceCounts).sort((a, b) => b[1] - a[1]);
  const queueShownItems = queue.filter((q) => sourceFilter === "all" || q.source === sourceFilter);
  const asOf = data.as_of ?? {
    exchanges: null,
    complaints: null,
    coverage: null,
    turns: null,
  };
  const runs = asOf.review_runs ?? {};
  const healthKnown = !!data.health && Object.keys(data.health).length > 0;
  const badInstruments = Object.entries(data.health ?? {}).filter(
    ([, state]) => state !== "ok" && state !== "never"
  );

  const asOfRows: Array<[string, string | null | undefined]> = [
    ["Exchanges", asOf.exchanges],
    ["Complaints", asOf.complaints],
    ["Coverage", asOf.coverage],
    ["Turns", asOf.turns],
    ["Daily review", runs.daily],
    ["Weekly review", runs.weekly],
    ["Monthly review", runs.monthly],
  ];

  const subtitle =
    (sample ? "Sample · " : "") +
    (open.length > 0
      ? `${open.length} open decision${open.length === 1 ? "" : "s"}`
      : "No open decisions") + ` · ${queue.length} queued · ${applied.length} applied`;

  // The one primary action on the page: Yes on the first decision still open.
  const primaryId = open.find((r) => !(decisions[r.id] && decisions[r.id].status !== "open"))?.id;
  const instrumentTotal = Object.keys(data.health ?? {}).length;
  const instrumentOk = Object.values(data.health ?? {}).filter((s) => s === "ok").length;
  const moreBtn = "self-start mt-1";
  // Halo text actions: a word with a hairline under it. No fill, no box.
  const textAction =
    "inline-flex items-center gap-1.5 min-h-[34px] px-0 pt-1 pb-0.5 bg-transparent border-0 border-b rounded-none font-sans text-[13.5px] font-semibold tracking-[0.01em] whitespace-nowrap transition-colors focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50";
  const textActionPrimary = `${textAction} text-hand border-[color:color-mix(in_srgb,var(--hand)_55%,transparent)] hover:border-hand focus-visible:border-hand`;
  const textActionQuiet = `${textAction} text-ash border-line-2 hover:text-halo hover:border-line-3 focus-visible:border-line-3`;

  // Closed records and the scorecard. On a sample they sit in the side column (Pulse ISA F67): the sample's queue is short,
  // so the side column would otherwise end a third of the way down beside it and leave a bare block at 1440.
  const closedAndScore = (
    <>
          {/* Closed: rejected and expired records, collapsed; newest first, paged like the queue */}
          <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[3])}>
            <AccentLine color={SERIES[3]} />
            <details className="group" open={sample ? true : undefined} onToggle={(e) => setClosedOpen(e.currentTarget.open)}>
              <summary className="cursor-pointer list-none">
                <PanelHeader
                  title={
                    <span className="inline-flex items-center gap-1.5">
                      Closed
                      <ChevronDown size={14} className="text-pewter transition-transform group-open:rotate-180" aria-hidden />
                    </span>
                  }
                  meta={closedTotal}
                  className="mb-0"
                  actions={chip}
                />
              </summary>
              {(closedOpen || !!sample) && (
              <div className="mt-3 flex flex-col gap-3">
                {closed.length === 0 ? (
                  <QuietLine icon={XCircle}>Nothing rejected or expired yet.</QuietLine>
                ) : (
                  <div className="border-t border-line-1">
                    {closed.slice(0, closedShown).map((c) => (
                      <div key={c.id} data-row="closed" className="py-3 space-y-1.5 border-b border-line-1 min-w-0">
                        <div className="text-[14.5px] font-semibold text-bone leading-snug break-words line-clamp-2" title={c.claim}>
                          {c.source === "coach" && c.quote ? `“${c.quote}”` : c.claim || c.id}
                        </div>
                        {c.source === "coach" && c.quote && (
                          <div className="text-[13.5px] font-medium text-ash leading-snug break-words">{c.claim}</div>
                        )}
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12.5px] font-semibold text-pewter min-w-0">
                          <Pill dim={c.status === "rejected" || sample ? "neutral" : "warn"}>{c.status}</Pill>
                          <span className="text-ash">{SOURCE_LABEL[c.source] ?? c.source}</span>
                          {c.category && <span>{c.category}</span>}
                          {c.source === "coach" && c.recurrence_count > 1 && (
                            <span className="flex items-center gap-1 font-mono text-warn">
                              <Repeat2 size={12} />×{c.recurrence_count}
                            </span>
                          )}
                          {c.target_surface !== "unknown" && (
                            <span className="min-w-0 max-w-full truncate" title={c.target_surface}>
                              → <span className="font-mono text-ash">{c.target_surface}</span>
                            </span>
                          )}
                          <span className="font-mono" title={c.closed_at ? formatAbsoluteTime(c.closed_at) : "No closing note carries a time"}>
                            {c.closed_at ? `closed ${formatRelativeTime(c.closed_at)}` : "closed, date unknown"}
                          </span>
                        </div>
                        <div data-part="reason" className="text-[13px] font-medium text-ash truncate" title={c.reason ?? c.note}>
                          {c.reason ?? c.note}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {closed.length > closedShown && (
                  <Button variant="outline" size="sm" onClick={() => setClosedShown((n) => n + PAGE_SIZE)} className={moreBtn}>
                    Show {Math.min(PAGE_SIZE, closed.length - closedShown)} more of {closed.length - closedShown} left
                  </Button>
                )}
                {closedTotal > closed.length && (
                  <div className="text-[12.5px] font-semibold text-pewter">
                    Showing the newest {closed.length} of {closedTotal} closed records.
                  </div>
                )}
              </div>
              )}
            </details>
          </Panel>

          {/* Scorecard */}
          <Panel as="section" variant="crystal" className="min-w-0 clear-both relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[2])}>
            <AccentLine color={SERIES[2]} />
            <PanelHeader title="Scorecard" meta={data.scorecard ? data.scorecard.month : undefined} actions={chip} />
            {data.scorecard && (data.scorecard.card ?? []).length > 0 ? (
              <div className="min-w-0">
                <ScoreRows rows={data.scorecard.card} pct={pct} num={num} label={(g) => SOURCE_LABEL[g] ?? words(g)} />
                <div className="pt-2 font-mono text-[12px] text-pewter">Card cut {fresh(data.scorecard.ts)}</div>
              </div>
            ) : (
              <QuietLine
                icon={Target}
                sub={
                  data.next_runs?.monthly
                    ? `The first monthly review runs ${nextRunText(data.next_runs.monthly)}.`
                    : "No monthly review is scheduled."
                }
              >
                No scorecard yet.
              </QuietLine>
            )}
          </Panel>

    </>
  );

  // Detector check: the last card of the left column, or of the right one on a sample, whose left column runs longer.
  const detectorCheck = (
    <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[6])}>
      <AccentLine color={SERIES[6]} />
      <PanelHeader title="Detector check" meta={labels.length > 0 ? labels.length : undefined} actions={chip} />
      {labels.length === 0 ? (
        <QuietLine icon={ScanSearch}>Nothing to label.</QuietLine>
      ) : (
        <div className="flex flex-col">
          {labels.map((l, i) => (
            <div key={l.id} className={`space-y-2.5 min-w-0 py-4 ${i > 0 ? "border-t border-line-1" : "pt-1"}`}>
              <div className="flex items-baseline gap-2.5 flex-wrap">
                <span className="text-[13px] font-semibold text-pewter">Detector says</span>
                <Pill dim={l.detector === "failure" ? "err" : "ok"}>{l.detector}</Pill>
                <span className="font-mono text-[12px] text-pewter">{fresh(l.ts)}</span>
              </div>
              <div className="space-y-1">
                <div className={DETAIL_LABEL}>Prompt</div>
                <div className="text-[13.5px] font-medium text-bone break-words whitespace-pre-wrap">{excerpt(l.prompt)}</div>
              </div>
              <div className="space-y-1">
                <div className={DETAIL_LABEL}>Reply</div>
                <div className="text-[13.5px] font-medium text-ash break-words whitespace-pre-wrap">{excerpt(l.reply)}</div>
              </div>
              <div className={sample ? "hidden" : "flex flex-wrap gap-2 pt-1"}>
                <Button variant="outline" size="sm" onClick={() => handleLabel(l.id, true)} disabled={!!busy[l.id]} className="min-h-[34px]">
                  Detector right
                </Button>
                <Button variant="outline" size="sm" onClick={() => handleLabel(l.id, false)} disabled={!!busy[l.id]} className="min-h-[34px]">
                  Detector wrong
                </Button>
              </div>
              {rowError[l.id] && <div className="text-flare text-[13px] break-words">{rowError[l.id]}</div>}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );

  return (
    <PageShell>
      <PageHeader
        title="Review"
        subtitle={subtitle}
        actions={
          <>
            {sample && <SampleMark sample={sample} className="mr-4" />}
            <Link href="/errata" data-link="errata" className={textActionQuiet}>
              <MessageSquareWarning size={12} />
              Where every complaint stands
            </Link>
            <button type="button" onClick={handleRefresh} disabled={refreshing} className={`${textActionQuiet} ml-3`}>
              <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </>
        }
      />

      {/* Everything under the header sits in the calm-sample scope while it is a sample (Pulse ISA F67). */}
      <div data-sampled={sample ? "" : undefined} className="contents">
      {/* The answer first: the dial of decisions, and the decisions waiting on you beside it, seated as one band of two
          cards of one height, so neither floats on the backdrop. */}
      <div data-band="review-top" className="grid gap-6 lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] items-stretch">
        <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden flex flex-col max-sm:px-3.5" style={accentStyle(SERIES[2])}>
          <AccentLine color={SERIES[2]} />
          <PanelHeader title="Ten weeks of decisions" meta={decided.length + " decided"} actions={chip} />
          <div className="flex-1 flex flex-col justify-center min-w-0">
            <ReviewDial
              open={open}
              decided={decided}
              alarms={alarms}
              queue={queue}
              nextWeekly={data.next_runs?.weekly}
            />
          </div>
        </Panel>

        {/* Open decisions */}
        <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[0])}>
          <AccentLine color={SERIES[0]} />
          <PanelHeader title="Decide this week" meta={open.length} actions={chip} />
          {/* The tick rule counts the reader's own open decisions; on a sample it would read as stray glyphs, so it is left off. */}
          {open.length > 0 && !sample && <TickRule total={open.length} lit={open.length} label={`${open.length} open`} />}
          {open.length === 0 && (
            <div data-part="decide-empty">
              <QuietLine
                sub={
                  data.next_runs?.weekly
                    ? `The next weekly review runs ${nextRunText(data.next_runs.weekly)}.`
                    : // No review-weekly definition was read, so none is coming: say so.
                      "No weekly review is scheduled."
                }
              >
                Nothing is waiting on you.
              </QuietLine>
            </div>
          )}
          <div className={open.length ? "flex flex-col" : "hidden"}>
            {open.map((rec, i) => {
              const result = decisions[rec.id];
              const shown = result ?? rec;
              const isDone = !!result && result.status !== "open";
              const tick =
                shown.status === "accepted" ? "bg-ok" : shown.status === "dismissed" ? "bg-slate" : i === 0 ? "bg-halo" : "bg-ash";
              return (
                <div
                  key={rec.id}
                  className={`grid grid-cols-[12px_minmax(0,1fr)] gap-x-2 min-w-0 py-4 ${i > 0 ? "border-t border-line-1" : "pt-1"}`}
                >
                  <span aria-hidden className={`block w-[3px] h-4 rounded-[1px] mt-[3px] ${tick}`} />
                  <div className="space-y-2.5 min-w-0">
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className={`min-w-0 break-words flex-1 font-bold text-halo ${i === 0 ? "text-[22px] leading-[28px]" : "text-[15.5px] leading-snug"}`}>
                        {rec.title}
                        <div className="font-mono text-[12px] text-pewter font-normal mt-1">proposed {formatRelativeTime(rec.created)} · from {(rec.generators ?? []).join(", ") || "review"}</div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 pt-1">
                        {rec.kind === "deletion" ? <Pill dim="neutral">deletion</Pill> : rec.kind === "idea" ? <Pill dim="neutral" title="An idea from your Knowledge Archive">idea</Pill> : <Pill dim="neutral">{rec.fix_type}</Pill>}
                      </div>
                    </div>

                    <div className="text-[14.5px] font-medium text-bone leading-relaxed break-words whitespace-pre-wrap">
                      {rec.change}
                    </div>

                    {rec.prediction ? (
                      <div className="font-mono text-[12.5px] text-halo break-words">
                        {predictionText(rec.prediction)}
                      </div>
                    ) : rec.kind === "deletion" ? (
                      <div className="text-[13px] font-semibold text-pewter break-words">
                        No prediction: a deletion is judged by whether anything misses what it removed.
                      </div>
                    ) : rec.kind === "idea" ? (
                      <div className="text-[13px] font-semibold text-pewter break-words">
                        An idea from your Knowledge Archive. Yes accepts it for building; no sets it aside.
                      </div>
                    ) : null}

                    {rec.evidence && rec.evidence.length > 0 && (
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        {rec.evidence.map((ev, j) => (
                          <span
                            key={`${ev}-${j}`}
                            className="font-mono inline-block max-w-[18rem] truncate text-[12px] text-ash"
                            title={ev}
                          >
                            {ev}
                          </span>
                        ))}
                      </div>
                    )}

                    {sample ? null : isDone ? (
                      <div className="flex items-center gap-3 flex-wrap pt-1">
                        <Pill dim={statusDim[shown.status]}>
                          {shown.status === "accepted" ? <Check size={12} /> : <X size={12} />}
                          {shown.status}
                        </Pill>
                        {shown.upgrade_id && (
                          <span className="text-[13px] text-ash">
                            Upgrade <span className="font-mono text-halo">{shown.upgrade_id}</span>
                          </span>
                        )}
                        {shown.note && <span className="text-[13px] text-pewter break-words">{shown.note}</span>}
                      </div>
                    ) : rec.settle === "plan" ? (
                      <div data-settle="plan" className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          data-plan
                          onClick={() => handlePlan(rec)}
                          disabled={!!busy[rec.id] || !rec.upgrade_id}
                          title="Opens a session that shows the plan step by step and waits for your go-ahead"
                          className={rec.id === primaryId ? textActionPrimary : `${textAction} text-bone border-line-2 hover:text-halo hover:border-line-3 focus-visible:border-line-3`}
                        >
                          <ScrollText size={12} />
                          {busy[rec.id] ? "Opening…" : "Open the plan"}
                        </button>
                        <div className="basis-full text-[12.5px] font-semibold text-pewter">
                          {planned[rec.id]
                            ? "The plan is open in a session; you answer it there."
                            : rec.upgrade_id
                              ? "This one needs more than a click: the plan opens in a session, step by step, and you answer it there."
                              : "This one needs more than a click, and it has no record to open a plan on yet."}
                        </div>
                      </div>
                    ) : (
                      <div data-settle="click" className="flex flex-wrap items-center gap-2 pt-1">
                        <input
                          type="text"
                          value={notes[rec.id] ?? ""}
                          onChange={(e) => setNotes((n) => ({ ...n, [rec.id]: e.target.value }))}
                          placeholder="Note (optional)"
                          aria-label={`Note for ${rec.title}`}
                          className="flex-1 min-w-[10rem] h-9 px-1 text-[14px] bg-transparent border-0 border-b border-line-2 rounded-none text-bone placeholder:text-pewter focus:outline-none focus:border-line-3"
                        />
                        <button
                          type="button"
                          onClick={() => handleDecide(rec.id, "y")}
                          disabled={!!busy[rec.id]}
                          className={`${rec.id === primaryId ? textActionPrimary : `${textAction} text-bone border-line-2 hover:text-halo hover:border-line-3 focus-visible:border-line-3`} ml-2`}
                        >
                          <Check size={12} />
                          Yes
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDecide(rec.id, "n")}
                          disabled={!!busy[rec.id]}
                          className={`${textActionQuiet} ml-3`}
                        >
                          <X size={12} />
                          No
                        </button>
                        <div className="basis-full text-[12.5px] font-semibold text-pewter">{rec.kind === "idea" ? "Yes accepts this idea's Upgrades record; nothing in the system changes until it is applied." : "Yes files one Upgrades record to act on; nothing in the system changes until that record is applied."}</div>
                      </div>
                    )}

                    {rowError[rec.id] && <div className="text-flare text-[13px] break-words">{rowError[rec.id]}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      </div>

      {/* What waits and what was decided, drawn: the queue by source, age and confidence; applied items, watches and closed items by outcome. */}
      <div data-band="review-overview" className="grid gap-6 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 min-w-0">
        <Region name="queue-sources" accent={SERIES[1]!} icon={<Inbox size={15} />} title="Queue by source" meta={fmt(queue.length) + " waiting"} actions={chip}>
          {queue.length === 0
            ? <QuietLine icon={Inbox} sub="Directives, corrections, scans and Review's own yes decisions land here.">Nothing queued.</QuietLine>
            : <SourceBars rows={countRows(queue, (q) => q.source)} active={sourceFilter} total={queue.length} word={(k) => SOURCE_LABEL[k] ?? k}
                onPick={(k) => { setSourceFilter(k); setQueueShown(PAGE_SIZE); }} />}
        </Region>
        <Region name="queue-age" accent={SERIES[4]!} icon={<Clock size={15} />} title="How long items wait" meta={(() => { const e = expiryParts(queue)[0]!.value; return e > 0 ? fmt(e) + " expire this week" : "none expire this week"; })()} actions={chip}>
          <Columns parts={ageParts(queue, Date.now())} name="queue-age" label="Queue items by age" />
          <div className="flex flex-col gap-2 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">When they expire if nobody decides</span>
            <SegmentBar parts={expiryParts(queue)} name="queue-expiry" label={expiryParts(queue).map((p) => p.label + " " + p.value).join(", ")} />
            <Legend parts={expiryParts(queue)} />
          </div>
        </Region>
        <Region name="queue-confidence" accent={SERIES[2]!} icon={<Target size={15} />} title="Confidence and impact rank" meta={(() => { const r = queue.filter((q) => q.impact_rank != null).length; return fmt(r) + " ranked"; })()} actions={chip}>
          <Columns parts={confidenceParts(queue)} name="queue-confidence" label="Queue items by the filer's confidence" />
          {(() => {
            const ranked = queue.filter((q) => q.impact_rank != null).length;
            const parts = [{ key: "ranked", label: "ranked by impact", value: ranked, color: SERIES[2]! }, { key: "unranked", label: "waiting for a rank", value: queue.length - ranked, color: "var(--slate)" }];
            return (
              <div className="flex flex-col gap-2 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">The hourly rank orders the top of the queue</span>
                <SegmentBar parts={parts} name="queue-rank" label={ranked + " ranked, " + (queue.length - ranked) + " waiting for a rank"} />
                <Legend parts={parts} />
              </div>
            );
          })()}
        </Region>
        <Region name="applied-verdicts" accent={SERIES[5]!} icon={<ListChecks size={15} />} title="Applied, and what its watch says" meta={fmt(applied.length) + " applied"} actions={chip}>
          {applied.length === 0
            ? <QuietLine icon={ListChecks} sub="An accepted record shows here once it is applied.">Nothing applied yet.</QuietLine>
            : <DonutKey parts={outcomeParts(applied.map((a) => ({ kind: a.verdict_kind })))} name="applied-verdicts" centre={fmt(applied.length)} sub="applied"
                label={"Applied items by their watch: " + outcomeParts(applied.map((a) => ({ kind: a.verdict_kind }))).map((p) => p.label + " " + p.value).join(", ")} />}
          {applied.length > 0 && (() => {
            const rows = countRows(applied, (a) => a.source).slice(0, 6);
            const max = Math.max(1, ...rows.map((r) => r.value));
            return (
              <div className="flex flex-col gap-0.5 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter mb-1">Where the applied changes came from</span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 min-w-0">
                  {rows.map((r) => <BarRow key={r.key} label={SOURCE_LABEL[r.key] ?? r.key} value={r.value} max={max} color={r.color} />)}
                </div>
              </div>
            );
          })()}
        </Region>
        <Region name="watch-outcomes" accent={watches.some((w) => w.outcome === "worse") ? BAD : GOOD} icon={<ScanSearch size={15} />} title="Watches" meta={fmt(watches.length) + " watching"} actions={chip}>
          {watches.length === 0
            ? <QuietLine icon={ScanSearch} sub="A change gets a watch only when it has a number of its own; the rest are judged by a proof on the complaint it answers.">No watches yet.</QuietLine>
            : <DonutKey parts={outcomeParts(watches.map((w) => ({ kind: w.outcome })))} name="watch-outcomes" centre={fmt(watches.length)} sub="watches"
                label={"Watches by outcome: " + outcomeParts(watches.map((w) => ({ kind: w.outcome }))).map((p) => p.label + " " + p.value).join(", ")} />}
          {(() => {
            const read = watches.filter((w) => (w.outcome === "helped" || w.outcome === "worse") && w.sentence).slice(0, 5);
            if (read.length === 0) return null;
            return (
              <div className="flex flex-col gap-1.5 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">What the clear readings say</span>
                {read.map((w) => (
                  <div key={w.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 items-baseline text-[13px] min-w-0">
                    <span aria-hidden className="inline-block w-2 h-2 rounded-full translate-y-[-1px]" style={{ background: w.outcome === "helped" ? GOOD : BAD }} />
                    <span className="text-bone break-words min-w-0"><span className="font-semibold" style={{ color: w.outcome === "helped" ? GOOD : BAD }}>{w.label}</span> · {w.sentence}</span>
                  </div>
                ))}
              </div>
            );
          })()}
        </Region>
        <Region name="closed-decided" accent={SERIES[3]!} icon={<XCircle size={15} />} title="Closed and decided" meta={fmt(closedTotal) + " closed in all"} actions={chip}>
          {(() => {
            const cParts = [
              // A sample's closed records draw in quiet tones: a sample never wears the alarm colours (Pulse ISA F67).
              { key: "expired", label: "expired undecided", value: closed.filter((c) => c.status === "expired").length, color: sample ? QUIET : WARN },
              { key: "rejected", label: "rejected", value: closed.filter((c) => c.status === "rejected").length, color: sample ? "var(--slate)" : BAD },
            ];
            const dParts = [
              { key: "accepted", label: "accepted", value: decided.filter((r) => r.status === "accepted").length, color: GOOD },
              { key: "dismissed", label: "dismissed", value: decided.filter((r) => r.status === "dismissed").length, color: "var(--slate)" },
              { key: "expired", label: "expired", value: decided.filter((r) => r.status === "expired").length, color: WARN },
            ];
            return (
              <>
                <DonutKey parts={cParts} name="closed-split" centre={fmt(closed.length)} sub="newest" size={112}
                  label={"Newest " + closed.length + " closed: " + cParts.map((p) => p.label + " " + p.value).join(", ")} />
                <div className="flex flex-col gap-2 min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter">Weekly decisions, {fmt(decided.length)} so far</span>
                  {decided.length > 0
                    ? <><SegmentBar parts={dParts} name="decided-split" label={dParts.map((p) => p.label + " " + p.value).join(", ")} /><Legend parts={dParts} /></>
                    : <span className="text-[13px] text-pewter">No weekly decision has closed yet.</span>}
                </div>
              </>
            );
          })()}
        </Region>
      </div>

      <div className="grid gap-x-12 gap-y-10 xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)] items-start">
        {/* Left: the work that flows through Review */}
        <div className="flex flex-col gap-10 min-w-0">
          {/* Memory proposals: the reviewer's human-gated edits, decided here instead of by CLI (public issue #2142) */}
          <div className="min-w-0 [&_.pulse-section-header>svg]:hidden">
            <MemoryProposals />
          </div>

          {/* Queue: every recommended Upgrades record, filtered by source */}
          <Panel as="section" variant="crystal" className="flex flex-col gap-3 min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[1])}>
            <AccentLine color={SERIES[1]} />
            <PanelHeader title="Queue" meta={queue.length} className="mb-0" actions={chip} />
            <p className="text-[13px] font-medium text-pewter leading-snug">
              Every proposal not yet decided, the highest-impact ones first: an hourly rank orders the top 30{data.rank_as_of ? `, last ranked ${formatRelativeTime(data.rank_as_of)}` : ""}. The weekly review picks at most three for Decide this week; you can also accept or reject any row here.
            </p>
            {/* On a phone the source filter is one select; the chip row wraps to four lines there. */}
            <label className="sm:hidden flex items-center gap-2 text-[13px] font-semibold text-pewter">
              source
              <select
                value={sourceFilter}
                onChange={(e) => {
                  setSourceFilter(e.target.value);
                  setQueueShown(PAGE_SIZE);
                }}
                className="flex-1 min-w-0 h-9 px-1 text-[14px] bg-navy border-0 border-b border-line-2 rounded-none text-bone"
              >
                {[["all", queue.length] as [string, number], ...sources].map(([id, n]) => (
                  <option key={id} value={id}>
                    {id === "all" ? "All" : SOURCE_LABEL[id] ?? id} ({n})
                  </option>
                ))}
              </select>
            </label>
            <div className="hidden sm:flex items-baseline gap-x-4 gap-y-1 flex-wrap">
              <span className="text-[12.5px] font-semibold text-pewter">source</span>
              {[["all", queue.length] as [string, number], ...sources].map(([id, n]) => (
                <button
                  key={id}
                  onClick={() => {
                    setSourceFilter(id);
                    setQueueShown(PAGE_SIZE);
                  }}
                  aria-pressed={sourceFilter === id}
                  className={`flex items-baseline gap-1.5 pb-1 text-[13.5px] font-semibold border-b-2 transition-colors ${
                    sourceFilter === id ? "text-hand border-hand" : "text-ash hover:text-halo border-transparent"
                  }`}
                >
                  {id === "all" ? "All" : SOURCE_LABEL[id] ?? id}{" "}
                  <span className={`font-mono text-[12px] ${sourceFilter === id ? "" : "text-pewter"}`}>{n}</span>
                </button>
              ))}
            </div>
            {queueShownItems.length === 0 ? (
              <QuietLine icon={Inbox} sub="Directives, corrections, scans and Review's own yes decisions land here.">
                Nothing queued.
              </QuietLine>
            ) : (
              <div className="border-t border-line-1">
                {queueShownItems.slice(0, queueShown).map((item) => {
                  const done = queueDone[item.id] as "accepted" | "rejected" | undefined;
                  const isCoach = item.source === "coach" && !!item.quote;
                  const soon = item.expires_in_days !== null && item.expires_in_days < 7;
                  const isOpen = !!expanded[item.id];
                  const state = done ?? item.status;
                  return (
                    <div
                      key={item.id}
                      data-row="queue"
                      className="grid grid-cols-[12px_minmax(0,1fr)] gap-x-2 py-3 border-b border-line-1 min-w-0"
                    >
                      <RankTick rank={item.impact_rank} />
                      <div className="space-y-2 min-w-0">
                        {/* Text above, actions beside it from 640px up; on a phone the actions sit below the meta (ISC-95). */}
                        <div className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4 min-w-0">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className={`text-[15px] font-semibold text-halo leading-snug break-words ${isOpen ? "" : "line-clamp-2"}`} title={isOpen ? undefined : isCoach ? item.quote : item.claim}>
                              {isCoach ? `“${item.quote}”` : item.claim || item.id}
                            </div>
                            {isCoach && (
                              <div className="text-[13.5px] font-medium text-ash leading-snug break-words">{item.claim}</div>
                            )}
                            {item.impact_why ? (
                              <div className="text-[13.5px] font-medium text-ash leading-snug break-words">Why it ranks: {item.impact_why}</div>
                            ) : null}
                            <div data-part="meta" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12.5px] font-semibold text-pewter min-w-0">
                              {item.impact_rank ? <span className="font-mono text-halo" title={item.impact_why || "Ranked by impact"}>#{item.impact_rank} impact</span> : null}
                              <span className="text-ash">{SOURCE_LABEL[item.source] ?? item.source}</span>
                              {item.category && <span>{item.category}</span>}
                              <span className="font-mono text-bone" title="How confident the source is that this change is right">{Math.round(item.confidence * 100)}% confident</span>
                              {state !== "recommended" && (
                                <Pill dim={state === "accepted" ? "ok" : "neutral"}>{state}</Pill>
                              )}
                              {item.source === "coach" && item.recurrence_count > 1 && (
                                <span
                                  className="flex items-center gap-1 font-mono text-warn"
                                  title={`This problem came back ${item.recurrence_count} times`}
                                >
                                  <Repeat2 size={12} />came back {item.recurrence_count} times
                                </span>
                              )}
                              {item.has_patch && <span className="font-mono text-ash min-w-0 max-w-full break-all">PATCH → {item.patch_target ?? item.target_surface}</span>}
                              {!item.has_patch && item.target_surface !== "unknown" && (
                                <span className="min-w-0 max-w-full break-all">
                                  → <span className="font-mono text-ash">{item.target_surface}</span>
                                </span>
                              )}
                              {item.evidence_count > 0 && (
                                <span className="font-mono">{item.evidence_count} signal{item.evidence_count === 1 ? "" : "s"}</span>
                              )}
                              {item.ledger_id && (
                                <span className="flex items-center gap-1" title="Ledger id">
                                  <ScrollText size={12} />
                                  <span className="font-mono text-ash">{item.ledger_id}</span>
                                </span>
                              )}
                              {item.expires_in_days !== null && !done && (
                                <span className={`font-mono ${soon ? "text-warn" : ""}`}>
                                  expires in {item.expires_in_days}d
                                </span>
                              )}
                              <span className="font-mono">{formatRelativeTime(item.created)}</span>
                            </div>
                          </div>
                          <div data-part="actions" className="flex flex-wrap items-center gap-1.5 shrink-0 min-w-0">
                            {!sample && !item.id.startsWith("hyp:") && <AskButton target={{ kind: "upgrade", id: item.id, label: item.claim }} className="w-7 h-7" />}
                            {!sample && !done && !item.id.startsWith("hyp:") && <StartSession kind="upgrade" id={item.id} starts={starts.data?.launches} />}
                            {!sample && item.status === "recommended" && !done && (
                              <Button variant="outline" size="sm" onClick={() => handleQueue(item, "accept")} disabled={!!busy[item.id]}>
                                <Check size={12} />
                                {item.source === "autonomous" ? "Graduate" : "Accept"}
                              </Button>
                            )}
                            {!sample && !done && (
                              <Button variant="ghost" size="sm" onClick={() => handleQueue(item, "reject")} disabled={!!busy[item.id]}>
                                <X size={12} />
                                Reject
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setExpanded((m) => ({ ...m, [item.id]: !isOpen }));
                                if (!isOpen) void openDetail(item.id);
                              }}
                              className="ml-auto sm:ml-0"
                            >
                              {isOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                              {isOpen ? "Hide" : "Detail"}
                            </Button>
                          </div>
                        </div>
                        {isOpen && (
                          <div className="pt-3 border-t border-line-1 space-y-3 text-[13.5px]">
                            {item.recommendation && (
                              <p className="text-bone whitespace-pre-wrap break-words">{(typeof details[item.id] === "object" && (details[item.id] as QueueDetail).recommendation) || item.recommendation}</p>
                            )}
                            {item.proposed_patch && (
                              <div>
                                <div className={DETAIL_LABEL}>Proposed patch (accepting applies it)</div>
                                <pre className="text-bone font-mono text-[12px] leading-snug whitespace-pre-wrap break-words max-h-80 overflow-y-auto p-3 rounded-md glass-sunken">
                                  {item.proposed_patch}
                                </pre>
                              </div>
                            )}
                            {details[item.id] === "loading" && <div className="text-pewter">Loading detail…</div>}
                            {details[item.id] === "error" && <div className="text-warn">Detail could not be loaded.</div>}
                            {typeof details[item.id] === "object" && (() => {
                              const d = details[item.id] as QueueDetail;
                              return (
                                <>
                                  {d.current_state && (
                                    <div>
                                      <div className={DETAIL_LABEL}>Current state</div>
                                      <p className="text-bone whitespace-pre-wrap break-words">{d.current_state}</p>
                                    </div>
                                  )}
                                  {d.falsifier && (
                                    <div>
                                      <div className={DETAIL_LABEL}>Falsifier</div>
                                      <p className="text-bone break-words">{d.falsifier}</p>
                                    </div>
                                  )}
                                  {d.evidence.length > 0 && (
                                    <div>
                                      <div className={DETAIL_LABEL}>Evidence</div>
                                      <ul data-literal className="space-y-0.5 text-ash font-mono text-[12.5px]">
                                        {d.evidence.map((e, k) => (
                                          <li key={`${k}-${e}`} className="break-words">{e}</li>
                                        ))}
                                      </ul>
                                      {d.evidence_more > 0 && <div className="text-pewter mt-0.5">and {d.evidence_more} more</div>}
                                    </div>
                                  )}
                                  {d.notes.length > 0 && (
                                    <div>
                                      <div className={DETAIL_LABEL}>History</div>
                                      <ul className="space-y-0.5 text-pewter font-mono text-[12px]">
                                        {d.notes.map((n, k) => (
                                          <li key={`${k}-${n}`} className="break-words">{n}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                          </div>
                        )}
                        {rowError[item.id] && <div className="text-flare text-[13px] break-words">{rowError[item.id]}</div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {queueShownItems.length > queueShown && (
              <Button variant="outline" size="sm" onClick={() => setQueueShown((n) => n + PAGE_SIZE)} className={moreBtn}>
                Show {Math.min(PAGE_SIZE, queueShownItems.length - queueShown)} more of {queueShownItems.length - queueShown} left
              </Button>
            )}
          </Panel>

          {/* Applied: each applied or verified change with its Ledger id and watch verdict */}
          <Panel as="section" variant="crystal" className="flex flex-col gap-3 min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[5])}>
            <AccentLine color={SERIES[5]} />
            <PanelHeader title="Applied" meta={applied.length} className="mb-0" actions={chip} />
            {applied.length === 0 ? (
              <QuietLine icon={ListChecks}>Nothing applied yet.</QuietLine>
            ) : (
              <div className="border-t border-line-1">
                {applied.slice(0, appliedShown).map((a) => {
                  const sentence = a.verdict_sentence ?? "No verdict yet.";
                  const outcome = OUTCOME[a.verdict_kind ?? "too-early"];
                  return (
                    <div key={a.id} data-row="applied" className="py-3 space-y-1.5 border-b border-line-1 min-w-0">
                      <div className="text-[15px] font-semibold text-halo leading-snug break-words line-clamp-2" title={a.claim}>{a.claim}</div>
                      {/* The outcome leads the row: a glance label, then the sentence with its number (ISC-89, ISC-90). */}
                      <div className="flex items-start gap-2.5 text-[13.5px] leading-snug min-w-0">
                        <Pill dim={outcome.dim} className="shrink-0">{outcome.label}</Pill>
                        <span data-part="verdict" className={`min-w-0 break-words font-medium ${a.verdict_kind === "worse" ? "text-halo" : "text-ash"}`}>
                          {sentence}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12.5px] font-semibold text-pewter min-w-0">
                        <span>{a.status}</span>
                        {a.proof_state && (
                          <span data-part="proof" title={a.proof_reason} className={a.proof_state === "proved" ? "text-halo" : undefined}>{PROOF_LABEL[a.proof_state]}</span>
                        )}
                        <span>{SOURCE_LABEL[a.source] ?? a.source}</span>
                        {a.ledger_id && (
                          <span className="flex items-center gap-1 min-w-0" title="Ledger id">
                            <ScrollText size={12} className="shrink-0" />
                            <span className="font-mono text-ash [overflow-wrap:anywhere]">{a.ledger_id}</span>
                          </span>
                        )}
                        <span className="font-mono" title={formatAbsoluteTime(a.created)}>{formatRelativeTime(a.created)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {applied.length > appliedShown && (
              <Button variant="outline" size="sm" onClick={() => setAppliedShown((n) => n + PAGE_SIZE)} className={moreBtn}>
                Show {Math.min(PAGE_SIZE, applied.length - appliedShown)} more of {applied.length - appliedShown} left
              </Button>
            )}
          </Panel>

          {!sample && closedAndScore}

          {!sample && detectorCheck}
        </div>

        {/* Right: the instruments Review reads by. At two-column width this is a side column, so its
            headings carry no section index: the indices read 01, 02, 03… down the main column. */}
        <div className="flex flex-col gap-10 min-w-0 xl:[&_.pulse-section-header]:before:hidden">
          {/* Instruments */}
          <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(badInstruments.length > 0 ? WARN : GOOD)}>
            <AccentLine color={badInstruments.length > 0 ? WARN : GOOD} />
            <PanelHeader title="Instruments" meta={badInstruments.length > 0 ? badInstruments.length : undefined} actions={chip} />
            {healthKnown && !sample && (
              <TickRule
                total={instrumentTotal}
                lit={instrumentOk}
                bad={badInstruments.length}
                label={`${instrumentOk} of ${instrumentTotal} instruments ok`}
              />
            )}
            {healthKnown && <div className="mt-3 mb-2"><InstrumentTiles health={data.health ?? {}} /></div>}
            <div className="space-y-1">
              {!healthKnown ? (
                <div className="text-[14px] font-medium text-ash">{data.next_runs?.daily ? `No daily run yet; the first runs ${nextRunText(data.next_runs.daily)}.` : "No daily run yet, and none is scheduled."}</div>
              ) : badInstruments.length === 0 ? (
                <div className="text-[14px] font-medium text-ash flex items-center gap-2">
                  <Check size={14} className="text-ok" />
                  all instruments ok
                </div>
              ) : (
                badInstruments.map(([id, state]) => (
                  <div key={id} className="flex items-center justify-between gap-3 h-[27px] border-b border-line-1">
                    <span className="font-mono text-[13px] text-bone break-all min-w-0">{id}</span>
                    <span className={`font-mono text-[12.5px] ${state === "failing" ? "text-flare" : "text-warn"}`}>{state}</span>
                  </div>
                ))
              )}
            </div>
          </Panel>

          {/* As of */}
          <AsOfPanel rows={asOfRows} when={fresh} chip={chip} />

          {/* Recent alarms */}
          {alarms.length > 0 && (
            <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(BAD)}>
              <AccentLine color={BAD} />
              <PanelHeader title="Recent alarms" meta={alarms.length} actions={chip} />
              <div className="flex flex-col">
                {alarms.map((a, i) => (
                  <div
                    key={`${a.rule}-${a.date}-${i}`}
                    className={`grid grid-cols-[12px_minmax(0,1fr)] gap-x-2 py-2.5 min-w-0 ${i > 0 ? "border-t border-line-1" : ""}`}
                  >
                    <span aria-hidden className="block w-[3px] h-3 rounded-[1px] bg-flare mt-[5px]" />
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-baseline gap-x-2.5 gap-y-0.5 flex-wrap">
                        <span className="font-mono text-[12px] text-ash whitespace-nowrap">{formatDate(a.date)}</span>
                        <span className="font-mono text-[13px] text-halo break-all">{a.rule}</span>
                        {a.class && <span className="text-[12.5px] font-semibold text-pewter">{a.class}</span>}
                      </div>
                      {a.detail && (
                        <div className="text-[13.5px] font-medium text-bone break-words line-clamp-2" title={a.detail}>
                          {a.detail}
                        </div>
                      )}
                      {a.value != null && (
                        <div className="font-mono text-[12px] text-pewter break-all line-clamp-1">value {compact(a.value)}</div>
                      )}
                      {a.suspects && a.suspects.length > 0 && (() => {
                        const key = `alarm:${a.rule}:${a.date}:${i}`;
                        const show = !!expanded[key];
                        return (
                          <div className="pt-0.5 min-w-0">
                            <button
                              type="button"
                              onClick={() => setExpanded((m) => ({ ...m, [key]: !show }))}
                              aria-expanded={show}
                              className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo"
                            >
                              {show ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                              {show ? "Hide" : "Show"} {a.suspects.length} suspect{a.suspects.length === 1 ? "" : "s"}
                            </button>
                            {show && (
                              <ul data-literal className="mt-1.5 space-y-1 max-h-64 overflow-y-auto pr-1">
                                {a.suspects.map((s, k) => (
                                  <li key={`${k}-${s}`} className="font-mono text-[12px] leading-snug text-ash [overflow-wrap:anywhere] line-clamp-2" title={s}>
                                    {s}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}

          {/* Watches */}
          {watches.length > 0 && (
            <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[4])}>
              <AccentLine color={SERIES[4]} />
              <PanelHeader title="Watches" meta={watches.length} actions={chip} />
              <div className="flex flex-col">
                {watches.map((w, i) => (
                  <div key={w.id} data-row="watch" className={`py-2.5 space-y-1 min-w-0 ${i > 0 ? "border-t border-line-1" : ""}`}>
                    <div className="flex items-start justify-between gap-3 min-w-0">
                      <div className="text-[14.5px] font-semibold text-halo leading-snug break-words min-w-0 flex-1">{w.label}</div>
                      <Pill dim={OUTCOME[w.outcome ?? "too-early"].dim} className="shrink-0">
                        {OUTCOME[w.outcome ?? "too-early"].label}
                      </Pill>
                    </div>
                    <div data-part="verdict" className="text-[13.5px] font-medium text-ash leading-snug break-words">
                      {w.sentence ?? (w.result != null ? "Measured." : "Not measured yet.")}
                    </div>
                    <div className="font-mono text-[12px] text-pewter" title={formatAbsoluteTime(w.cut)}>
                      Changed {formatRelativeTime(w.cut)} · {w.days}-day window
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}

          {/* Recently decided */}
          {decided.length > 0 && (
            <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[7])}>
              <AccentLine color={SERIES[7]} />
              <details className="group" open={sample ? true : undefined} onToggle={(e) => setDecidedOpen(e.currentTarget.open)}>
                <summary className="cursor-pointer list-none">
                  <PanelHeader
                    title={
                      <span className="inline-flex items-center gap-1.5">
                        Recently decided
                        <ChevronDown size={14} className="text-pewter transition-transform group-open:rotate-180" aria-hidden />
                      </span>
                    }
                    meta={decided.length}
                    className="mb-0"
                    actions={chip}
                  />
                </summary>
                {(decidedOpen || !!sample) && (
                <div className="mt-3 flex flex-col">
                  {decided.map((r, i) => (
                    <div key={r.id} className={`flex items-start justify-between gap-3 py-2 ${i > 0 ? "border-t border-line-1" : ""}`}>
                      <span className="text-[14px] font-semibold text-bone break-words min-w-0 flex-1">{r.title}</span>
                      <span className="flex items-baseline gap-2.5 shrink-0">
                        <Pill dim={statusDim[r.status]}>{r.status}</Pill>
                        <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{formatDate(r.decided ?? r.created)}</span>
                      </span>
                    </div>
                  ))}
                </div>
                )}
              </details>
            </Panel>
          )}

          {sample && closedAndScore}
          {/* A sample's left column is the longer one, so its last card stands here instead (Pulse ISA F67: no tall empty
              band beside 05 Applied) */}
          {sample && detectorCheck}
        </div>
      </div>
      </div>
    </PageShell>
  );
}
