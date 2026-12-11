"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiQuery, useApi } from "@/lib/api";
import { ShieldAlert, ShieldCheck, Shield, Info, FileWarning, ScrollText, Radar, Hourglass, Crosshair, Activity, Grid3x3 } from "lucide-react";
import { PageShell, PageHeader, Panel, PanelHeader, Pill } from "@/components/ui/chrome";
import { Capsule, Legend, QuietState, Region, SegmentBar, BAD, GOOD, QUIET, WARN, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import {
  AgeFacts, CoverageRing, FixSplit, LongestWaiting, LifeRiskBars, Lifecycle, RiskGrid, ScoreBar, SevKey, SplitBars, ToneTiles, WeekFlowChart,
  ageRows, finderRows, linkView, openSeverityCounts, plainRegistryText, touchRows, weekFlow, SEV_COLOR, type Tile,
} from "./AchillesViews";
import TelosRiskRegister, { useLifeRisks } from "@/components/TelosRiskRegister";
import Md from "@/components/Md";
import { fmtDateParts, fmtDateTime } from "@/lib/time";
import { achillesLifeRiskIds, findingLifeRisks, riskHref, riskQuery } from "@/lib/telos-risks";
import { HaloDial, Radial, DialLabel, P } from "@/app/risk/HaloDial";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { StartSession, useStarts } from "@/components/StartSession";
import { AskButton } from "@/components/Ask";
import { FeedFailed, plainError } from "@/app/today/sections";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { notSetUp, own, sampleOf, type SampleTag } from "@/lib/samples";

// Achilles — the vulnerability management registry, worn by Pulse.
// Read-only surface: mutations go through `bun LIFEOS/TOOLS/Achilles.ts`
// so every write passes registry invariants. Doctrine: LIFEOS/ACHILLES/ISA.md. (maintainer-side; not in the public release)

/** Entries a session can still work: the ones Achilles has not closed (Work ISA ISC-138). */
const OPEN_STATUSES = new Set(["open", "in_progress"]);

interface Entry {
  id: string; title: string; category: string; severity: string; source: string;
  status: string; cves: string[]; affected: string[]; first_seen: string;
  closed_at?: string; work_issue?: number; risk_ref?: string; evidence: string[]; links: string[];
  affected_match?: boolean;
  /** "finder" when the finder named the risk, "map" when the risk map placed it (security-audit ISA ISC-39). */
  risk_basis?: "finder" | "map";
}
interface Data {
  /** false when nothing is recorded and no audit has run: a set-up state with a plain-words reason. */
  configured?: false; reason?: string;
  generated_at: string;
  stats: { total: number; open: number; open_critical: number; open_high: number; informational: number; remediated: number; by_category: Record<string, number> };
  open_critical: Entry[];
  entries: Entry[];
  last_audit: string | null; exposure_line: string | null;
  coverage: { pct: number; ran: number; total: number } | null;
  open_by_life_risk: Record<string, number>;
}

const when = (iso: string) => `${fmtDateParts(iso, { weekday: "short" })} ${fmtDateTime(iso)}`;

// The newest security audit on the page face: when it ran, how much of the
// estate its finders reached, and open findings per life risk. The full report
// opens in place (security-audit ISA ISC-64, ISC-105).
function AuditPanel({ data, lifeTitles, sample }: { data: Data; lifeTitles: Record<string, string>; sample: SampleTag | null }) {
  const [report, setReport] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const show = useCallback(async () => {
    setOpen(true);
    if (report !== null) return;
    try {
      const j = await queryClient.fetchQuery(apiQuery<{ markdown: string }>("/api/achilles/report"));
      setReport(j.markdown.replace(/^---[\s\S]*?---\n/, ""));
    } catch (e) { setReport(e instanceof ApiError ? "No audit report yet." : "Report unavailable."); }
  }, [report, queryClient]);
  // A sampled audit has no report to read: the invented summary is all there is (Pulse ISA F67).
  useEffect(() => { if (!sample && window.location.hash === "#audit-report") { show(); document.getElementById("audit-report")?.scrollIntoView({ block: "start" }); } }, [show, sample]);
  const risks = Object.entries(data.open_by_life_risk).sort((a, b) => b[1] - a[1]);
  return (
    <div id="audit-report" className="min-w-0 h-full" style={{ scrollMarginTop: 180 }}>
    <Region name="audit" accent={SERIES[4]} className="h-full" icon={<ScrollText size={15} />} title="Last security audit" meta={data.last_audit ? when(data.last_audit) : "never run"}
      actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      {!data.last_audit ? (
        <QuietState title="No security audit has run yet" body="The findings on this page come from the finders that run on their own. The audit's summary and its reach appear here after its first run." />
      ) : (
        <div className="flex flex-col gap-4 min-w-0">
          {data.exposure_line && (
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">What this audit found when it ran</span>
              <div data-testid="audit-exposure" className="text-[15.5px] leading-snug font-bold text-bone" style={{ textWrap: "balance" }}>{data.exposure_line}</div>
              <span className="text-[12.5px] font-semibold text-pewter">Open in the registry now: <span className="font-mono font-normal text-ash">{data.stats.open_critical} critical · {data.stats.open_high} high</span>, including findings from other finders and since the audit</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <CoverageRing coverage={data.coverage} />
            <span className="text-[13px] text-ash">Ran {when(data.last_audit)}</span>
          </div>
          <div data-sensitive>
            <LifeRiskBars rows={risks.map(([id, n]) => ({ id, n, title: lifeTitles[id], href: riskHref(id) }))} />
          </div>
          {sample ? null : (
            <>
              <div>
                <button className="text-[13px] font-semibold text-ash underline decoration-slate underline-offset-4 hover:text-halo" onClick={() => (open ? setOpen(false) : show())}>{open ? "Hide report" : "Read the full report"}</button>
              </div>
              {open && <div data-sensitive className="text-[14px] text-bone">{report === null ? <span className="text-pewter">Loading report…</span> : <Md content={report} />}</div>}
            </>
          )}
        </div>
      )}
    </Region>
    </div>
  );
}

type Dim = "health" | "money" | "freedom" | "creative" | "relationships" | "rhythms" | "blue" | "ok" | "warn" | "err" | "neutral";
// Severity order for the lists: the worst first, then the newest within a severity.
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const bySeverity = (a: Entry, b: Entry) =>
  (SEV_RANK[a.severity] ?? 4) - (SEV_RANK[b.severity] ?? 4) ||
  ((b.closed_at ?? b.first_seen) ?? "").localeCompare((a.closed_at ?? a.first_seen) ?? "");
// Rows drawn per list before "Show more": the registry runs to hundreds of entries.
const PAGE = 25;
/** Rows a sampled list opens on (Pulse ISA F67): enough to show the shape, short enough for a phone. */
const SAMPLE_PAGE = 8;
const STATUS_DIM: Record<string, Dim> = {
  open: "neutral", in_progress: "warn", remediated: "ok",
  accepted: "neutral", false_positive: "neutral", informational: "blue",
};

// ── Risk register (ThreatModel), moved onto Achilles 2026-08-28. Standing risks
// live here beside the concrete instances they link to via risk_ref; /security
// keeps the outsider scanner. Data stays private (ThreatModel skill). ──
interface RiskSummary {
  id: string; title: string; threat: string;
  telos_ref?: string; scope?: string;
  level: "Critical" | "High" | "Medium" | "Low";
  score: number; likelihood: number; impact: number;
  status: string; assets: string[]; data_classes: string[];
  owner: string; response: string; review_by: string; overdue: boolean;
}
interface ThreatModelData {
  available: boolean;
  /** false before a register exists: a set-up state, not an outage. */
  configured?: false; reason?: string;
  grade?: "red" | "orange" | "green";
  total?: number; open?: number; overdue_review?: number;
  byLevel?: Record<string, number>;
  byStatus?: Record<string, number>;
  risks?: RiskSummary[];
  updated?: string | null;
}
type PrivateData<T> = T | "unavailable" | null;
const LEVEL_DIM: Record<string, Dim> = { Critical: "err", High: "err", Medium: "blue", Low: "neutral" };

const LEVEL_COLOR: Record<string, string> = { Critical: BAD, High: WARN, Medium: SERIES[4], Low: QUIET };
const RSTATUS_COLOR: Record<string, string> = { open: SERIES[0], mitigating: SERIES[1], accepted: SERIES[5], closed: GOOD };

function RiskRegisterSection({ tm, selected, lifeTitles = {} }: { tm: PrivateData<ThreatModelData>; selected: string | null; /** Each life risk's title by id, so a footer reads "Life risk R0 · An old password…". */ lifeTitles?: Record<string, string> }) {
  const [rf, setRf] = useState<string | null>(null);
  if (tm && tm !== "unavailable" && notSetUp(tm)) return <QuietState title="No standing risks are registered yet" body={tm.reason ?? "Standing risks appear here once the threat model has a register."} />;
  const tmSample = tm && tm !== "unavailable" ? sampleOf(tm) : null;
  if (tm === "unavailable" || (tm && !tm.available)) return <QuietState tone="warn" title="The standing risk register could not be read" body="The findings above still show; the standing risks return when the threat model answers." />;
  if (!tm) {
    return (
      <Panel>
        <PanelHeader icon={FileWarning} title="Risk register" />
        <div className="py-2 text-[14px] text-pewter">Loading risk register…</div>
      </Panel>
    );
  }
  const bl = tm.byLevel ?? {};
  const gradeLabel = ({ red: "Red", orange: "Orange", green: "Green" } as Record<string, string>)[tm.grade ?? "green"];
  const gradeColor = ({ red: BAD, orange: WARN, green: GOOD } as Record<string, string>)[tm.grade ?? "green"] ?? QUIET;
  const openRisks = (tm.risks ?? []).filter((r) => r.status !== "closed");
  const risks = selected?.startsWith("R-") ? (tm.risks ?? []).filter(r => r.id === selected) : rf === "overdue" ? openRisks.filter((r) => r.overdue) : rf ? openRisks.filter((r) => r.level === rf) : openRisks;
  const levelTotal = Math.max(1, (bl.Critical ?? 0) + (bl.High ?? 0) + (bl.Medium ?? 0) + (bl.Low ?? 0));
  const TILES: Tile[] = [
    { key: "Critical", label: "Critical", value: bl.Critical ?? 0, color: BAD, share: (bl.Critical ?? 0) / levelTotal },
    { key: "High", label: "High", value: bl.High ?? 0, color: WARN, share: (bl.High ?? 0) / levelTotal },
    { key: "Medium", label: "Medium", value: bl.Medium ?? 0, color: SERIES[4], share: (bl.Medium ?? 0) / levelTotal },
    { key: "Low", label: "Low", value: bl.Low ?? 0, color: "var(--ash)", share: (bl.Low ?? 0) / levelTotal },
    { key: "overdue", label: "Overdue", value: tm.overdue_review ?? 0, color: WARN, note: "review date passed" },
  ];
  const statusParts: Part[] = Object.entries(tm.byStatus ?? {}).sort((a, b) => b[1] - a[1]).map(([k, v], i) => ({ key: k, label: k, value: v, color: RSTATUS_COLOR[k] ?? SERIES[(i + 6) % SERIES.length]! }));
  const nextReviews = [...openRisks].filter((r) => r.review_by).sort((a, b) => a.review_by.localeCompare(b.review_by)).slice(0, 4);
  return (
    <div id="standing-risks" data-sensitive className="flex flex-col gap-6" style={{ scrollMarginTop: 180 }} {...sampledScope(tmSample)}>
      <Region name="standing-risks-glance" accent={gradeColor} icon={<Grid3x3 size={15} />} title="Standing risks at a glance" meta={(tm.total ?? 0) + " registered"}>
        {tmSample && <SampleMark sample={tmSample} />}
        <div className="grid gap-4 grid-cols-1 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)] items-stretch min-w-0">
          <div className="rounded-lg px-4 py-3 flex flex-col justify-center gap-1 min-w-0" style={{ background: "linear-gradient(140deg, " + tint(gradeColor, 20) + ", " + tint(gradeColor, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(gradeColor, 40) }}>
            <span className="text-[12.5px] font-semibold text-pewter">Grade</span>
            <span className="font-sans font-light text-[38px] leading-none" style={{ color: gradeColor }}>{gradeLabel ?? "–"}</span>
            <span className="text-[12px] text-ash">{tm.open ?? 0} open · {tm.overdue_review ?? 0} past review</span>
          </div>
          <ToneTiles name="risk-levels" tiles={TILES} active={rf} onPick={setRf} cols="grid-cols-2 sm:grid-cols-3 lg:grid-cols-5" />
        </div>
        <div className="grid gap-x-10 gap-y-6 grid-cols-1 lg:grid-cols-2 min-w-0">
          <RiskGrid risks={tm.risks ?? []} />
          <div className="flex flex-col gap-5 min-w-0">
            {statusParts.length > 0 && (
              <div className="flex flex-col gap-2 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">Every standing risk by where it stands</span>
                <SegmentBar name="risk-status" parts={statusParts} height={12} label={"Standing risks by status: " + statusParts.map((p) => p.value + " " + p.label).join(", ")} />
                <Legend parts={statusParts} />
              </div>
            )}
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">Next reviews due</span>
              {nextReviews.length === 0 ? <span className="text-[13px] text-ash">No review dates set.</span> : nextReviews.map((r) => (
                <div key={r.id} className="grid grid-cols-[86px_minmax(0,1fr)] items-baseline gap-x-3 text-[13px] min-w-0">
                  <span className="font-mono text-[12.5px]" style={{ color: r.overdue ? WARN : "var(--ash)" }}>{r.review_by}</span>
                  <span className="text-bone leading-snug break-words min-w-0"><span className="font-mono text-[12.5px] text-ash">{r.id}</span> {plainRegistryText(r.title)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Region>
      <Region name="standing-risks" accent={tmSample ? SERIES[1]! : WARN} icon={<FileWarning size={15} />} title={"Risk register — standing risks (" + (tm.open ?? 0) + ")"} meta={rf ? "showing " + (rf === "overdue" ? "overdue" : rf.toLowerCase()) + " only" : undefined}
        actions={tmSample ? <SampleMark sample={tmSample} compact /> : undefined}>
        {risks.length === 0 ? (
          <div className="py-2 text-[14px] text-pewter">{selected?.startsWith("R-") ? "Standing risk " + selected + " is not in the current register." : "No open risks in this view."}</div>
        ) : (
          <div className="flex flex-col">
          {risks.map((r) => (
            <div key={r.id} className="border-t border-line-1 first:border-t-0 py-3 pl-3" style={{ boxShadow: "inset 3px 0 0 " + (LEVEL_COLOR[r.level] ?? QUIET) }}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
                <Pill dim={LEVEL_DIM[r.level] ?? "neutral"}>{r.level} · {r.score}</Pill>
                <ScoreBar score={r.score} level={r.level} />
                <span className="font-mono text-[12.5px] text-ash shrink-0">{r.id}</span>
                <span className="basis-full sm:basis-auto sm:flex-1 min-w-0 break-words leading-snug text-[15px] font-semibold text-bone" title={plainRegistryText(r.title)}>{plainRegistryText(r.title)}</span>
                {r.overdue && <Pill dim="warn">overdue</Pill>}
                <span className="text-[12.5px] font-semibold text-pewter shrink-0">{r.owner || "—"}</span>
              </div>
              <div className="mt-1 text-[13.5px] leading-relaxed text-ash break-words" style={{ overflowWrap: "anywhere" }}>{plainRegistryText(r.threat)}</div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[12.5px] font-semibold text-pewter">
                <span>Likelihood {r.likelihood} of 5 · impact {r.impact} of 5</span>
                <span>Scope: {r.scope ?? "personal"}</span><span>Review: <span className="font-mono font-normal">{r.review_by || "unknown"}</span></span>
                {r.telos_ref && riskHref(r.telos_ref) ? <a className="text-ash underline decoration-slate underline-offset-4 hover:text-halo" href={riskHref(r.telos_ref)!}>Life risk {r.telos_ref}{lifeTitles[r.telos_ref] ? " · " + lifeTitles[r.telos_ref] : ""}</a> : <span>No life risk linked</span>}
              </div>
            </div>
          ))}
          </div>
        )}
      </Region>
    </div>
  );
}

// ── The findings dial: the last six weeks, today at twelve under the hand, the days turning
// counter-clockwise beneath it. One tick per day, as long as the findings first seen that day;
// the bright part is how many of them are still open. A flare dot marks a day that opened a
// critical or high finding that is still open. Every mark is read from the registry entries on this page. ──
const DIAL_DAYS = 42;
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function FindingsDial({ entries, open, critical, high }: { entries: Entry[]; open?: number; critical?: number; high?: number }) {
  // The week labels sit outside the ring at r 206 and run up to ~50 units past it, so on a phone
  // the dial is drawn at 78% of the column, which keeps them inside the 16 px side gutter.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Array.from({ length: DIAL_DAYS }, (_, i) => {
    const d = new Date(today); d.setDate(today.getDate() - i);
    return { back: i, key: dayKey(d), date: d, found: 0, stillOpen: 0, alarm: false };
  });
  const byKey = new Map(days.map((d) => [d.key, d]));
  for (const e of entries) {
    if (!e.first_seen) continue;
    const t = new Date(e.first_seen);
    if (Number.isNaN(t.getTime())) continue;
    const day = byKey.get(dayKey(t));
    if (!day) continue;
    day.found += 1;
    if (e.status === "open" || e.status === "in_progress") day.stillOpen += 1;
    if ((e.severity === "critical" || e.severity === "high") && (e.status === "open" || e.status === "in_progress")) day.alarm = true;
  }
  const max = Math.max(1, ...days.map((d) => d.found));
  const len = (n: number) => (n <= 0 ? 0 : 5 + 23 * Math.sqrt(n / max));
  const step = 360 / DIAL_DAYS;
  const found = days.reduce((a, d) => a + d.found, 0);
  const fmt = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return (
    <HaloDial hand className="w-[78%] sm:w-[88%] lg:w-full" label={`Findings over the last ${DIAL_DAYS} days, today at twelve: ${found} found, ${open ?? "unknown"} open now`}
      value={open ?? "—"} caption="open findings" sub={`${critical ?? 0} critical · ${high ?? 0} high`}>
      {days.map((d) => {
        const phi = -d.back * step;
        return (
          <g key={d.key}>
            <title>{`${fmt(d.date)}: ${d.found ? `${d.found} found · ${d.stillOpen} still open` : "nothing found"}`}</title>
            <Radial phi={phi} r0={132} r1={d.back % 7 === 0 ? 144 : 139} stroke="var(--halo)" width={d.back % 7 === 0 ? 2 : 1} opacity={d.back % 7 === 0 ? 0.9 : 0.34} />
            {d.found > 0 && <Radial phi={phi} r0={153} r1={153 + len(d.found)} stroke="var(--ash)" width={3} opacity={0.45} />}
            {d.stillOpen > 0 && <Radial phi={phi} r0={153} r1={153 + len(d.stillOpen)} stroke="var(--halo)" width={3} />}
            {d.alarm && (() => { const [x, y] = P(190, phi); return <circle cx={x} cy={y} r={3.2} fill="var(--flare)" />; })()}
          </g>
        );
      })}
      {days.filter((d) => d.back > 0 && d.back % 7 === 0).map((d) => (
        <DialLabel key={d.key} phi={-d.back * step} r={206} mono fill="var(--pewter)" weight={400}>{fmt(d.date)}</DialLabel>
      ))}
    </HaloDial>
  );
}

export default function AchillesPage() {
  const lifeRisks = useLifeRisks();
  const starts = useStarts();
  const [selectedRisk, setSelectedRisk] = useState<string | null>(null);
  const scrolledTo = useRef<string | null>(null);
  const { data: dataQ, isError: dataFailed, error: dataError } = useApi<Data>("/api/achilles", { refetchInterval: 60_000 });
  const data = dataQ ?? null; // a failed refetch keeps the last good data
  const [expanded, setExpanded] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [limit, setLimit] = useState<Record<string, number>>({});
  const tmQ = useApi<ThreatModelData>("/api/threatmodel", { refetchInterval: 60_000 });
  const threatModel: PrivateData<ThreatModelData> = tmQ.data ?? (tmQ.isError ? "unavailable" : null);
  const sample = sampleOf(data ?? null);
  // Links between sources read only the reader's own standing risks: a sample register never names their findings' life risks.
  const ownRisks = threatModel && threatModel !== "unavailable" ? own(threatModel)?.risks ?? [] : [];
  useEffect(() => {
    const selected = riskQuery(window.location.search);
    setSelectedRisk(selected);
    if (selected?.startsWith("ACH-")) setExpanded(selected);
  }, []);
  useEffect(() => {
    if (!selectedRisk || scrolledTo.current === selectedRisk) return;
    if (selectedRisk?.startsWith("R-") && threatModel && threatModel !== "unavailable") document.getElementById("standing-risks")?.scrollIntoView({ block: "start" });
    if (selectedRisk?.startsWith("ACH-") && data) document.getElementById("achilles-findings")?.scrollIntoView({ block: "start" });
    if ((selectedRisk.startsWith("R-") && threatModel && threatModel !== "unavailable") || (selectedRisk.startsWith("ACH-") && data)) scrolledTo.current = selectedRisk;
  }, [selectedRisk, threatModel, data]);

  const s = data?.stats;
  const isOpen = (e: Entry) => e.status === "open" || e.status === "in_progress";
  const FILTERS: Record<string, (e: Entry) => boolean> = {
    open_critical: (e) => isOpen(e) && e.severity === "critical",
    open_high: (e) => isOpen(e) && e.severity === "high",
    open: isOpen,
    remediated: (e) => e.status === "remediated",
    informational: (e) => e.status === "informational",
    total: () => true,
  };
  const total = Math.max(1, s?.total ?? 0);
  const TILES: Tile[] = [
    { key: "open_critical", label: "Open critical", value: s?.open_critical ?? null, color: BAD },
    { key: "open_high", label: "Open high", value: s?.open_high ?? null, color: WARN },
    // A sample's hero draws in cool accents: an invented registry never wears a warm, warning-adjacent tile (F67 wave 9).
    { key: "open", label: "Open total", value: s?.open ?? null, color: sample ? SERIES[4]! : SERIES[0] },
    { key: "remediated", label: "Remediated", value: s?.remediated ?? null, color: GOOD },
    { key: "informational", label: "Informational", value: s?.informational ?? null, color: sample ? SERIES[6]! : SERIES[3] },
    { key: "total", label: "All entries", value: s?.total ?? null, color: "var(--halo)" },
  ].map((t) => ({ ...t, share: t.value === null ? undefined : t.value / total }));
  const allEntries = data?.entries ?? [];
  const entries = selectedRisk ? allEntries.filter(e => e.id === selectedRisk || e.risk_ref === selectedRisk) : allEntries;
  const openEntries = entries.filter(isOpen).sort(bySeverity);
  const restEntries = entries.filter((e) => !isOpen(e)).sort(bySeverity);
  const sections = filter
    ? [{ key: "f-" + filter, title: TILES.find((t) => t.key === filter)?.label ?? "Filtered", icon: Shield, accent: SERIES[0], list: entries.filter(FILTERS[filter]).sort(bySeverity), empty: "No entries in this view." }]
    : [{ key: "open", title: "Open", icon: ShieldAlert, accent: WARN, list: openEntries, empty: "Nothing open — no known unaddressed weaknesses." },
       { key: "rest", title: "History & intel", icon: Shield, accent: GOOD, list: restEntries, empty: "No closed or informational entries yet." }];
  const now = data ? Date.parse(data.generated_at) || Date.now() : 0;
  /** Each sampled card's own small mark; the page's one setup action stands in the band at the top. */
  const mark = sample ? <SampleMark sample={sample} compact /> : undefined;
  const openSev = openSeverityCounts(allEntries);
  const overDay = allEntries.filter((e) => isOpen(e) && now - Date.parse(e.first_seen) > 86_400_000).length;

  return (
    <PageShell>
      <PageHeader
        icon={s && s.open_critical + s.open_high > 0 ? ShieldAlert : ShieldCheck}
        title="Achilles"
        subtitle="Vulnerability management — every known weakness, every finder, one lifecycle"
        actions={<span className="flex items-center gap-4 text-[13px] font-semibold text-ash"><a href="/risk" className="underline decoration-slate underline-offset-4 hover:text-halo">Risk</a><a href="/security" className="underline decoration-slate underline-offset-4 hover:text-halo">Security</a></span>}
      />
      {!data && (
        dataFailed ? (
          <FeedFailed feed="The Achilles registry" still="Nothing on this page reads without it; the findings and the audit draw once it answers."
            detail={plainError(dataError?.message) || undefined} />
        ) : (
          <p className="text-[14px] text-ash">Reading the registry…</p>
        )
      )}
      {sample && <div data-band="sample" className="flex min-w-0"><SampleMark sample={sample} /></div>}
      {notSetUp(data) && (
        <EmptyStateGuide
          section="Achilles"
          description={data?.reason ?? "Achilles keeps every known weakness in one registry, whichever finder filed it."}
          hideInterview
          daPromptExample="help me run my first security audit"
        />
      )}
      {data && !notSetUp(data) && (
      <div className="contents" {...sampledScope(sample)}>
        <div className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] items-center">
          {/* drawn once data is here: the dial reads today's date, which the static export must not freeze */}
          {data ? <FindingsDial entries={allEntries} open={s?.open} critical={s?.open_critical} high={s?.open_high} /> : <div aria-hidden className="hidden lg:block" />}
          <div className="flex flex-col gap-6 min-w-0">
            <ToneTiles name="registry" tiles={TILES} active={filter} onPick={setFilter} />
            <Lifecycle entries={allEntries} calm={!!sample} />
          </div>
        </div>

        <div data-band="open-now" className="grid gap-6 grid-cols-1 lg:grid-cols-3 items-stretch">
          <Region name="finders" accent={SERIES[6]} icon={<Radar size={15} />} title="Who found what is open" meta="open / filed in all" actions={mark}>
            <SevKey counts={openSev} />
            <SplitBars name="finders" rows={finderRows(allEntries)} heading="Open entries by finder, split by severity" allNote limit={9}
              empty={<QuietState tone="good" title="No finder has anything open" />} />
          </Region>
          <Region name="age" accent={sample ? SERIES[2]! : WARN} icon={<Hourglass size={15} />} title="How long it has been open" meta={overDay + " over a day"} actions={mark}>
            <SplitBars name="age" rows={ageRows(allEntries, now)} heading="Open entries by when they were first seen" keepEmpty
              empty={<QuietState tone="good" title="Nothing is waiting" body="Every entry is closed or intel only." />} />
            <AgeFacts entries={allEntries} now={now} />
            <LongestWaiting entries={allEntries} now={now} />
          </Region>
          <Region name="touches" accent={SERIES[3]} icon={<Crosshair size={15} />} title="What it touches" actions={mark}>
            <SplitBars name="touches" rows={touchRows(allEntries)} heading="Open entries by the system they name" limit={7}
              empty={<QuietState tone="good" title="Nothing open touches any system" />} />
            <FixSplit entries={allEntries} />
          </Region>
        </div>

        <div data-band="flow-audit" className="grid gap-6 grid-cols-1 lg:grid-cols-2 items-stretch">
          <Region name="week-flow" accent={SERIES[0]} icon={<Activity size={15} />} title="Found and closed, week by week" meta="last 12 weeks" actions={mark}>
            <WeekFlowChart weeks={weekFlow(allEntries, now, 12)} />
          </Region>
          {/* A sampled audit names its life risks from the life-risk sample, which is just as invented and agrees with it; the
              reader's own life risks never title a sample's ids. */}
          <AuditPanel data={data} sample={sample} lifeTitles={Object.fromEntries(((sample ? lifeRisks.sampled?.data.risks : lifeRisks.data?.risks) ?? []).map((r: { id: string; title: string }) => [r.id, r.title]))} />
        </div>
      </div>
      )}

      {data && !notSetUp(data) && (
      <>
        {selectedRisk && <div className="flex flex-wrap gap-4 text-[13px] font-semibold text-ash" data-sensitive><span>Linked view: <span className="font-mono text-hand">{selectedRisk}</span></span><button className="underline decoration-slate underline-offset-4 hover:text-halo" onClick={() => { setSelectedRisk(null); setFilter(null); window.history.replaceState(null, "", "/achilles"); }}>Show all findings and standing risks</button></div>}
        <div id="achilles-findings" data-sensitive className="flex flex-col gap-6" style={{ scrollMarginTop: 120 }} {...sampledScope(sample)}>
        {sections.map((sec) => {
          // A sampled list opens on a few rows, so a first install's page stays short; the rest is a click away (F67 wave 7).
          const cap = limit[sec.key] ?? (sample ? SAMPLE_PAGE : PAGE);
          const rows = sec.list.slice(0, cap);
          const more = sec.list.length - rows.length;
          const Icon = sec.icon;
          return (
          <Region key={sec.key} name={"findings-" + sec.key} accent={sec.accent} icon={<Icon size={15} />} title={sec.title} meta={more > 0 ? rows.length + " of " + sec.list.length : String(sec.list.length)} actions={mark}>
            {/* A sampled list draws two columns of rows at wide widths, so a row's title and date sit close instead of across a 1,300 px gap. */}
            <div className={sample && rows.length > 3 ? "grid grid-cols-1 xl:grid-cols-2 gap-x-8 items-start" : "flex flex-col"}>
            {sec.list.length === 0 && <QuietState tone={sec.key === "open" ? "good" : "quiet"} title={selectedRisk ? "No findings explicitly linked in this view." : sec.empty} />}
            {rows.map((e) => (
              <div key={e.id} className="group border-t border-line-1 first:border-t-0 py-3 pl-3 cursor-pointer transition-colors hover:bg-[color:var(--surface-1)]" style={{ boxShadow: "inset 3px 0 0 " + (isOpen(e) ? SEV_COLOR[e.severity as keyof typeof SEV_COLOR] ?? QUIET : tint(SEV_COLOR[e.severity as keyof typeof SEV_COLOR] ?? QUIET, 35)) }} onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 min-w-0">
                  <span className="font-mono text-[12.5px] text-ash shrink-0">{e.id}</span>
                  <Capsule color={SEV_COLOR[e.severity as keyof typeof SEV_COLOR] ?? QUIET}>{e.severity}</Capsule>
                  <Pill className="shrink-0" dim={STATUS_DIM[e.status] ?? "neutral"}>{e.status.replace("_", " ")}</Pill>
                  <Pill className="shrink-0" dim="neutral">{e.category}</Pill>
                  <span className="basis-full sm:basis-0 sm:flex-1 min-w-0 break-words leading-snug text-[15px] font-semibold text-bone group-hover:text-halo" title={plainRegistryText(e.title)}>{plainRegistryText(e.title)}</span>
                  {e.work_issue ? <span className="font-mono text-[12.5px] text-ash shrink-0">#{e.work_issue}</span> : null}
                  <span className="font-mono text-[12.5px] text-pewter shrink-0">{(e.closed_at ?? e.first_seen)?.slice(0, 10)}</span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 text-[12.5px] font-semibold text-ash" onClick={event => event.stopPropagation()}>
                  {/* A sampled finding is no one's to work or ask about: only the reader's own entries start a session (Pulse ISA F67). */}
                  {!sample && OPEN_STATUSES.has(e.status) && <StartSession kind="achilles" id={e.id} starts={starts.data?.launches} />}
                  {!sample && <AskButton target={{ kind: "achilles", id: e.id, label: plainRegistryText(e.title) }} className="w-6 h-6" />}
                  {/* The standing risk a finding feeds, in words: "named by its finder" or "linked by the risk map" (F67 wave 9: a bare
                      "mapped" beside the id left a first-time reader guessing at the relationship). */}
                  {e.risk_ref && riskHref(e.risk_ref) && (
                    <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
                      {e.risk_basis === "map"
                        ? <span data-testid="risk-mapped" className="text-[12px] font-semibold text-pewter" title="The risk map placed this finding; the finder did not name the risk">Linked by the risk map to</span>
                        : <span className="text-[12px] font-semibold text-pewter">Feeds standing risk</span>}
                      <a href={riskHref(e.risk_ref)!} className="font-mono font-normal underline decoration-slate underline-offset-4 hover:text-halo">{e.risk_ref}</a>
                    </span>
                  )}
                  {!sample && findingLifeRisks(e, lifeRisks.data?.risks ?? [], ownRisks).map(r => <a key={r.id} href={riskHref(r.id)!} className="underline decoration-slate underline-offset-4 hover:text-halo">→ {r.id} · {r.title}</a>)}
                  {!sample && lifeRisks.error && <span className="text-pewter">Life risk links unavailable</span>}
                </div>
                {expanded === e.id && (
                  <div className="mt-2.5 pl-3 border-l border-line-2 text-[13px] leading-relaxed text-ash flex flex-col gap-1">
                    <div>source: {e.source}{e.affected_match === false ? " (no stack match — informational)" : ""}{e.risk_ref ? " · risk: " + e.risk_ref + (e.risk_basis === "map" ? " (placed by the risk map)" : e.risk_basis === "finder" ? " (named by the finder)" : "") : ""}</div>
                    {e.cves.length > 0 && <div>CVEs: {e.cves.join(", ")}</div>}
                    {e.affected.length > 0 && <div>affected: {e.affected.map(plainRegistryText).join("; ")}</div>}
                    {e.evidence.length > 0 && (
                      <div className="flex gap-1.5 items-start text-bone">
                        <Info size={13} className="mt-1 shrink-0 text-pewter" />
                        <div className="min-w-0 break-words">{e.evidence.map((ev, i) => <div key={i}>{plainRegistryText(ev)}</div>)}</div>
                      </div>
                    )}
                    {e.links.map((l, i) => {
                      const v = linkView(l);
                      return v.href
                        ? <a key={i} href={v.href} target="_blank" rel="noreferrer" className="font-mono text-[12.5px] text-ash underline decoration-slate underline-offset-4 hover:text-halo break-all">{v.text}</a>
                        : <span key={i} className="text-[12.5px] text-pewter">{v.text}</span>;
                    })}
                  </div>
                )}
              </div>
            ))}
            {more > 0 && (
              <div className="pt-3 border-t border-line-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] font-semibold text-ash">
                <button className="underline decoration-slate underline-offset-4 hover:text-halo" onClick={() => setLimit({ ...limit, [sec.key]: cap + PAGE * 4 })}>Show {Math.min(more, PAGE * 4)} more</button>
                <button className="underline decoration-slate underline-offset-4 hover:text-halo" onClick={() => setLimit({ ...limit, [sec.key]: sec.list.length })}>Show all {sec.list.length}</button>
                <span className="font-mono font-normal text-pewter">{more} not shown</span>
              </div>
            )}
            </div>
          </Region>
          );
        })}
        </div>
        {/* The register's footers name their life risk in words: a sampled register from the life-risk sample, which is as
            invented as it is; the reader's own register from the reader's own life risks (F67 wave 9). */}
        <RiskRegisterSection tm={threatModel} selected={selectedRisk} lifeTitles={Object.fromEntries((((threatModel && threatModel !== "unavailable" && sampleOf(threatModel)) ? lifeRisks.sampled?.data.risks : lifeRisks.data?.risks) ?? []).map((r: { id: string; title: string }) => [r.id, r.title]))} />
        <div className="contents" {...sampledScope(lifeRisks.sampled)}>
          <TelosRiskRegister framed securityOnly sourceState={lifeRisks} readyToScroll={!!data && threatModel !== null} includeRiskIds={achillesLifeRiskIds(lifeRisks.data?.risks ?? [], ownRisks)} />
        </div>

      </>
      )}

      <div className="text-[12.5px] text-pewter leading-snug">
        A read-only view of the Achilles registry. Entries change only through the Achilles tool, which checks every write. Concrete findings sit above; the standing risks of the threat model link to them by their risk reference.
      </div>
    </PageShell>
  );
}
