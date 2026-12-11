"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/lib/api";
import { MessageCircleQuestionMark, ChevronRight, ChevronDown } from "lucide-react";
import { PageShell, PageHeader, Panel, Pill, Gauge, TickRule, dimColor } from "@/components/ui/chrome";
import { useLifeRisks } from "@/components/TelosRiskRegister";
import { riskHref } from "@/lib/telos-risks";
import { fmtClock, fmtDateTime } from "@/lib/time";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark from "@/components/SampleMark";
import SampleChip from "@/components/SampleChip";
import { notSetUp, sampleOf } from "@/lib/samples";
import { FeedFailed, plainError } from "@/app/today/sections";
import { SERIES } from "@/lib/halo-series";
import { BAD, GOOD, QUIET, Region, SegmentBar, Legend, Donut, BarRow, QuietState, WARN, fmt } from "@/app/atlas/atlasMarks";
import { ToneTiles } from "@/app/achilles/AchillesViews";
import { CadenceColumns, DomainBars, QuestionDial, VERDICT_COLOR, cadenceRows, freshnessParts, type DialQ } from "./SocratesViews";
import { AccentLine, accentStyle, cleanForReader } from "@/app/review/ReviewViews";
import { Radar, Clock, Route, ListChecks, EyeOff } from "lucide-react";
import { countWord } from "@/lib/count-words";

// Socrates — the standing-question ledger, worn by Pulse.
// Read-only over the redacted snapshot; mutations via `bun LIFEOS/SOCRATES/Socrates.ts`.
//
// 2026-09-06 redesign:
// the question list IS the page. One line says when the last check ran and,
// when it is late, why. Domains are a filter strip, findings ride their own
// question's row as a routed chip, and unanswerable questions fold
// to one line. Three-valued by doctrine: unknown renders as loudly as fail.

interface Q {
  id: string; domain: string; text: string; ideal: string; status: string; severity: string;
  cadence: string; verifier: string; answerer: string | null; experiential: boolean;
  node_type: string | null; provenance: string; telos_ref: string | null;
  accounted_for: number | null; ruled_out: string[];
}
interface A { question_id: string; instance_key: string; ts: string; verdict: string; value: string | null; evidence: string | null; computed_from: string; closer_version: string }
interface F { question_id: string; instance_key: string; first_seen: string; last_seen: string; seen_count: number; last_verdict: string; last_value: string | null; routed?: { achilles_id: string; work_issue?: number | null; routed_at: string } }
interface Data {
  /** false before the first check has written a snapshot: a set-up state with a plain-words reason, never an alarm. */
  configured?: false; reason?: string;
  generated_at: string; stale: boolean; age_minutes: number; stale_reason: string | null;
  domains: Array<{ domain: string; pass: number; fail: number; unknown: number; unanswerable: number }>;
  questions: Q[]; answers: A[]; findings: F[];
}

type Dim = "ok" | "warn" | "err" | "blue" | "neutral";
type Verdict = "fail" | "unknown" | "pass";
const VERDICT_DIM: Record<Verdict, Dim> = { fail: "err", unknown: "warn", pass: "ok" };
const VERDICT_ORDER: Record<Verdict, number> = { fail: 0, unknown: 1, pass: 2 };
const SEVERITY_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const CADENCE_MS: Record<string, number> = { hourly: 3600_000, daily: 86400_000, weekly: 7 * 86400_000, monthly: 30 * 86400_000 };

function ago(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = ms / 3600_000;
  if (h < 48) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : fmtClock(d);
}

interface Row { q: Q; verdict: Verdict; instances: number; unknowns: number; lastTs: string | null; late: boolean; findings: F[]; /** share of its cadence since the last answer; null when never answered */ used: number | null }

