"use client";
import { useEffect, useState } from "react";
import { countWord } from "@/lib/count-words";
import { Flame, ShieldAlert, Siren, TriangleAlert, Network, ScrollText } from "lucide-react";
import { useApi } from "@/lib/api";
import { PageShell, PageHeader, Panel, TabBar } from "@/components/ui/chrome";
import { RiskMap } from "./RiskMap";
import { HaloDial, DialLabel, Radial } from "./HaloDial";
import { rankEstate, rankScenarios, type Brief, type ScenarioNode } from "./risk-rank";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { QuietState, Region } from "@/app/atlas/atlasMarks";
import { CountTile, CoverBars, LEGS, LEG_WORD, LEVEL_TONE, SHOWN_TONE, plainTitle, playbookWords, type Leg, type Shown } from "./RiskViews";
import { SERIES } from "@/lib/halo-series";
import { BAD, GOOD, QUIET, WARN } from "@/app/atlas/atlasMarks";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { notSetUp, sampleOf, type SampleTag } from "@/lib/samples";

// Risk — Cassandra, the risk register, worn by Pulse (LIFEOS/CASSANDRA/ISA.md F4, not in the public release; Pulse ISA ISC-79, ISC-545).
// Read-only: every state on this page comes from Cassandra.ts through /api/cassandra. The written word in
// TELOS is the ceiling; a chip only ever shows the same cover or less.
// Two tabs (ISC-40): Scenarios are the TELOS life risks (Rn); the Register is every estate row (R-NNN).
// Every row leads with its priority number (ISC-39), and a click draws its relations (ISC-42).

interface LegView { written: string; shown: Shown; reason: string }
type Node = ScenarioNode & { domain: string; review_by: string; coverage: Record<Leg, LegView> };
interface Data {
  /** false when no risk is written anywhere yet: a set-up state with a plain-words reason, never a failing register. */
  configured?: false; reason?: string;
  generated_at: string; observer: boolean; tree: Node[]; unparented: Brief[]; unmapped: string[];
  totals: { legs: number; covered: number; byShown: Record<Shown, number> }; validation: string[];
}
interface LifeShow { kind: "life"; scenario: string; likelihood: number; impact: number; owner: string }
interface EstateShow { kind: "estate"; threat?: string; mitigations?: string[]; response?: string; data_classes?: string[]; likelihood?: number; impact?: number; owner?: string; review_by?: string }
type Tab = "scenarios" | "register";

// How much cover a state proves: a tick as long as the cover, in the cover's colour (RiskViews SHOWN_TONE, F44 ISC-1054):
// earned green and long, rehearsed blue, partial amber and shorter, a short stub for nothing proven or no claim.
type Light = { len: number; width: number };
const SHOWN_LIGHT: Record<Shown, Light> = {
  earned: { len: 1, width: 2.4 }, rehearsed: { len: 0.72, width: 2 }, partial: { len: 0.46, width: 1.8 },
  stale: { len: 0.22, width: 1.6 }, unearned: { len: 0.22, width: 1.6 }, none: { len: 0.22, width: 1.2 },
  unknown: { len: 0.22, width: 1.2 }, outside: { len: 0.22, width: 1.2 },
};
const today = () => new Date().toISOString().slice(0, 10);
const achillesHref = (id: string) => `/achilles?risk=${id}`;

/** A leg's name on its chip, as a word rather than a letter (F67 wave 7: "P partial D earned" read as a code). */
const CHIP_WORD: Record<Leg, string> = { prevent: "Prevent", detect: "Watch", respond: "Answer" };

/** One leg of cover: a tick as long and bright as the cover it proves, the leg's name and the state. */
function Chip({ leg, v }: { leg: Leg; v: LegView }) {
  const l = SHOWN_LIGHT[v.shown];
  return (
    <span data-testid={`chip-${leg}`} title={`${LEG_WORD[leg]} (${leg}): written ${v.written}, shown ${v.shown} — ${v.reason}`}
      className="inline-flex items-end gap-1.5 whitespace-nowrap">
      <svg aria-hidden width={4} height={12} className="shrink-0 mb-[2px]"><line x1={2} x2={2} y1={12} y2={12 - Math.max(3, l.len * 12)} stroke={SHOWN_TONE[v.shown]} strokeWidth={3} strokeLinecap="round" /></svg>
      <span className="text-[12px] text-pewter">{CHIP_WORD[leg]}</span>
      <span className="text-[12.5px] font-semibold" style={{ color: SHOWN_TONE[v.shown] === QUIET ? "var(--pewter)" : SHOWN_TONE[v.shown] }}>{v.shown}</span>
    </span>
  );
}

