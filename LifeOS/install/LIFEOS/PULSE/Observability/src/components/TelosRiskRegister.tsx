"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/lib/api";
import { FileWarning } from "lucide-react";
import { Panel, PanelHeader, Pill } from "@/components/ui/chrome";
import { achillesLifeRiskIds, parseLifeRiskData, riskHref, riskQuery, selectRisks, type LifeRiskData } from "@/lib/telos-risks";
import { own, sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { Legend, Region, SegmentBar, BAD, GOOD, QUIET, WARN, tint, type Part } from "@/app/atlas/atlasMarks";
import { plainRegistryText, refLabel } from "@/lib/plain-text";

const COVER = ["prevent", "detect", "respond"] as const;
const STATE_COLOR: Record<string, string> = { have: GOOD, partial: WARN, none: BAD, unknown: QUIET };
const STATE_WORD: Record<string, string> = { have: "in place", partial: "partial", none: "none", unknown: "unknown" };
const scoreColor = (score: number) => (score >= 15 ? BAD : score >= 10 ? WARN : QUIET);

/** How many of the risks have each kind of cover in place, partly, not at all, or unknown. Pure. */
export function coverageParts(risks: ReadonlyArray<Partial<Record<(typeof COVER)[number], { state?: string } | undefined>>>, key: (typeof COVER)[number]): Part[] {
  const n: Record<string, number> = { have: 0, partial: 0, none: 0, unknown: 0 };
  for (const r of risks) { const s = r[key]?.state ?? "unknown"; n[s in n ? s : "unknown"]!++; }
  return (["have", "partial", "none", "unknown"] as const).map((s) => ({ key: s, label: STATE_WORD[s]!, value: n[s]!, color: STATE_COLOR[s]! })).filter((p) => p.value > 0);
}

/** The three kinds of cover across the risks shown, each one bar, with one shared key. */
function CoverageSummary({ risks }: { risks: Parameters<typeof coverageParts>[0] }) {
  if (risks.length === 0) return null;
  const all = (["have", "partial", "none", "unknown"] as const).map((s) => ({ key: s, label: STATE_WORD[s]!, value: COVER.reduce((n, k) => n + risks.filter((r) => (r[k]?.state ?? "unknown") === s).length, 0), color: STATE_COLOR[s]! })).filter((p) => p.value > 0);
  return (
    <div data-coverage-summary className="grid gap-x-8 gap-y-3 grid-cols-1 md:grid-cols-[repeat(3,minmax(0,1fr))_auto] items-end mb-5 min-w-0">
      {COVER.map((k) => {
        const parts = coverageParts(risks, k);
        return (
          <div key={k} className="flex flex-col gap-1.5 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">{k.charAt(0).toUpperCase() + k.slice(1)} · {parts.find((p) => p.key === "have")?.value ?? 0} of {risks.length} in place</span>
            <SegmentBar name={"cover-" + k} parts={parts} height={10} label={k + ": " + parts.map((p) => p.value + " " + p.label).join(", ")} />
          </div>
        );
      })}
      <Legend parts={all} className="md:justify-end" />
    </div>
  );
}

function StatePill({ state }: { state: string }) {
  const c = STATE_COLOR[state] ?? QUIET;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]" style={{ color: c, backgroundColor: tint(c, 14), boxShadow: "inset 0 0 0 1px " + tint(c, 30) }}>{STATE_WORD[state] ?? state}</span>
  );
}

/** The life risks a page reads: `data` is the reader's own register only; `sampled` is the shipped sample and its tag. */
export interface LifeRisksState {
  data: LifeRiskData | null;
  error: boolean;
  /** Set only while the reader's TELOS holds no risks and the dashboard laid the shipped sample over the answer (Pulse ISA F67). */
  sampled?: { data: LifeRiskData; sample: SampleTag } | null;
}

/**
 * One /api/telos/risks answer as the pages that link to life risks read it. Pure. A sample is never `data`: the pages that
 * link findings and questions to life risks (Achilles, Socrates) read `data`, so no reader's finding or question is ever
 * tied to an invented risk, and a sampled answer is neither an error nor a register of the reader's (ISC-1326). Only the
 * register itself draws `sampled`, under the Sample mark. A failed read or a body that does not parse blanks the register.
 */
export function lifeRisksView(body: unknown, failed = false): LifeRisksState {
  const sample = sampleOf(body);
  if (sample) {
    const parsed = parseLifeRiskData(body);
    return { data: null, error: failed, sampled: parsed ? { data: parsed, sample } : null };
  }
  const mine = own(body);
  const parsed = mine == null ? null : parseLifeRiskData(mine);
  const error = failed || (mine != null && !parsed);
  return { data: error ? null : parsed, error, sampled: null };
}

export function useLifeRisks(enabled = true): LifeRisksState {
  const query = useApi<unknown>("/api/telos/risks", { enabled, refetchInterval: 60_000 });
  return useMemo(() => lifeRisksView(query.data, query.isError), [query.data, query.isError]);
}