function buildRows(data: Data, now: number): Row[] {
  const byQ = new Map<string, A[]>();
  for (const a of data.answers) byQ.set(a.question_id, [...(byQ.get(a.question_id) ?? []), a]);
  const byF = new Map<string, F[]>();
  for (const f of data.findings) byF.set(f.question_id, [...(byF.get(f.question_id) ?? []), f]);
  return data.questions
    .filter((q) => q.status === "active")
    .map((q) => {
      const rows = byQ.get(q.id) ?? [];
      const unknowns = rows.filter((r) => r.verdict === "unknown").length;
      const verdict: Verdict = rows.length === 0 ? "unknown" : rows.some((r) => r.verdict === "fail") ? "fail" : unknowns > 0 ? "unknown" : "pass";
      const lastTs = rows.reduce<string | null>((m, r) => (m === null || r.ts > m ? r.ts : m), null);
      const cadenceMs = CADENCE_MS[q.cadence] ?? 86400_000;
      const late = lastTs === null || now - Date.parse(lastTs) > 2 * cadenceMs;
      const used = lastTs === null ? null : Math.max(0, now - Date.parse(lastTs)) / cadenceMs;
      return { q, verdict, instances: rows.length, unknowns, lastTs, late, findings: byF.get(q.id) ?? [], used };
    })
    .sort((a, b) =>
      VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict]
      || (SEVERITY_ORDER[a.q.severity] ?? 9) - (SEVERITY_ORDER[b.q.severity] ?? 9)
      || a.q.id.localeCompare(b.q.id));
}

const rowStyle = { borderTop: "1px solid var(--line-1)", padding: "9px 0" } as const;
const mono = { fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)", flex: "none" } as const;
const muted = { fontSize: 12.5, fontWeight: 600, color: "var(--pewter)", flex: "none", whiteSpace: "nowrap" } as const;

/** A filter is a text tab: a bead in its verdict colour, the word, a mono count; the applied one is chartreuse, underlined. */
function FilterChip({ label, count, dim, active, onClick }: { label: string; count: number; dim: Dim; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      data-filter={label}
      aria-pressed={active}
      onClick={onClick}
      className={`flex items-center gap-1.5 pt-1 pb-1.5 -mb-px border-b-2 cursor-pointer transition-colors whitespace-nowrap ${active ? "text-hand text-[14px] font-bold border-[color:var(--hand)]" : "text-ash text-[13.5px] font-semibold border-transparent hover:text-halo"}`}
    >
      <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: dim === "neutral" || dim === "blue" ? "var(--pewter)" : dimColor(dim) }} />
      {label}
      <span className="font-mono text-[12px] font-normal" style={{ color: active ? "var(--hand)" : dim === "err" && count > 0 ? "var(--flare)" : "var(--pewter)" }}>{count}</span>
    </button>
  );
}

