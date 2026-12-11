"use client";
import { useState } from "react";
import { useApi } from "@/lib/api";
import { AlertTriangle, Fingerprint, Users } from "lucide-react";
import { PageShell, PageHeader, Pill, Gauge } from "@/components/ui/chrome";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { notSetUp, sampleOf } from "@/lib/samples";
import { FeedFailed, plainError } from "@/app/today/sections";
import { SERIES } from "@/lib/halo-series";
import { BarRow, Expander, Legend, QuietState, Region, SegmentBar, WARN, GOOD, BAD, QUIET, fmt } from "@/app/atlas/atlasMarks";
import { ToneTiles } from "@/app/achilles/AchillesViews";
import { Columns } from "@/app/review/ReviewViews";
import { BranchRings, LeafGrid, ScoreDial, bandColor, branchAverages, coverageBands, leafSignal, scoreBands } from "./VeraViews";
import { BarChart3, GitBranch, FileText } from "lucide-react";

// Vera — versioned ideal-state profiles of people; the profile is the artifact,
// every score a projection. Read-only over the redacted snapshot; mutations via
// `bun LIFEOS/VERA/Vera.ts`. The 1-100 VERA composite is computed at read time
// and decomposes into branch scores, leaf bars and the exact rows; grey =
// insufficient signal (absence widens, never subtracts), personal-sensitivity
// rows never reach this surface. Scope: profiles are for public figures and for
// people who agreed to be profiled (VeraSystem.md § Who may be profiled).

interface Leaf {
  leaf: string; branch: string; estimate: number | null; interval: number;
  n: number; rows: number; trajectory: number | null; insufficient: boolean;
}
interface Claim {
  id: string; statement: string; happened: string; kind: string;
  resolution: string | null; axes: string[]; source: string; confidence: number;
}
interface Composite { score: number; n: number; coverage: number }
interface Person {
  slug: string; title: string; claims: number; leaves: Leaf[]; recent: Claim[];
  vera?: Composite; branches?: { branch: string; composite: Composite }[];
  analysis?: { analysis: string; bullets: string[] } | null;
}
interface Data {
  /** false before the first export: a set-up state with a plain-words reason, never a stale-snapshot warning. */
  configured?: false; reason?: string;
  generated: string; stale: boolean; age_minutes: number;
  axes: { branches: { name: string; leaves: { name: string }[] }[] };
  people: Person[];
}

// Halo: the instrument is white; insufficient signal is slate (never a judgment).
const GREY = "var(--slate)";
const BLUE = "var(--halo)";
/** How many profiles show before "Show all": the rest stay one click away. */
const FIRST = 24;

/** 1-100 VERA composite; 100 = perfectly kind, perfectly intelligent ASI. A low score is not a system failure, so it is amber, never flare. */
function scoreColor(s: number): string {
  return bandColor(s);
}

/** The composite as a ring readout: a 1-100 bounded value on the shared Gauge. */
function ScoreBadge({ c, size = 40 }: { c?: Composite; size?: number }) {
  if (!c) return null;
  return (
    <div style={{ flex: "none", color: scoreColor(c.score) }} title={`VERA ${c.score}`}>
      <Gauge value={c.score} max={100} display={<span className="font-mono font-medium" style={{ color: scoreColor(c.score) }}>{c.score}</span>} label={size >= 60 ? "VERA" : undefined} size={size >= 60 ? size + 16 : Math.max(size, 50)} />
    </div>
  );
}