/** The priority number every row leads with: 1 is the most urgent. */
function Rank({ n, tier, hot = false }: { n: number; tier: 0 | 1 | 2; hot?: boolean }) {
  // Halo rank tick (the index-list vocabulary): 16 px halo, 11 px ash, 7 px slate. Only a hot risk,
  // one with a live finding or incident behind it, turns the tick flare.
  const tone = hot ? "var(--flare)" : tier === 0 ? "var(--halo)" : tier === 1 ? "var(--ash)" : "var(--slate)";
  const h = hot || tier === 0 ? 16 : tier === 1 ? 11 : 7;
  return (
    <span data-testid="priority" title={`Priority ${n}`} aria-label={`Priority ${n}`}
      className="shrink-0 inline-flex items-center gap-2 w-10">
      <span aria-hidden className="block w-[3px] rounded-[1px]" style={{ height: h, background: tone, boxShadow: hot ? "0 0 6px color-mix(in srgb, var(--flare) 45%, transparent)" : tier === 0 ? "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" : undefined }} />
      <span className={`font-mono text-[13px] tabular-nums ${n === 1 ? "text-halo" : "text-ash"}`}>{n}</span>
    </span>
  );
}

/** The register as a counting dial: the 2 px halo ring with one tick per leg of cover (three per life
 *  risk: prevented, watched, answered), the risks in priority order clockwise from twelve, where the
 *  hand marks the top of the list. A tick is as long and bright as the cover its leg proves; an unlit
 *  stub proves nothing. A hot risk gets a flare alarm notch outside the ring (critical ones pulse). */
function RiskDial({ scenarios, covered, legs, hot }: { scenarios: Array<{ node: Node; rank: number }>; covered: number; legs: number; hot: number }) {
  const n = Math.max(1, scenarios.length);
  const span = 360 / n;
  const sectors = scenarios.map(({ node, rank }, i) => ({ node, rank, a0: i * span, a1: (i + 1) * span }));
  const R0 = 131, LEN = 15;
  return (
    <div className="flex flex-col gap-3 min-w-0" data-risk-dial>
    <HaloDial hand label={`The risk register as a dial: ${scenarios.length} life risks in priority order from twelve, one tick per leg of cover; ${covered} of ${legs} legs covered, ${hot} hot`}
      value={covered} unit={`/ ${legs}`} caption="legs covered" sub={`${hot} hot · ${countWord(scenarios.length, "risk")}`}>
      {sectors.map(({ node, rank, a0, a1 }) => {
        const mid = (a0 + a1) / 2;
        return (
          <g key={node.id}>
            <title>{`${rank}. ${node.id} ${plainTitle(node.title)} · ${node.level} ${node.score} · prevent ${node.coverage.prevent.shown} · watch ${node.coverage.detect.shown} · answer ${node.coverage.respond.shown}`}</title>
            {LEGS.map((leg, i) => {
              const l = SHOWN_LIGHT[node.coverage[leg].shown];
              const phi = a0 + (span * (i + 1)) / 4;
              return <Radial key={leg} phi={phi} r0={R0} r1={R0 + Math.max(3, l.len * LEN)} stroke={SHOWN_TONE[node.coverage[leg].shown]} width={l.width * 1.6} />;
            })}
            {/* the boundary between two risks: a short slate tick across the ring */}
            {n > 1 && <Radial phi={a0} r0={146} r1={156} stroke="var(--slate)" width={1} />}
            {node.hot.hot && (
              <Radial phi={mid} r0={160} r1={node.level === "Critical" ? 178 : 172} stroke="var(--flare)" width={3.4}
                className={node.level === "Critical" ? "halo-alarm" : undefined} />
            )}
            {a1 - a0 >= 9 && (
              <DialLabel phi={mid} r={node.hot.hot ? 190 : 174} mono weight={rank === 1 ? 700 : 500}
                fill={rank === 1 ? "var(--halo)" : "var(--ash)"}>{node.id}</DialLabel>
            )}
          </g>
        );
      })}
    </HaloDial>
    {/* The dial's key: each tick label beside its risk in words, so the ring reads without the table below (F67 wave 9). */}
    <ol data-dial-key className="m-0 p-0 list-none grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 min-w-0">
      {scenarios.map(({ node, rank }) => (
        <li key={node.id} className="flex items-baseline gap-2 min-w-0 text-[12.5px] leading-snug">
          <span className={"font-mono shrink-0 " + (rank === 1 ? "text-halo font-semibold" : "text-ash")}>{node.id}</span>
          <span className="min-w-0 break-words text-pewter" data-sensitive>{plainTitle(node.title)}</span>
        </li>
      ))}
    </ol>
    </div>
  );
}