export default function SocratesPage() {
  const { data: lifeRisks, error: riskError } = useLifeRisks();
  const [selectedQuestion, setSelectedQuestion] = useState<string | null>(null);
  const scrolledTo = useRef<string | null>(null);
  // The snapshot is written hourly; five minutes is the fastest this page needs to ask (ISC-57).
  const socrates = useApi<Data>("/api/socrates", { refetchInterval: 300_000 });
  // Register text is shown without developer marks (backticks, file extensions, home paths); ids and verdicts stay as sent.
  const data = useMemo(() => (socrates.data ? cleanForReader(socrates.data) : null), [socrates.data]);
  // Standing questions never checked arrive as the shipped sample, drawn whole under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(socrates.data);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [verdictFilter, setVerdictFilter] = useState<Verdict | null>(null);
  const [domainFilter, setDomainFilter] = useState<string | null>(null);
  const [showUnanswerable, setShowUnanswerable] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // The age clock restarts on every successful read.
  useEffect(() => { if (socrates.dataUpdatedAt) setNow(Date.now()); }, [socrates.dataUpdatedAt]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("question");
    if (id && /^SOC-\d{4}$/.test(id)) { setSelectedQuestion(id); setExpanded(id); setShowUnanswerable(true); }
  }, []);
  useEffect(() => {
    if (data && selectedQuestion && scrolledTo.current !== selectedQuestion) {
      document.querySelector(`[data-row="${selectedQuestion}"]`)?.scrollIntoView({ block: "center" });
      scrolledTo.current = selectedQuestion;
    }
  }, [data, selectedQuestion]);

  const rows = useMemo(() => (data ? buildRows(data, now) : []), [data, now]);
  const unanswerable = useMemo(() => (data?.questions ?? []).filter((q) => q.status === "unanswerable"), [data]);
  const counts = useMemo(() => ({
    fail: rows.filter((r) => r.verdict === "fail").length,
    unknown: rows.filter((r) => r.verdict === "unknown").length,
    pass: rows.filter((r) => r.verdict === "pass").length,
    routed: rows.reduce((n, r) => n + r.findings.filter((f) => f.routed).length, 0),
  }), [rows]);
  const domainCounts = useMemo(() => {
    const m = new Map<string, { total: number; fail: number }>();
    for (const r of rows) {
      const d = m.get(r.q.domain) ?? { total: 0, fail: 0 };
      d.total++; if (r.verdict === "fail") d.fail++;
      m.set(r.q.domain, d);
    }
    return [...m.entries()].sort((a, b) => b[1].fail - a[1].fail || a[0].localeCompare(b[0]));
  }, [rows]);
  const shown = rows.filter((r) => selectedQuestion ? r.q.id === selectedQuestion : (!verdictFilter || r.verdict === verdictFilter) && (!domainFilter || r.q.domain === domainFilter));
  const selectedRecord = data?.questions.find(q => q.id === selectedQuestion);
  const riskLinks = (question: Q) => (lifeRisks?.risks ?? []).filter(r => r.id === question.telos_ref || r.links.some(l => l.kind === "socrates" && l.ref === question.id));
  const riskBacklinks = (question: Q) => <div data-sensitive className="flex flex-wrap gap-x-3 gap-y-1 text-[12.5px] font-semibold mt-1.5">{riskLinks(question).map(r => <a key={r.id} href={riskHref(r.id) ?? "/telos"} onClick={e => e.stopPropagation()} className="underline underline-offset-4" style={{ color: "var(--ash)", textDecorationColor: "var(--slate)", padding: "6px 0" }}>{r.id}: {r.title}</a>)}</div>;

  const stale = !!data?.stale;
  const lastCheck = data?.generated_at ? clock(data.generated_at) : "—";
  const ageText = data && data.age_minutes >= 0 ? ago(data.age_minutes * 60_000) : "never";

  const subtitle = "Standing questions about your life and systems, asked on a schedule and answered pass / fail / unknown.";
  // Each card of a sampled page says Sample in its own header; the header's mark carries the one action (Pulse ISA F67).
  const chip = sample ? <SampleChip /> : undefined;
  if (!data || notSetUp(data)) {
    return (
      <PageShell>
        <PageHeader icon={MessageCircleQuestionMark} title="Socrates" subtitle={subtitle} />
        {data && notSetUp(data) ? (
          <EmptyStateGuide
            section="Socrates"
            description={data.reason ?? "Socrates asks the standing questions you write on a schedule and records pass, fail or unknown."}
            userDir="SOCRATES"
            hideInterview
            daPromptExample="help me write my first standing questions for Socrates"
          />
        ) : socrates.isError ? (
          <FeedFailed feed="The Socrates snapshot" still="Nothing on this page reads without it; the questions and their answers draw once it answers."
            detail={plainError(socrates.error?.message) || undefined} />
        ) : (
          <p className="text-[14px] text-ash">Reading the standing questions…</p>
        )}
      </PageShell>
    );
  }

  return (
    <PageShell>
      {/* A sampled ledger draws inside the calm-sample scope (data-sampled): its fail and unknown tones read as calm accents. */}
      <div className="contents" data-sampled={sample ? "true" : undefined}>
      <PageHeader
        icon={MessageCircleQuestionMark}
        title="Socrates"
        subtitle={subtitle}
        actions={sample ? <SampleMark sample={sample} /> : undefined}
      />

      {/* The answer first: every standing question on one dial, coloured by its answer, beside the counts that filter the list. */}
      <div data-band="socrates-top" className="grid gap-x-12 gap-y-6 grid-cols-1 lg:grid-cols-[minmax(0,500px)_minmax(0,1fr)] items-center min-w-0">
        <QuestionDial passing={counts.pass} active={rows.length}
          qs={[...rows.map((r): DialQ => ({ id: r.q.id, domain: r.q.domain, text: r.q.text, severity: r.q.severity, verdict: r.verdict, late: r.late })),
            ...unanswerable.map((q): DialQ => ({ id: q.id, domain: q.domain, text: q.text, severity: q.severity, verdict: "unanswerable", late: false }))]} />
        <div className="flex flex-col gap-4 min-w-0">
          {sample && (
            <p data-sample-note className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-ash leading-snug">
              <SampleChip />
              <span>Invented questions and answers, to show how Socrates reports; none of these verdicts are about you.</span>
            </p>
          )}
          <ToneTiles name="verdicts" cols="grid-cols-2 xl:grid-cols-4" active={verdictFilter ?? (showUnanswerable ? "unanswerable" : null)}
            onPick={(k) => {
              if (k === "unanswerable") { setShowUnanswerable(true); setVerdictFilter(null); return; }
              if (k === null && !verdictFilter) { setShowUnanswerable(false); return; }
              setVerdictFilter(k as Verdict | null);
            }}
            tiles={[
              { key: "fail", label: "Failing", value: counts.fail, color: BAD, share: rows.length ? counts.fail / rows.length : 0, note: counts.routed + " routed to a finding" },
              { key: "unknown", label: "Unknown", value: counts.unknown, color: WARN, share: rows.length ? counts.unknown / rows.length : 0, note: "as loud as a fail" },
              { key: "pass", label: "Passing", value: counts.pass, color: GOOD, share: rows.length ? counts.pass / rows.length : 0, note: "of " + rows.length + " checked" },
              { key: "unanswerable", label: "No answerer yet", value: unanswerable.length, color: QUIET, share: (rows.length + unanswerable.length) ? unanswerable.length / (rows.length + unanswerable.length) : 0, note: "named blind spots" },
            ]} />
          <TickRule total={rows.length} lit={counts.pass} bad={counts.fail} label={`${counts.pass} of ${rows.length} passing, ${counts.fail} failing`} className="mb-0" />
          {/* One line of tick health. Red and explained when late; never softened. */}
          <div
            data-tick-health={stale ? "stale" : "fresh"}
            className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-[13.5px] font-semibold"
            style={{ color: stale ? "var(--flare)" : "var(--ash)", ...(stale ? { borderLeft: "2px solid var(--flare)", paddingLeft: 10 } : {}) }}
          >
            <span className={stale ? "halo-alarm" : undefined} style={{ width: 7, height: 7, borderRadius: 999, background: stale ? "var(--flare)" : "var(--ok)", flex: "none" }} />
            <span>
              Last check <strong className="font-mono font-normal text-halo">{lastCheck}</strong> · {ageText} · expected hourly
            </span>
            {stale && (
              <span>
                — {data?.stale_reason ?? "the hourly check has not written since then; everything below is last-known, not current."}
              </span>
            )}
            <span className="ml-auto font-mono font-normal text-[12.5px] text-pewter">
              {counts.fail} failing · {counts.unknown} unknown · {counts.pass} passing · {unanswerable.length} unanswerable · {counts.routed} routed
            </span>
          </div>
        </div>
      </div>

      {/* The domains, how fresh the answers are, and where the findings went. */}
      {/* By domain and the findings side by side, each about as tall as the other; the freshness card spans the row below
          with its two halves side by side, so no card in the band stands a third empty. */}
      <div data-band="socrates-overview" className="grid gap-6 grid-cols-1 lg:grid-cols-2 min-w-0">
        <Region name="domains" accent={SERIES[1]!} icon={<Radar size={15} />} title="By domain" meta={countWord(data.domains.length, "domain")} actions={chip}>
          <DomainBars domains={data.domains} active={domainFilter} onPick={setDomainFilter} />
          <Legend parts={[{ key: "fail", label: "fail", value: counts.fail, color: BAD }, { key: "unknown", label: "unknown", value: counts.unknown, color: WARN }, { key: "pass", label: "pass", value: counts.pass, color: GOOD }, { key: "un", label: "no answerer", value: unanswerable.length, color: QUIET }]} />
        </Region>
        <Region name="findings" accent={counts.fail ? BAD : GOOD} icon={<Route size={15} />} title="Findings and where they went" meta={data.findings.length + " open"} actions={chip}>
          {data.findings.length === 0
            ? <QuietState tone="good" title="No open findings" body="A failing answer opens a finding and routes it to Achilles; none is open now." />
            : (() => {
              const routed = data.findings.filter((f) => f.routed).length;
              const parts = [{ key: "routed", label: "sent to the findings tracker", value: routed, color: SERIES[1]! }, { key: "unrouted", label: "not routed yet", value: data.findings.length - routed, color: WARN }];
              const sev = ["critical", "high", "medium", "low"].map((s, i) => ({ s, n: rows.filter((r) => r.verdict === "fail" && r.q.severity === s).length, c: [BAD, WARN, SERIES[4]!, SERIES[1]!][i]! })).filter((x) => x.n > 0);
              const maxS = Math.max(1, ...sev.map((x) => x.n));
              return (
                <>
                  {/* the ring and its legend sit centred across the card, not in its upper-left corner */}
                  <div data-findings-ring className="flex flex-wrap items-center justify-center gap-x-10 gap-y-4 min-w-0 py-1">
                    <Donut parts={parts} name="findings" size={128} centre={fmt(data.findings.length)} sub={data.findings.length === 1 ? "finding" : "findings"} label={parts.map((p) => p.label + " " + p.value).join(", ")} />
                    <Legend parts={parts} className="flex-col !items-start" />
                  </div>
                  {sev.length > 0 && (
                    <div className="flex flex-col min-w-0">
                      <span className="text-[12.5px] font-semibold text-pewter mb-1">Failing questions by severity</span>
                      {sev.map((x) => <BarRow key={x.s} label={x.s} value={x.n} max={maxS} color={x.c} />)}
                    </div>
                  )}
                </>
              );
            })()}
        </Region>
        <Region name="freshness" accent={rows.some((r) => r.late) ? WARN : GOOD} icon={<Clock size={15} />} title="How fresh the answers are" meta={(() => { const l = rows.filter((r) => r.late).length; return l ? l + " overdue" : "all on time"; })()} className="lg:col-span-2" actions={chip}>
          {/* Wide enough for two columns: the cadences on the left, the time since each answer on the right. */}
          <div className="grid gap-x-10 gap-y-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] items-start min-w-0">
          <CadenceColumns rows={cadenceRows(rows.map((r) => ({ cadence: r.q.cadence, late: r.late })))} />
          <div className="flex flex-col gap-4 min-w-0">
          {(() => { const fp = freshnessParts(rows); return (
            <div className="flex flex-col gap-2 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">Time since each answer, against its own cadence</span>
              <SegmentBar parts={fp} name="freshness" label={fp.map((p) => p.label + " " + p.value).join(", ")} />
              <Legend parts={fp.filter((p) => p.value > 0)} />
            </div>
          ); })()}
          {(() => {
            const oldest = [...rows].filter((r) => r.used !== null).sort((a, b) => (b.used ?? 0) - (a.used ?? 0)).slice(0, 3);
            if (oldest.length === 0) return null;
            return (
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">Longest since an answer</span>
                {oldest.map((r) => (
                  <div key={r.q.id} className={(sample ? "grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-[auto_minmax(0,1fr)_auto]") + " grid items-baseline gap-x-2 text-[13px] min-w-0"}>
                    {!sample && <span className="font-mono text-[12px] text-pewter">{r.q.id}</span>}
                    <span className="text-bone min-w-0 [overflow-wrap:anywhere]" title={r.q.text}>{r.q.text}</span>
                    <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: r.late ? WARN : "var(--ash)" }}>{r.lastTs ? ago(now - Date.parse(r.lastTs)) : "never"} · {r.q.cadence}</span>
                  </div>
                ))}
              </div>
            );
          })()}
          </div>
          </div>
        </Region>
      </div>

      {/* Filters: verdict first (the thing you act on), then domain. */}
      <div data-filters className="flex flex-wrap items-end gap-x-5 gap-y-1 border-b border-line-1 min-w-0">
        {(["fail", "unknown", "pass"] as Verdict[]).map((v) => (
          <FilterChip key={v} label={v} count={counts[v]} dim={VERDICT_DIM[v]} active={verdictFilter === v} onClick={() => setVerdictFilter(verdictFilter === v ? null : v)} />
        ))}
        <span aria-hidden className="self-center w-px h-[18px] bg-[color:var(--line-2)] mx-1" />
        {domainCounts.map(([d, c]) => (
          <FilterChip key={d} label={d} count={c.fail > 0 ? c.fail : c.total} dim={c.fail > 0 ? "err" : "neutral"} active={domainFilter === d} onClick={() => setDomainFilter(domainFilter === d ? null : d)} />
        ))}
      </div>

      {/* The questions. Fail → unknown → pass, critical first inside each. */}
      {selectedQuestion && <div style={{ marginBottom: 12 }}><button type="button" className="underline underline-offset-4 text-[14px] font-semibold text-ash hover:text-halo" onClick={() => { setSelectedQuestion(null); window.history.replaceState(null, "", "/socrates"); }}>Show all questions</button>{data && !data.questions.some(q => q.id === selectedQuestion) && <p role="status">Question {selectedQuestion} is not in the current ledger.</p>}</div>}
      {riskError && <p role="status" className="text-[12.5px] font-semibold text-warn mb-3">Life-risk connections are unavailable.</p>}
      {selectedRecord && selectedRecord.status !== "active" && selectedRecord.status !== "unanswerable" && <Panel><div data-sensitive data-row={selectedRecord.id} style={rowStyle}><p>{selectedRecord.id}: {selectedRecord.text}</p><p role="status">This question is {selectedRecord.status} and is not actively checked.</p>{riskBacklinks(selectedRecord)}</div></Panel>}
      <Region name="questions" className="sq-questions" accent={verdictFilter ? VERDICT_COLOR[verdictFilter] : SERIES[0]!} icon={<ListChecks size={15} />} title="Standing questions" meta={shown.length === rows.length ? rows.length + " checked" : shown.length + " of " + rows.length + " shown"} actions={chip}>
        <div className="min-w-0">
        {shown.length === 0 && <QuietState title="No questions match that filter" body="Clear the verdict or domain filter above to see every question." />}
        {shown.map((r) => {
          const q = r.q;
          const open = expanded === q.id;
          const latest = (data?.answers ?? []).filter((a) => a.question_id === q.id);
          return (
            <div key={q.id} data-row={q.id} data-verdict={r.verdict} style={{ ...rowStyle, cursor: "pointer", borderLeft: "3px solid " + VERDICT_COLOR[r.verdict], paddingLeft: 10, background: r.verdict === "pass" ? undefined : "linear-gradient(90deg, color-mix(in srgb, " + VERDICT_COLOR[r.verdict] + " 7%, transparent), transparent 40%)" }} onClick={() => setExpanded(open ? null : q.id)}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", fontSize: 14.5, fontWeight: 600, color: "var(--bone)" }}>
                <Pill className="w-[64px] shrink-0" dim={VERDICT_DIM[r.verdict]}>{r.verdict}{r.unknowns > 0 && r.verdict !== "unknown" ? ` +${r.unknowns}?` : ""}</Pill>
                {/* a sample's question ids are invented tokens with nothing behind them; the reader's own keep theirs */}
                {!sample && <span style={mono}>{q.id}</span>}
                <span style={{ flex: "1 1 260px", minWidth: 0, color: r.verdict === "fail" ? "var(--halo)" : undefined, fontWeight: r.verdict === "fail" ? 700 : 600 }}>{q.text}</span>
                {r.findings.map((f, i) => f.routed
                  ? <span key={i} data-routed className="inline-flex items-center text-[12.5px] font-semibold whitespace-nowrap leading-tight text-ash" title={`open since ${f.first_seen.slice(0, 10)} · ${f.seen_count} ticks`}>→ {sample ? "sent to the findings tracker" : <>finding {f.routed.achilles_id}{f.routed.work_issue ? ` · card #${f.routed.work_issue}` : ""}</>}</span>
                  : <Pill key={i} dim="neutral" title={`open since ${f.first_seen.slice(0, 10)} · ${f.seen_count} ticks`}>unrouted</Pill>)}
                {r.instances > 1 && <span style={muted}>{r.instances} instances</span>}
                <span style={{ ...muted, color: r.late ? "var(--warn)" : "var(--pewter)" }} title={r.lastTs ? fmtDateTime(r.lastTs) : "never answered"}>
                  {r.lastTs ? `answered ${ago(now - Date.parse(r.lastTs))}` : "never answered"} · {q.cadence}{r.late ? " · late" : ""}
                </span>
              </div>
              {riskBacklinks(q)}
              {open && (
                <div style={{ marginTop: 10, marginLeft: 76, paddingLeft: 12, borderLeft: "1px solid var(--line-2)", fontSize: 13, color: "var(--ash)", display: "flex", flexDirection: "column", gap: 5 }}>
                  <div style={{ color: "var(--bone)" }}>ideal: {q.ideal}</div>
                  <div style={{ color: "var(--pewter)", fontWeight: 600, fontSize: 12.5 }}>{q.domain} · severity {q.severity} · via {q.answerer} · {q.verifier}{q.telos_ref ? ` · ${q.telos_ref}` : ""}</div>
                  {latest.slice(0, 12).map((a, i) => (
                    <div key={i} style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 10px" }}>
                      <Pill dim={VERDICT_DIM[(a.verdict as Verdict)] ?? "neutral"}>{a.verdict}</Pill>
                      <span style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)" }}>{a.instance_key || "—"}</span>
                      <span style={{ flex: "1 1 240px", minWidth: 0, color: "var(--bone)" }}>{a.value != null ? `${a.value} · ` : ""}{a.evidence}</span>
                      <span style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)", whiteSpace: "nowrap" }}>{ago(now - Date.parse(a.ts))}</span>
                    </div>
                  ))}
                  {latest.length > 12 && <div style={{ color: "var(--pewter)" }}>… {latest.length - 12} more instances</div>}
                  {latest[0] && (() => { try { const cf = JSON.parse(latest[0].computed_from); return (
                    <div style={{ color: "var(--pewter)", fontSize: 12.5 }}>computed from: {cf.touched.join(", ") || "nothing"}{cf.untouched?.length ? ` · NOT consulted: ${cf.untouched.join(", ")}` : ""}</div>
                  ); } catch { return null; } })()}
                </div>
              )}
            </div>
          );
        })}
        </div>
      </Region>

      {/* Named blind spots, folded. One line says how many; the rows are one click away. */}
      <Panel className="sq-unanswerable relative overflow-hidden" variant="crystal" style={accentStyle(SERIES[6]!)}>
        <AccentLine color={SERIES[6]!} />
        <button
          type="button"
          data-unanswerable-toggle
          aria-expanded={showUnanswerable}
          onClick={() => setShowUnanswerable(!showUnanswerable)}
          style={{ width: "100%", textAlign: "left", background: "transparent", border: 0, color: "var(--ash)", cursor: "pointer", padding: "8px 0", fontSize: 14, fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}
        >
          {showUnanswerable ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <EyeOff size={14} style={{ color: SERIES[6] }} />
          <span><strong className="font-mono font-normal text-halo">{unanswerable.length}</strong> questions have no answerer yet — named blind spots, never closed by agents</span>
        </button>
        {showUnanswerable && unanswerable.filter(q => !selectedQuestion || q.id === selectedQuestion).map((q) => (
          <div key={q.id} data-row={q.id} data-verdict="unanswerable" style={rowStyle}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", fontSize: 14.5, fontWeight: 600, color: "var(--bone)" }}>
              <Pill className="shrink-0" dim="neutral">unanswerable</Pill>
              {!sample && <span style={mono}>{q.id}</span>}
              <span style={{ flex: "1 1 260px", minWidth: 0 }}>{q.text}</span>
              <Pill dim="neutral">{q.domain}</Pill>
              {q.experiential && <Pill dim="neutral">experiential</Pill>}
            </div>
            {riskBacklinks(q)}
            {q.ruled_out.length > 0 && <div style={{ marginTop: 6, fontSize: 12.5, fontWeight: 600, color: "var(--pewter)" }}>ruled out: {q.ruled_out.join(" · ")}</div>}
          </div>
        ))}
      </Panel>

      <div className="text-[12.5px] font-semibold text-pewter leading-relaxed">
        The questions are written in the Socrates questions folder of your own tree, and the answers are kept in Socrates' local state. This page only reads them: questions are added, changed and retired with the Socrates tool, and the Socrates system document holds the design.
      </div>
      </div>
    </PageShell>
  );
}