/** framed draws the register in a glass Region, for pages whose other sections are Regions (Achilles). */
type RegisterProps = { securityOnly?: boolean; includeRiskIds?: string[]; sourceState?: LifeRisksState; readyToScroll?: boolean; framed?: boolean };

/** With a shared sourceState the register reads nothing itself; otherwise it reads through the query layer. */
export default function TelosRiskRegister(props: RegisterProps) {
  return props.sourceState ? <RiskRegisterView {...props} state={props.sourceState} /> : <FetchedRiskRegister {...props} />;
}

function FetchedRiskRegister(props: RegisterProps) {
  const fetched = useLifeRisks();
  return <RiskRegisterView {...props} state={fetched} />;
}

function RiskRegisterView({ securityOnly = false, includeRiskIds: ownIds, state, readyToScroll = true, framed = false }: RegisterProps & { state: LifeRisksState }) {
  // A sampled register draws the sample's own risks under its mark. The ids a page picks come from the reader's own
  // register, so for a sample the same rule is applied to the sample itself: never a mix of the two.
  const sample = state.sampled?.sample ?? null;
  const data = state.sampled?.data ?? state.data;
  const error = !state.sampled && state.error;
  const includeRiskIds = ownIds && state.sampled ? achillesLifeRiskIds(state.sampled.data.risks, []) : ownIds;
  const [domain, setDomain] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!securityOnly) setSelected(riskQuery(window.location.search));
  }, [securityOnly]);
  useEffect(() => {
    const target = selected || (new URLSearchParams(window.location.search).get("section") === "risks" ? "all" : null);
    if (data && readyToScroll && target && scrolledTo.current !== target) {
      document.getElementById("sec-risks")?.scrollIntoView({ block: "start" });
      scrolledTo.current = target;
    }
  }, [selected, data, securityOnly, readyToScroll]);
  const source = data?.risks ?? [];
  const risks = selectRisks(includeRiskIds ? source.filter(r => includeRiskIds.includes(r.id)) : source, includeRiskIds ? "all" : securityOnly ? "security" : domain, selected);
  const title = includeRiskIds ? "Life risks · security & linked estate" : securityOnly ? "Life risks · security" : "Life risk register";
  const telosLink = <a href="/telos?section=risks" className="font-mono text-[12px] text-ash underline decoration-[color:var(--slate)] underline-offset-2 hover:text-halo inline-flex items-center min-h-11">TELOS</a>;
  const inner = (
        <div className="pt-1">
          <p className="text-[14px] font-medium text-ash mb-3">What could knock your life off course, and the current state of prevention, detection, and response.</p>
          {!securityOnly && <div className="flex flex-wrap items-center gap-3 mb-4">
            <label className="text-[12.5px] font-semibold text-pewter">Domain <select aria-label="Risk domain" value={domain} onChange={e => { setDomain(e.target.value); setSelected(null); }} className="ml-2 bg-surface-1 border border-line-2 rounded-md p-2 text-[13px] font-semibold text-bone">
              <option value="all">All domains</option>
              {[...new Set(source.map(r => r.domain))].sort().map(d => <option key={d} value={d}>{d}</option>)}
            </select></label>
            {selected && <button className="text-[12.5px] font-semibold text-ash underline decoration-[color:var(--slate)] underline-offset-2 hover:text-halo min-h-11" onClick={() => { setSelected(null); window.history.replaceState(null, "", "/telos?section=risks"); }}>Show all risks</button>}
            <span className="font-mono text-[12px] text-pewter">Highest score first · {risks.length} {risks.length === 1 ? "risk" : "risks"}</span>
          </div>}
          {error ? <p role="alert">Life risk register unavailable. Try reloading the page.</p> : !data ? <p role="status">Loading life risks…</p> : <>
            {data.errors.length > 0 && <div role="alert" className="text-[12.5px] font-semibold text-warn mb-3">Register needs attention: {data.errors.join("; ")}</div>}
            {risks.length === 0 && <p className="text-[14px] font-medium text-ash">{selected ? `Risk ${selected} is not in this register.` : "No risks recorded in this view."}</p>}
            {risks.length > 0 && <>
            <CoverageSummary risks={risks} />
            <div role="region" aria-label="Life risk table" className="min-w-0">
            <table className="block lg:table w-full text-[13px] text-left" style={{ borderCollapse: "collapse" }}>
              <thead className="hidden lg:table-header-group border-b border-line-2 text-pewter"><tr>
                {["Risk", "Domain", "Score", "Open findings", "Prevent", "Detect", "Respond", "Owner", "Review"].map(label => <th key={label} scope="col" className="px-3 py-2 text-[12.5px] font-semibold whitespace-nowrap">{label}</th>)}
              </tr></thead>
              {risks.map(r => {
                const open = expanded[r.id] ?? selected === r.id;
                const sc = scoreColor(r.score);
                return <tbody key={r.id} data-risk-id={r.id} className="block lg:table-row-group border-b border-line-1">
                <tr className="flex flex-wrap items-start gap-x-4 gap-y-1.5 py-2 lg:py-0 lg:table-row hover:bg-surface-3 transition-colors" style={{ boxShadow: "inset 3px 0 0 " + sc }}>
                  <th scope="row" className="block lg:table-cell basis-full lg:basis-auto px-3 lg:py-3 align-top font-normal lg:min-w-[280px] lg:w-[34%]">
                    <a href={riskHref(r.id) ?? "/telos"} className="font-mono text-[12px] text-pewter underline decoration-[color:var(--slate)] underline-offset-2 hover:text-halo">{r.id}</a>
                    <button type="button" aria-expanded={open} aria-controls={"risk-details-" + r.id} onClick={() => setExpanded(previous => ({ ...previous, [r.id]: !open }))} className="flex items-start gap-2 w-full text-left text-[15px] font-bold text-halo min-h-11 py-2">
                      <span aria-hidden="true" className="text-pewter">{open ? "▾" : "▸"}</span><span className="min-w-0 break-words">{plainRegistryText(r.title)}</span>
                    </button>
                  </th>
                  <td className="block lg:table-cell px-3 lg:py-4 align-top font-semibold text-ash">{r.domain}</td>
                  <td className="block lg:table-cell px-3 lg:py-4 align-top whitespace-nowrap">
                    <Pill dim={r.score >= 15 ? "err" : r.score >= 10 ? "warn" : "neutral"}>{r.level} · {r.score}/25</Pill>
                    <span aria-hidden className="block mt-2 w-[96px] h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.min(100, (r.score / 25) * 100) + "%", background: sc }} /></span>
                    <div className="mt-1.5 font-mono text-[12px] text-pewter">L {r.likelihood}/5 × I {r.impact}/5</div>
                  </td>
                  <td className="block lg:table-cell px-3 lg:py-4 align-top whitespace-nowrap" data-testid="open-findings">{r.open_findings === null ? <span className="font-mono text-pewter">—</span> : r.open_findings > 0 ? <a href="/achilles#audit-report" className="underline decoration-[color:var(--slate)] underline-offset-2"><Pill dim="warn">{r.open_findings} open</Pill></a> : <Pill dim="ok">0 open</Pill>}</td>
                  {COVER.map(key => {
                    const state = r[key]?.state ?? "unknown";
                    return <td key={key} className="block lg:table-cell px-3 lg:py-4 align-top"><span className="lg:hidden text-[12px] font-semibold text-pewter capitalize mr-1.5">{key}</span><StatePill state={state} /></td>;
                  })}
                  <td className="block lg:table-cell px-3 lg:py-4 align-top font-semibold text-ash">{r.owner || "unknown"}</td>
                  <td className="block lg:table-cell px-3 lg:py-4 align-top font-mono text-[12.5px] text-halo whitespace-nowrap"><span className="lg:hidden font-sans text-[12px] font-semibold text-pewter mr-1.5">Review</span>{r.review_by || "unknown"}</td>
                </tr>
                <tr id={"risk-details-" + r.id} hidden={!open} className={(open ? "block lg:table-row" : "hidden") + " glass-sunken"}><td colSpan={9} className="block lg:table-cell px-5 py-4">
                <p className="text-[14.5px] font-medium text-bone mb-4 break-words" style={{ maxWidth: "90ch" }}>{r.scenario ? plainRegistryText(r.scenario) : "Scenario unknown"}</p>
                <dl className="grid grid-cols-1 sm:grid-cols-3 gap-6">{COVER.map(key => {
                  const coverage = r[key]; const state = coverage?.state ?? "unknown";
                  return <div key={key} className="min-w-0" style={{ boxShadow: "inset 2px 0 0 " + (STATE_COLOR[state] ?? QUIET), paddingLeft: 10 }}><dt className="text-[13px] font-bold text-halo flex items-center gap-2 capitalize">{key}<StatePill state={state} /></dt>
                    <dd className="text-[13px] font-medium text-ash mt-1 break-words">{coverage?.text ? plainRegistryText(coverage.text) : "No current description recorded."}</dd></div>;
                })}</dl>
                {r.links.length > 0 && <div className="flex flex-wrap gap-2 mt-4 text-[12.5px] font-semibold">{r.links.map((l, i) => {
                  const href = riskHref(l.ref);
                  return href ? <a key={i} className="text-halo underline decoration-[color:var(--slate)] underline-offset-2 hover:decoration-[color:var(--halo)]" href={href}>{refLabel(l.raw)}</a> : <span key={i} className="text-pewter">{refLabel(l.raw)}</span>;
                })}</div>}
                </td></tr>
              </tbody>; })}
            </table>
            </div>
            </>}
          </>}
        </div>
  );
  return (
    <section id="sec-risks" data-sensitive style={{ scrollMarginTop: 120, marginTop: 24, marginBottom: 24 }}>
      {framed ? (
        <Region name="life-risks" accent={WARN} icon={<FileWarning size={15} />} title={title} actions={<>{sample && <SampleMark sample={sample} />}{telosLink}</>}>{inner}</Region>
      ) : (
        <Panel>
          <PanelHeader icon={FileWarning} title={title} meta={telosLink} actions={sample ? <SampleMark sample={sample} /> : undefined} />
          {inner}
        </Panel>
      )}
    </section>
  );
}