/** Radar outline over all 16 leaves; grey spokes where signal is insufficient. */
function Spider({ leaves, size = 120, color = BLUE }: { leaves: Leaf[]; size?: number; color?: string }) {
  const c = size / 2;
  const r = c - 8;
  const pts = leaves.map((l, i) => {
    const angle = (Math.PI * 2 * i) / leaves.length - Math.PI / 2;
    const v = l.estimate ?? 0.15;
    return { x: c + Math.cos(angle) * r * v, y: c + Math.sin(angle) * r * v, ok: !l.insufficient };
  });
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") + " Z";
  return (
    <svg width={size} height={size}>
      {[0.25, 0.5, 0.75, 1].map((ring) => (
        <circle key={ring} cx={c} cy={c} r={r * ring} fill="none" stroke="var(--line-1)" />
      ))}
      <path d={path} fill={color} fillOpacity={0.14} stroke={color} strokeWidth={1.2} />
      {pts.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={2.2} fill={p.ok ? color : GREY} />
      ))}
    </svg>
  );
}

function LeafBar({ l }: { l: Leaf }) {
  const traj = l.trajectory === null ? "" : l.trajectory > 0.005 ? " ↗" : l.trajectory < -0.005 ? " ↘" : " →";
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 10px", fontSize: 13, fontWeight: 600, padding: "3px 0" }}>
      <span style={{ width: 150, color: "var(--ash)", flex: "none" }}>{l.leaf}</span>
      <div style={{ flex: "1 1 120px", height: 3, background: "var(--lead)", position: "relative" }}>
        {!l.insufficient && l.estimate !== null && (
          <>
            <div style={{
              position: "absolute", left: `${Math.max(0, (l.estimate - l.interval)) * 100}%`,
              width: `${(Math.min(1, l.estimate + l.interval) - Math.max(0, l.estimate - l.interval)) * 100}%`,
              top: -2, bottom: -2, background: "var(--halo)", opacity: 0.18,
            }} />
            <div style={{ position: "absolute", left: `calc(${l.estimate * 100}% - 1px)`, width: 2, top: -5, bottom: -5, background: BLUE, boxShadow: "0 0 5px color-mix(in srgb, var(--halo) 45%, transparent)" }} />
          </>
        )}
      </div>
      <span style={{ width: 160, fontFamily: "var(--mono)", fontWeight: 400, fontSize: 12, color: l.insufficient ? "var(--pewter)" : "var(--ash)", flex: "none" }}>
        {l.insufficient ? "insufficient signal" : `${l.estimate!.toFixed(2)} ±${l.interval.toFixed(2)} n≈${l.n.toFixed(1)}${traj}`}
      </span>
    </div>
  );
}