/** In place of a sampled risk's own words and map, which no register holds: the mark and the step that makes them the reader's. */
function SampleDetail({ sample }: { sample: SampleTag }) {
  return (
    <div data-testid="sample-detail" className="flex flex-col gap-1.5 text-[13px] text-pewter">
      <span>An invented risk: its scenario, links and map open once your own risks are written.</span>
      <SampleMark sample={sample} />
    </div>
  );
}

function ScenarioDetail({ node, sample }: { node: Node; sample: SampleTag | null }) {
  const { data, isError } = useApi<LifeShow>(sample ? null : `/api/cassandra/show/${node.id}`);
  return (
    <div className="flex flex-col gap-3 px-2 pb-5 sm:pl-[60px]">
      {isError && <p className="text-[13px] font-semibold text-pewter">This risk's own words could not be read; the cover below still shows.</p>}
      {data?.scenario && <p className="text-[15px] leading-relaxed text-bone" data-sensitive style={{ maxWidth: "90ch" }}>{data.scenario}</p>}
      {data && <div className="font-mono text-[12.5px] text-pewter">Likelihood {data.likelihood}/5 × impact {data.impact}/5 · owner {data.owner || "unknown"}</div>}
      <div className="flex flex-col gap-1 text-[13px] text-ash">
        {LEGS.map((leg) => <div key={leg} className="[overflow-wrap:anywhere]"><span className="text-pewter font-semibold inline-block w-24">{LEG_WORD[leg]}</span><span className="font-mono" style={{ color: SHOWN_TONE[node.coverage[leg].shown] === QUIET ? "var(--bone)" : SHOWN_TONE[node.coverage[leg].shown] }}>{node.coverage[leg].shown}</span> — {/* Cassandra's own reason, quoted as written */}<span data-sensitive data-literal>{plainTitle(node.coverage[leg].reason)}</span></div>)}
      </div>
      {sample ? <SampleDetail sample={sample} /> : <RiskMap id={node.id} />}
    </div>
  );
}

function EstateDetail({ row, sample }: { row: Brief; sample: SampleTag | null }) {
  const { data, isError } = useApi<EstateShow>(sample ? null : `/api/cassandra/show/${row.id}`);
  return (
    <div className="flex flex-col gap-3 px-2 pb-5 sm:pl-[60px]">
      {isError && <p className="text-[13px] font-semibold text-pewter">This row's detail could not be read.</p>}
      {data?.threat && <p className="text-[15px] leading-relaxed text-bone [overflow-wrap:anywhere]" data-sensitive data-literal style={{ maxWidth: "90ch" }}>{plainTitle(data.threat)}</p>}
      {data && <div className="font-mono text-[12.5px] text-pewter">Likelihood {data.likelihood ?? "?"}/5 × impact {data.impact ?? "?"}/5 · owner {data.owner || "unknown"}{data.review_by ? ` · review ${data.review_by}` : ""}{data.data_classes?.length ? ` · data: ${data.data_classes.join(", ")}` : ""}</div>}
      {!!data?.mitigations?.length && <div className="text-[13px] text-ash"><span className="text-pewter font-semibold">Mitigations</span><ul className="list-disc marker:text-slate pl-5 mt-1 [overflow-wrap:anywhere]" data-sensitive data-literal>{data.mitigations.map((m) => <li key={m}>{plainTitle(m)}</li>)}</ul></div>}
      {data?.response && <div className="text-[13px] [overflow-wrap:anywhere]"><span className="text-pewter font-semibold inline-block w-24">Response</span><span className="text-bone" title={data.response}>{playbookWords(data.response)}</span></div>}
      {sample ? <SampleDetail sample={sample} /> : <RiskMap id={row.id} />}
    </div>
  );
}

function ScenarioRow({ node, rank, open, onToggle, sample }: { node: Node; rank: number; open: boolean; onToggle: () => void; sample: SampleTag | null }) {
  const overdue = node.review_by && node.review_by <= today();
  const tier: 0 | 1 | 2 = node.level === "Critical" ? 0 : node.level === "High" ? 1 : 2;
  return (
    <div data-testid={`risk-${node.id}`} className="border-b border-[color:var(--line-1)] last:border-b-0">
      <button onClick={onToggle} aria-expanded={open} className="group w-full text-left px-2 py-3 flex flex-wrap items-center gap-x-3 gap-y-2 transition-colors hover:bg-[color:var(--surface-1)]">
        <Rank n={rank} tier={tier} hot={node.hot.hot} />
        <span className="mono text-[13px] text-ash w-9 shrink-0">{node.id}</span>
        <span className="w-4 shrink-0" aria-label={node.hot.hot ? "hot" : undefined} data-testid={node.hot.hot ? "hot" : undefined}>{node.hot.hot ? <Flame className="w-4 h-4 text-flare" /> : null}</span>
        <span className="shrink-0 whitespace-nowrap text-[12.5px] font-semibold"><span style={{ color: LEVEL_TONE[node.level] ?? "var(--ash)" }}>{node.level}</span> <span className="font-mono font-normal text-pewter">{node.score}</span></span>
        <span className={`min-w-0 flex-1 basis-48 ${rank === 1 ? "text-[15.5px] font-bold text-halo" : "text-[15px] font-semibold text-bone group-hover:text-halo"}`} data-sensitive>{plainTitle(node.title)}</span>
        <span className="flex flex-wrap gap-x-3 gap-y-1">{LEGS.map((leg) => <Chip key={leg} leg={leg} v={node.coverage[leg]} />)}</span>
        <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap" title="Standing risks in the register that feed this life risk"><span className="font-mono font-normal">{node.estate.length}</span> {node.estate.length === 1 ? "register row" : "register rows"}</span>
        <span className="text-[12.5px] font-semibold whitespace-nowrap" title={overdue ? "review overdue" : "review by"}><span className={overdue ? "text-bone" : "text-pewter"}>{overdue ? "review overdue" : "review"}</span> <span className={`font-mono font-normal ${overdue ? "text-bone" : "text-pewter"}`}>{node.review_by || "—"}</span></span>
      </button>
      {open && <ScenarioDetail node={node} sample={sample} />}
    </div>
  );
}

function EstateRow({ row, rank, parent, open, onToggle, sample }: { row: Brief; rank: number; parent: string | null; open: boolean; onToggle: () => void; sample: SampleTag | null }) {
  const closed = row.status !== "open";
  return (
    <div data-testid={`estate-${row.id}`} className={`border-b border-[color:var(--line-1)] last:border-b-0 ${closed ? "opacity-60" : ""}`}>
      <button onClick={onToggle} aria-expanded={open} className="group w-full text-left px-2 py-3 flex flex-wrap items-center gap-x-3 gap-y-2 transition-colors hover:bg-[color:var(--surface-1)]">
        <Rank n={rank} tier={closed ? 2 : row.level === "Critical" ? 0 : row.level === "High" ? 1 : 2} />
        <span className="mono text-[13px] text-ash w-14 shrink-0">{row.id}</span>
        <span className="shrink-0 whitespace-nowrap text-[12.5px] font-semibold"><span style={{ color: LEVEL_TONE[row.level] ?? "var(--ash)" }}>{row.level}</span> <span className="font-mono font-normal text-pewter">{row.score}</span></span>
        <span className="text-[15px] font-semibold text-bone group-hover:text-halo min-w-0 flex-1 basis-48" data-sensitive>{plainTitle(row.title)}</span>
        <span className="text-[12.5px] font-semibold text-pewter">{row.status}</span>
        {parent
          ? <a href={`/risk?tab=scenarios&risk=${parent}`} onClick={(e) => e.stopPropagation()} className="text-[12.5px] mono text-ash underline decoration-slate underline-offset-4 hover:text-halo" title="the life risk this rolls up to">→ {parent}</a>
          : <span className="text-[12.5px] font-semibold text-bone" title="no life risk owns this row">no scenario</span>}
      </button>
      {open && <EstateDetail row={row} sample={sample} />}
    </div>
  );
}

export default function RiskPage() {
  const { data, isError } = useApi<Data>("/api/cassandra", { refetchInterval: 60_000 });
  const sample = sampleOf(data ?? null);
  const [tab, setTab] = useState<Tab>("scenarios");
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const want = qs.get("risk");
    const t = qs.get("tab");
    if (t === "register" || t === "scenarios") setTab(t);
    else if (want && /^R-\d{3}$/.test(want)) setTab("register");
    if (want && /^(R\d+|R-\d{3})$/.test(want)) {
      setOpen(new Set([want]));
      setTimeout(() => document.querySelector(`[data-testid="risk-${want}"],[data-testid="estate-${want}"]`)?.scrollIntoView({ block: "start" }), 400);
    }
  }, []);
  const go = (t: Tab) => {
    setTab(t);
    const qs = new URLSearchParams(window.location.search);
    qs.set("tab", t); qs.delete("risk");
    window.history.replaceState(window.history.state, "", `${window.location.pathname}?${qs}`);
  };
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const hotCount = data?.tree.filter((r) => r.hot.hot).length ?? 0;
  const scenarios = data ? rankScenarios(data.tree) : [];
  const register = data ? rankEstate(data.tree, data.unparented) : [];
  const openRows = register.filter((r) => r.row.status === "open").length;
  /** Each sampled card's own small mark; the page's one setup action stands in the band at the top. */
  const mark = sample ? <SampleMark sample={sample} compact /> : undefined;

  return (
    <PageShell>
      <PageHeader
        title="Risk register"
        icon={ShieldAlert}
        subtitle="Every way your life could go off track, ranked, and whether each is honestly prevented, watched and answered."
        actions={<div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] font-semibold text-ash">{[["/achilles", "Achilles"], ["/security", "Security"], ["/atlas", "Atlas"], ["/socrates", "Socrates"], ["/work", "Work"]].map(([href, name]) => <a key={href} className="underline decoration-slate underline-offset-4 hover:text-halo hover:decoration-[color:var(--halo)]" href={href}>{name}</a>)}</div>}
      />
      {isError && <QuietState tone="warn" icon={<ShieldAlert size={18} />} title="The risk register is unavailable" body="The risk reader did not answer just now. The page asks again every minute." />}
      {!data && !isError && <Panel><p className="py-4 text-[15px] text-pewter">Loading the register…</p></Panel>}
      {sample && <div data-band="sample" className="flex min-w-0"><SampleMark sample={sample} /></div>}
      {notSetUp(data) && (
        <EmptyStateGuide
          section="Risk register"
          description={data?.reason ?? "This page ranks every way your life could go off track and shows what prevents, watches and answers each one."}
          hideInterview
          daPromptExample="help me write the first risks into my TELOS"
        />
      )}
      {data && !notSetUp(data) && (
        <div className="contents" {...sampledScope(sample)}>
          <div className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] items-center">
          <RiskDial scenarios={scenarios as Array<{ node: Node; rank: number }>} covered={data.totals.covered} legs={data.totals.legs} hot={hotCount} />
          <div className="flex flex-col gap-6 min-w-0">
          {/* A sampled register lays its tiles in one row of four at wide widths, so the tiles and the cover bars stand as tall as the dial beside them. */}
          <div className={"grid grid-cols-2 gap-3 " + (sample ? "xl:grid-cols-4" : "")}>
            <CountTile label="Covered" value={`${data.totals.covered}/${data.totals.legs}`} color={data.totals.covered * 2 >= data.totals.legs ? GOOD : SERIES[3]!} sub="prevented, watched or answered, with proof" />
            <CountTile label="Hot risks" value={hotCount} color={hotCount ? BAD : GOOD} sub="live finding or incident" />
            <CountTile label="Unmapped findings" value={data.unmapped.length} color={data.unmapped.length ? BAD : GOOD} sub="critical or high, no risk" />
            <CountTile label="No life risk" value={data.unparented.length} color={data.unparented.length ? WARN : GOOD} sub="register rows with no scenario" />
          </div>
          <CoverBars tree={data.tree} mark={mark} />

          {data.unmapped.length > 0 && (
            <Region name="risk-unmapped" accent={BAD}>
              <div data-testid="unmapped" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[14px]">
                <Siren className="w-4 h-4 text-flare shrink-0" aria-hidden />
                <span className="font-bold text-halo">{data.unmapped.length} critical or high findings belong to no risk:</span>
                {data.unmapped.map((id) => <a key={id} href={achillesHref(id)} className="mono text-[12.5px] text-flare underline decoration-flare underline-offset-4">{id}</a>)}
              </div>
            </Region>
          )}

          {data.validation.length > 0 && (
            <Region name="risk-problems" accent={WARN} icon={<TriangleAlert size={16} />} title="Register problems" meta={`${data.validation.length}`}>
              <ul className="text-[13px] text-bone list-disc marker:text-slate pl-5" data-sensitive>{data.validation.map((e) => <li key={e}>{e}</li>)}</ul>
            </Region>
          )}
          </div>
          </div>

          <TabBar<Tab> className="mb-1" active={tab} onChange={go} tabs={[
            { id: "scenarios", label: "Risk scenarios", icon: ScrollText, hint: scenarios.length, dim: hotCount ? "err" : "blue" },
            { id: "register", label: "Risk register", icon: Network, hint: `${openRows} open / ${register.length}`, dim: "neutral" },
          ]} right={<span className="font-mono text-[12px] text-pewter">priority order</span>} />

          <p data-testid="legend" className="-mt-4 text-[12.5px] font-semibold text-pewter flex flex-wrap gap-x-5 gap-y-1">
            {tab === "scenarios"
              ? <><span><strong>1</strong> is the most urgent: hot first, then by score</span><span>A longer tick is more cover proven: <span style={{ color: SHOWN_TONE.earned }}>earned</span>, then <span style={{ color: SHOWN_TONE.rehearsed }}>rehearsed</span> only, then <span style={{ color: SHOWN_TONE.partial }}>partial</span>; a stub is nothing live behind it, or no claim</span><span>Flare marks a hot risk</span></>
              : <><span><strong>1</strong> is the most urgent: open rows first, then by score</span><span>Each row is a concrete way one of the scenarios happens, and rolls up to it (→ Rn).</span></>}
            <span>Click a row for its map.</span>
          </p>

          {tab === "scenarios" && (
            <Region name="risk-scenarios" accent={hotCount ? BAD : SERIES[1]!} title={sample ? "Risk scenarios" : undefined} meta={sample ? countWord(scenarios.length, "risk") : undefined} actions={mark}>
              {scenarios.length === 0 && <QuietState title="No life risks are written in TELOS yet" body="Each one you write appears here, ranked, with what prevents, watches and answers it." />}
              <div data-testid="risk-tree">{scenarios.map(({ node, rank }) => <ScenarioRow key={node.id} node={node as Node} rank={rank} open={open.has(node.id)} onToggle={() => toggle(node.id)} sample={sample} />)}</div>
            </Region>
          )}

          {tab === "register" && (
            <Region name="risk-register" accent={SERIES[6]!} title={sample ? "Risk register" : undefined} meta={sample ? countWord(register.length, "row") : undefined} actions={mark}>
              {register.length === 0 && <QuietState title="No register rows yet" body="Concrete ways a scenario could happen appear here, each rolled up to its life risk." />}
              <div data-testid="estate-list">{register.map(({ row, rank, parent }) => <EstateRow key={row.id} row={row} rank={rank} parent={parent} open={open.has(row.id)} onToggle={() => toggle(row.id)} sample={sample} />)}</div>
            </Region>
          )}
          <p className="text-[12.5px] font-semibold text-pewter">A chip never shows more cover than the word written in TELOS. Hover a chip for what stands behind it.</p>
        </div>
      )}
    </PageShell>
  );
}