export default function VeraPage() {
  const vera = useApi<Data>("/api/vera", { refetchInterval: 60_000 });
  const data = vera.data ?? null;
  // A Vera never set up arrives as the shipped sample, drawn whole under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(data);
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  const people = data?.people ?? [];
  const totalClaims = people.reduce((n, p) => n + p.claims, 0);
  const withSignal = people.filter((p) => p.leaves.some((l) => !l.insufficient)).length;
  const shown = (filter === "with_signal" ? people.filter((p) => p.leaves.some((l) => !l.insufficient)) : people)
    .slice()
    .sort((a, b) => (b.vera?.score ?? 0) - (a.vera?.score ?? 0));

  const subtitle = "Versioned ideal-state profiles of people — the profile is the artifact, every score a projection with its own confidence";
  if (!data || notSetUp(data)) {
    return (
      <PageShell>
        <PageHeader icon={Fingerprint} title="Vera" subtitle={subtitle} />
        {data && notSetUp(data) ? (
          <EmptyStateGuide
            section="Vera"
            description={data.reason ?? "Vera keeps profiles of public figures, and of people who agreed to be profiled, judged on their public work."}
            userDir="VERA"
            hideInterview
            daPromptExample="help me add my first Vera profile"
          />
        ) : vera.isError ? (
          <FeedFailed feed="The Vera snapshot" still="Nothing on this page reads without it; the profiles draw once it answers."
            detail={plainError(vera.error?.message) || undefined} />
        ) : (
          <p className="text-[14px] text-ash">Reading the profiles…</p>
        )}
      </PageShell>
    );
  }

  // every sampled card says so in its own header, and the page is one calm scope: no sampled bar or claim draws in an
  // alarm colour (F67 wave 9: the fourth leaf row and "came false" read red, "pending" amber)
  const mark = sample ? <SampleMark sample={sample} compact /> : undefined;
  return (
    <div {...sampledScope(sample)}>
    <PageShell>
      <PageHeader
        icon={Fingerprint}
        title="Vera"
        subtitle={subtitle}
        actions={sample ? <SampleMark sample={sample} /> : undefined}
      />


      {data?.stale && (
        // Stale data is a caution, not a failure: soft amber text, no flare and no callout bar.
        <div style={{ color: "var(--warn)", fontSize: 14, fontWeight: 600, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <AlertTriangle size={15} />
          Snapshot is {data.age_minutes < 0 ? "missing" : `${Math.round(data.age_minutes / 1440)} days old`}; the profiles below are the last export, and they refresh when Vera exports again.
        </div>
      )}

      {/* The answer first: every profile on one dial by its score, beside the counts. */}
      <div data-band="vera-top" className="grid gap-x-12 gap-y-6 grid-cols-1 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)] items-center min-w-0">
        <ScoreDial people={people} />
        <div className="flex flex-col gap-4 min-w-0">
          <ToneTiles name="vera" cols="grid-cols-2 xl:grid-cols-4" active={filter} onPick={(k) => { if (k === "with_signal" || k === null) setFilter(k); }}
            tiles={[
              { key: "people", label: "People", value: people.length, color: SERIES[1]!, note: people.length - withSignal + " with no signal yet" },
              { key: "claims", label: "Claim rows", value: totalClaims, color: SERIES[5]!, note: (people.length ? Math.round(totalClaims / people.length) : 0) + " per profile" },
              { key: "with_signal", label: "With signal", value: withSignal, color: GOOD, share: people.length ? withSignal / people.length : 0, note: "click to show only these" },
              { key: "axes", label: "Axes", value: null, display: data.axes.branches.length + " × " + (data.axes.branches[0]?.leaves.length ?? 0), color: SERIES[4]!, note: "branches × leaves" },
            ]} />
          <div className="text-[13px] font-semibold text-pewter max-w-[100ch]">
            Scope: profiles are for public figures, judged on their public work, and for people who agreed to be profiled. Do not import or enrich anyone else.
          </div>
          <span className="text-[12.5px] text-pewter">Each tick is one profile, highest score at twelve; grey ticks have no signal yet, which widens a score and never lowers it.</span>
        </div>
      </div>

      <div data-band="vera-overview" className="grid gap-6 grid-cols-1 lg:grid-cols-3 min-w-0">
        <Region name="score-spread" accent={SERIES[1]!} icon={<BarChart3 size={15} />} title="Score and coverage spread" meta={people.length + " profiles"} actions={mark}>
          <Columns parts={scoreBands(people)} name="score-bands" label="Profiles by VERA score" height={84} />
          <div className="flex flex-col gap-2 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">How much of the axes each profile's evidence covers</span>
            <SegmentBar parts={coverageBands(people)} name="coverage" label={coverageBands(people).map((p) => p.label + " " + p.value).join(", ")} />
            <Legend parts={coverageBands(people)} />
          </div>
          {(() => {
            const ranked = people.filter((p) => p.vera).sort((a, b) => b.vera!.score - a.vera!.score);
            if (ranked.length < 2) return null;
            const ends = [...ranked.slice(0, 3), ...ranked.slice(-2)];
            return (
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">Highest and lowest</span>
                {ends.map((p, i) => (
                  <div key={p.slug} className={"grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] min-w-0 " + (i === 3 ? "mt-1.5" : "")}>
                    <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: bandColor(p.vera!.score) }} />
                    <span className="text-bone break-words sm:truncate min-w-0" title={p.title}>{p.title.split(" — ")[0]}</span>
                    <span className="font-mono text-[12.5px]" style={{ color: bandColor(p.vera!.score) }}>{p.vera!.score}</span>
                  </div>
                ))}
              </div>
            );
          })()}
        </Region>
        <Region name="branches" accent={SERIES[4]!} icon={<GitBranch size={15} />} title="The four branches" meta="average where there is evidence" actions={mark}>
          <BranchRings rows={branchAverages(people, data.axes.branches.map((b) => b.name))} total={people.length} />
          <div className="flex flex-col gap-1 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter mb-1">People with signal on each leaf, one row per branch</span>
            <LeafGrid leaves={leafSignal(people)} branches={data.axes.branches.map((b) => b.name)} total={people.length} />
          </div>
        </Region>
        <Region name="claims" accent={SERIES[5]!} icon={<FileText size={15} />} title="Claims behind the scores" meta={fmt(totalClaims) + " rows"} actions={mark}>
          {(() => {
            const recent = people.flatMap((p) => p.recent);
            const kinds = [...recent.reduce((m, c) => m.set(c.kind, (m.get(c.kind) ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]).map(([k, v], i) => ({ key: k, label: k, value: v, color: SERIES[[5, 1, 2, 4][i % 4]!]! }));
            const res = [
              { key: "true", label: "came true", value: recent.filter((c) => c.resolution === "resolved_true").length, color: GOOD },
              { key: "false", label: "came false", value: recent.filter((c) => c.resolution === "resolved_false").length, color: BAD },
              { key: "pending", label: "pending", value: recent.filter((c) => c.resolution === "pending").length, color: WARN },
              { key: "none", label: "no resolution", value: recent.filter((c) => !c.resolution).length, color: QUIET },
            ];
            const top = [...people].sort((a, b) => b.claims - a.claims).slice(0, 5);
            return (
              <>
                <div className="flex flex-col gap-2 min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter">The newest {fmt(recent.length)} claims by kind</span>
                  <SegmentBar parts={kinds} name="claim-kinds" label={kinds.map((p) => p.label + " " + p.value).join(", ")} />
                  <Legend parts={kinds} />
                </div>
                <div className="flex flex-col gap-2 min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter">And how the checkable ones resolved</span>
                  <SegmentBar parts={res} name="claim-resolution" label={res.map((p) => p.label + " " + p.value).join(", ")} />
                  <Legend parts={res} />
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter mb-1">Most claims</span>
                  {top.map((p) => <BarRow key={p.slug} label={<span title={p.title}>{p.title.split(" — ")[0]}</span>} value={p.claims} max={Math.max(1, top[0]!.claims)} color={p.vera ? bandColor(p.vera.score) : QUIET} />)}
                </div>
              </>
            );
          })()}
        </Region>
      </div>

      <Region name="profiles" accent={SERIES[0]!} icon={<Users size={15} />} title="Profiles" meta={filter === "with_signal" ? shown.length + " with signal" : shown.length + " by score"} actions={mark}>
        <div className="min-w-0">
        {(all ? shown : shown.slice(0, FIRST)).map((p) => (
          <div key={p.slug} style={{ borderTop: "1px solid var(--line-1)", padding: "8px 0 8px 10px", cursor: "pointer", borderLeft: "3px solid " + (p.vera ? scoreColor(p.vera.score) : GREY) }} onClick={() => setOpen(open === p.slug ? null : p.slug)}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 14px", fontSize: 14 }}>
              <ScoreBadge c={p.vera} />
              <Spider leaves={p.leaves} size={44} color={p.vera ? scoreColor(p.vera.score) : BLUE} />
              {/* The name takes the free width and stays one line; the full title is on hover. */}
              <span title={p.title} className="break-words sm:truncate" style={{ fontWeight: 700, fontSize: 15.5, color: "var(--halo)", minWidth: 0, flex: "1 1 240px" }}>{p.title}</span>
              {p.vera && (
                <span className="flex items-center gap-2" style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)" }}>
                  <span aria-hidden className="inline-block w-[56px] h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.round(p.vera.coverage * 100) + "%", background: scoreColor(p.vera.score) }} /></span>
                  coverage {Math.round(p.vera.coverage * 100)}%
                </span>
              )}
              <Pill dim="neutral">{p.claims} claims</Pill>
              {p.leaves.every((l) => l.insufficient) && <Pill dim="neutral">no signal yet</Pill>}
            </div>
            {open === p.slug && (
              <div style={{ marginTop: 14, marginBottom: 10, display: "flex", gap: "20px 40px", flexWrap: "wrap" }}>
                {p.analysis && (
                  <div style={{ flexBasis: "100%", fontSize: 14.5, lineHeight: 1.6, color: "var(--bone)" }}>
                    <div style={{ fontSize: 17, fontWeight: 700, color: "var(--halo)", marginBottom: 6 }}>Analysis</div>
                    <p style={{ margin: "0 0 8px 0", maxWidth: 900 }}>{p.analysis.analysis}</p>
                    <ul style={{ margin: 0, paddingLeft: 18, color: "var(--ash)" }}>
                      {p.analysis.bullets.map((b, i) => <li key={i} style={{ marginBottom: 2 }}>{b}</li>)}
                    </ul>
                  </div>
                )}
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                  <ScoreBadge c={p.vera} size={72} />
                  <Spider leaves={p.leaves} size={180} color={p.vera ? scoreColor(p.vera.score) : BLUE} />
                  {p.vera && <span style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)" }}>evidence n≈{p.vera.n.toFixed(1)} · coverage {Math.round(p.vera.coverage * 100)}%</span>}
                </div>
                <div style={{ flex: "1 1 360px", minWidth: 0 }}>
                  {(data?.axes.branches ?? []).map((b) => {
                    const bc = p.branches?.find((x) => x.branch === b.name)?.composite;
                    return (
                      <div key={b.name} style={{ marginBottom: 12 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: "var(--bone)", marginBottom: 3, display: "flex", gap: 8, alignItems: "baseline" }}>
                          {b.name}
                          {bc && <span style={{ color: scoreColor(bc.score), fontFamily: "var(--mono)", fontWeight: 400, fontSize: 12.5 }}>{bc.score}</span>}
                        </div>
                        {p.leaves.filter((l) => l.branch === b.name).map((l) => <LeafBar key={l.leaf} l={l} />)}
                      </div>
                    );
                  })}
                </div>
                <div style={{ flexBasis: "100%", fontSize: 13.5 }}>
                  <div style={{ fontSize: 17, fontWeight: 700, color: "var(--halo)", margin: "6px 0 8px" }}>Recent claims</div>
                  {p.recent.map((cl) => (
                    <div key={cl.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 10px", padding: "4px 0", borderTop: "1px solid var(--line-1)", color: "var(--bone)" }}>
                      <span style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--pewter)", flex: "none" }}>{cl.happened}</span>
                      <Pill dim={cl.resolution === "resolved_true" ? "ok" : cl.resolution === "resolved_false" ? "err" : "neutral"}>{cl.kind}</Pill>
                      <span style={{ flex: "1 1 260px", minWidth: 0 }}>{cl.statement}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
        {people.length === 0 && (
          <QuietState title="No profiles yet" body="Profiles appear here once Vera has imported people and exported its snapshot." />
        )}
        {shown.length > FIRST && <Expander name="profiles" open={all} onToggle={() => setAll((v) => !v)} more={"Show all " + shown.length} less={"Show the first " + FIRST} />}
        </div>
      </Region>

      <div className="text-[12.5px] font-semibold text-pewter leading-relaxed">
        The profiles are kept in Vera's people ledgers and changed only through the Vera tool. The composite is computed when the page reads and breaks down to its rows. Grey means insufficient signal, never a judgment.
      </div>
    </PageShell>
    </div>
  );
}
