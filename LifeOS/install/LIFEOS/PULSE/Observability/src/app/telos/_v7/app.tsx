"use client";

// App shell — 11 TELOS primitives, bidirectional trace, view toggle.
// Ported from v7 app.jsx. Topbar dropped (Pulse AppHeader owns nav).
// LifeosLogo retained and exported for reuse. ReactDOM.createRoot removed (Next.js renders).

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { TelosRiskBoard } from "./risk-board";
import { PageHeader } from "@/components/ui/chrome";
import { Target } from "lucide-react";
import { TitleStats } from "./overview";
import { fmtCur, type Telos } from "./data";
import { Hero } from "./hero";
import {
  Problems,
  MissionGoals,
  Metrics,
  ChallengeStrategy,
  Team,
  Budget,
  Recommendations,
  Preferences,
} from "./sections";
import { Stranded } from "./stranded";
import { SectionNav } from "./section-nav";
import { SubTabs } from "./subtabs";
import { What } from "./what";
import { useTweaks } from "./tweaks";
import { FileEditor } from "./file-editor";
import { useTelosData } from "./use-telos-data";
import { CampaignsBehind } from "./campaigns-behind";
import { TelosSampleContext } from "./sample-context";

/**
 * True when the TELOS the page holds has nothing to draw: no goal, mission, problem or strategy. The setup guide draws only
 * then. A TELOS never set up arrives as the shipped sample (Pulse ISA F67), which is never empty, so the guide is left for
 * an answer with no sample over it (a sample that failed to load).
 */
export function telosIsFresh(telos: Telos): boolean {
  return telos.goals.length === 0 && telos.missions.length === 0 && telos.problems.length === 0 && telos.strategies.length === 0;
}

// View kind — persisted to localStorage.
type ViewKind = "columns" | "tree" | "graph";

interface LifeosLogoProps {
  size?: number;
}

export function LifeosLogo({ size = 22 }: LifeosLogoProps) {
  // Halo: the mark is drawn in the instrument's own light (navy track, ash and halo bars).
  const NAVY = "var(--slate)";
  const AZ = "var(--halo)";
  const SKY = "var(--ash)";
  const W = 100;
  const rowH = 18;
  const gap = 2;
  const H = 5 * rowH + 4 * gap;
  const y = (r: number) => r * (rowH + gap);
  return (
    <svg
      width={size * (W / H)}
      height={size}
      viewBox={`0 0 ${W} ${H}`}
      aria-label="LifeOS"
      shapeRendering="crispEdges"
    >
      <rect x="0"  y={y(0)} width="75" height={rowH} fill={NAVY} />
      <rect x="75" y={y(0)} width="25" height={rowH} fill={SKY} />
      <rect x="0"  y={y(1)} width="15" height={rowH} fill={NAVY} />
      <rect x="65" y={y(1)} width="25" height={rowH} fill={NAVY} />
      <rect x="90" y={y(1)} width="10" height={rowH} fill={SKY} />
      <rect x="0"  y={y(2)} width="75" height={rowH} fill={NAVY} />
      <rect x="75" y={y(2)} width="25" height={rowH} fill={SKY} />
      <rect x="0"  y={y(3)} width="15" height={rowH} fill={NAVY} />
      <rect x="65" y={y(3)} width="25" height={rowH} fill={AZ} />
      <rect x="90" y={y(3)} width="10" height={rowH} fill={SKY} />
      <rect x="0"  y={y(4)} width="15" height={rowH} fill={NAVY} />
      <rect x="65" y={y(4)} width="25" height={rowH} fill={AZ} />
      <rect x="90" y={y(4)} width="10" height={rowH} fill={SKY} />
    </svg>
  );
}

interface CommonViewProps {
  telos: Telos;
  onTrace: (id: string | null) => void;
  showIds: boolean;
  openFile?: (name: string) => void;
}

export function TreeView({ telos, onTrace, showIds }: CommonViewProps) {
  function row<T>(
    kind: string,
    color: string,
    items: readonly T[],
    getLabel: (it: T) => string,
    getId: (it: T) => string,
  ) {
    return (
    <div className="tree-row" key={kind}>
      <div className="tree-row-head" style={{ color }}>
        <span className="tree-kind">{kind}</span>
        <span className="tree-count">{items.length}</span>
      </div>
      <div className="tree-row-body">
        {items.map((it) => (
          <button
            key={getId(it)}
            className="tree-node"
            style={{ borderColor: color + "55" }}
            onClick={() => onTrace(getId(it))}
            type="button"
          >
            {showIds && <span className="mono tree-id" style={{ color }}>{getId(it)}</span>}
            <span className="tree-label">{getLabel(it)}</span>
          </button>
        ))}
      </div>
    </div>
    );
  }

  const allWork = telos.projects.flatMap((p) => p.work);

  return (
    <section className="tree-view">
      <header className="band-head">
        <div>
          <h2 className="band-title">All 11 primitives · top-down</h2>
          <p className="band-sub">The full TELOS model in dependency order. Click any node to trace.</p>
        </div>
      </header>
      <div className="tree-list">
        {row("Ideal State", "var(--sky)",      telos.dimensions, (d) => `${d.label} · ${fmtCur(d.cur)}→${d.ideal}`, (d) => d.id)}
        {row("Problems",    "var(--bad)",      telos.problems,   (p) => p.title, (p) => p.id)}
        {row("Mission",     "var(--warm)",     telos.missions,   (m) => `${m.horizon} — ${m.title}`, (m) => m.id)}
        {row("Goals",       "var(--ok)",       telos.goals,      (g) => g.title, (g) => g.id)}
        {row("Metrics",     "var(--azure)",    telos.metrics,    (m) => `${m.label} · ${m.value}${m.unit}`, (m) => m.id)}
        {row("Challenges",  "var(--warm)",     telos.challenges, (c) => c.title, (c) => c.id)}
        {row("Strategies",  "var(--accent-2)", telos.strategies, (s) => s.title.split("—")[0].trim(), (s) => s.id)}
        {row("Projects",    "var(--sky)",      telos.projects,   (p) => p.title, (p) => p.id)}
        {row("Work",        "var(--text-2)",   allWork,          (w) => w.title, (w) => w.id)}
        {row("Team",        "var(--accent-2)", telos.team,       (t) => `${t.name} — ${t.role}`, (t) => t.id)}
        {row("Budget",      "var(--money)",    telos.budget,     (b) => `${b.label} · ${b.value}/${b.of}`, (b) => b.id)}
      </div>
    </section>
  );
}

interface GraphPosition {
  x: number;
  y: number;
  color: string;
  label: string;
  layer: string;
}

type GraphEdge = [string, string, string];

export function GraphView({ telos, onTrace }: CommonViewProps) {
  // Radial layered layout: Mission at center, expanding outward through layers.
  const layers: Array<{ key: string; color: string; items: Array<{ id: string; label: string }> }> = [
    { key: "ideal",   color: "var(--bone)", items: telos.dimensions.map((d) => ({ id: d.id, label: d.label })) },
    { key: "problem", color: "var(--creative)", items: telos.problems.map((p) => ({ id: p.id, label: p.title })) },
    { key: "mission", color: "var(--halo)", items: telos.missions.filter((m) => m.active).map((m) => ({ id: m.id, label: m.horizon })) },
    { key: "goal",    color: "var(--health)", items: telos.goals.map((g) => ({ id: g.id, label: g.id })) },
    { key: "metric",  color: "var(--freedom)", items: telos.metrics.map((m) => ({ id: m.id, label: m.id })) },
    { key: "strat",   color: "var(--ash)", items: telos.strategies.map((s) => ({ id: s.id, label: s.id })) },
    { key: "project", color: "var(--bone)", items: telos.projects.map((p) => ({ id: p.id, label: p.title })) },
    { key: "work",    color: "var(--pewter)", items: telos.projects.flatMap((p) => p.work).map((w) => ({ id: w.id, label: w.id })) },
  ];
  const W = 1000;
  const H = 720;
  const cx = W / 2;
  const cy = H / 2 + 20;
  const radii = [70, 150, 0, 220, 290, 360, 430, 500];
  const positions: Record<string, GraphPosition> = {};
  layers.forEach((layer, li) => {
    const r = radii[li];
    const n = layer.items.length;
    layer.items.forEach((it, i) => {
      if (li === 2) {
        positions[it.id] = { x: cx, y: cy, color: layer.color, label: it.label, layer: layer.key };
        return;
      }
      const theta = (i / n) * Math.PI * 2 - Math.PI / 2 + (li % 2 ? Math.PI / n : 0);
      positions[it.id] = {
        x: cx + r * Math.cos(theta),
        y: cy + r * Math.sin(theta),
        color: layer.color,
        label: it.label,
        layer: layer.key,
      };
    });
  });

  const edges: GraphEdge[] = [];
  telos.goals.forEach((g) => {
    g.dims.forEach((d) => edges.push([d, g.id, "var(--bone)"]));
    const m = telos.missions.find((mm) => mm.active);
    if (m) edges.push([m.id, g.id, "var(--halo)"]);
    g.metrics.forEach((mid) => edges.push([g.id, mid, "var(--freedom)"]));
  });
  telos.strategies.forEach((s) => {
    s.implements.forEach((gid) => edges.push([gid, s.id, "var(--ash)"]));
  });
  telos.projects.forEach((p) => {
    edges.push([p.strategy, p.id, "var(--bone)"]);
    p.work.forEach((w) => edges.push([p.id, w.id, "var(--pewter)"]));
  });
  const m1 = telos.missions.find((m) => m.active);
  if (m1 && m1.addresses) {
    m1.addresses.forEach((pid) => edges.push([m1.id, pid, "var(--creative)"]));
  }

  return (
    <section className="graph-view">
      <header className="band-head">
        <div>
          <h2 className="band-title">Graph · all primitives and their links</h2>
          <p className="band-sub">Concentric layers radiating out from Mission. Click any node to trace.</p>
        </div>
      </header>
      <div className="graph-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="graph-svg" preserveAspectRatio="xMidYMid meet">
          {edges.map(([a, b, c], i) => {
            const pa = positions[a];
            const pb = positions[b];
            if (!pa || !pb) return null;
            const mx = (pa.x + pb.x) / 2;
            const my = (pa.y + pb.y) / 2 - 20;
            return (
              <path
                key={i}
                d={`M ${pa.x} ${pa.y} Q ${mx} ${my} ${pb.x} ${pb.y}`}
                fill="none"
                stroke={c}
                strokeOpacity={0.24}
                strokeWidth="0.8"
              />
            );
          })}
          {Object.entries(positions).map(([id, p]) => (
            <g key={id} style={{ cursor: "pointer" }} onClick={() => onTrace(id)}>
              <circle
                cx={p.x}
                cy={p.y}
                r={p.layer === "mission" ? 26 : p.layer === "ideal" || p.layer === "problem" ? 8 : 5}
                fill={p.color}
                opacity={p.layer === "mission" ? 0.9 : 0.8}
              />
              {(p.layer === "mission" || p.layer === "ideal" || p.layer === "problem" || p.layer === "project") && (
                <text
                  x={p.x}
                  y={p.y + (p.layer === "mission" ? 4 : -12)}
                  fill={p.layer === "mission" ? "var(--abyss)" : "var(--ash)"}
                  fontSize={12}
                  textAnchor="middle"
                  fontFamily="var(--sans)"
                >
                  {p.label.length > 22 ? p.label.slice(0, 22) + "…" : p.label}
                </text>
              )}
            </g>
          ))}
        </svg>
      </div>
    </section>
  );
}

const STORAGE_KEY = "telos-view";

function isViewKind(v: string | null): v is ViewKind {
  return v === "columns" || v === "tree" || v === "graph";
}

function App() {
  const { telos, refetch, isPersonalized, error, sample } = useTelosData();
  const [mission, setMission] = useState<string>("M0");
  const [editingFile, setEditingFile] = useState<string | null>(null);
  const showIds = false;
  const [view, setView] = useState<ViewKind>("columns");
  const tweaks = useTweaks();

  // Hydration-safe load from localStorage.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isViewKind(stored)) setView(stored);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(STORAGE_KEY, view);
  }, [view]);

  const router = useRouter();
  const openItem = (id: string) => {
    if (id) router.push(`/telos/item?id=${encodeURIComponent(id)}`);
  };
  const trace = (id: string | null) => {
    if (id) openItem(id);
  };

  const openFile = (name: string) => setEditingFile(name);

  if (!telos) {
    return (
      <div style={{ padding: 40, color: "var(--halo)", fontSize: 15 }}>
        {error ? (
          <>
            <div style={{ marginBottom: 12, color: "var(--flare)" }}>Can&rsquo;t load TELOS from the Pulse daemon ({error}).</div>
            <button onClick={refetch} style={{ padding: "6px 14px", cursor: "pointer", border: "1px solid var(--line-2)", borderRadius: 6, color: "var(--ash)", fontWeight: 600 }}>Retry</button>
          </>
        ) : (
          "Loading…"
        )}
      </div>
    );
  }

  const common: CommonViewProps = { telos, onTrace: trace, showIds };
  const isFreshInstall = telosIsFresh(telos);

  return (
    <TelosSampleContext.Provider value={sample}>
    <div className="tv7">
      <div className="frame tg-title-frame" style={{ paddingBottom: 0 }}>
        <PageHeader
          icon={Target}
          title="Telos"
          subtitle="Your mission, goals and the work under them, measured against the life you are aiming for."
          actions={isFreshInstall ? undefined : (
            <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
              {/* A TELOS never set up draws the shipped sample under its mark (Pulse ISA F67, ISC-1325). */}
              {sample && <SampleMark sample={sample} />}
              <span data-sensitive><TitleStats telos={telos} calm={!!sample} /></span>
            </span>
          )}
        />
      </div>
      <SectionNav key={view} />
      {/* public issue #2361, @cristbc: the layout owns the one main landmark */}
      <div
        className="frame"
        data-tone={tweaks.vals.narrativeTone}
        data-view={view}
      >
        {isFreshInstall && (
          <div style={{ padding: "20px 24px 0" }}>
            <EmptyStateGuide
              section="Telos"
              description="Your missions, goals, problems, strategies, and the narratives behind your work — loaded into every LifeOS session."
              userDir="TELOS"
              daPromptExample="walk me through setting up my mission and goals"
            />
          </div>
        )}
        {/* All TELOS content is personal; observer mode withholds it at the daemon and draws the example TELOS
            (Pulse ISA F73), so data-sensitive here is inert. Wrappers replicate .frame's column gap. */}
        {!isFreshInstall && view === "tree"  && <div data-sensitive><TreeView {...common} /></div>}
        {!isFreshInstall && view === "graph" && <div data-sensitive><GraphView {...common} /></div>}
        {!isFreshInstall && view === "columns" && (
          // A sample TELOS draws in the calm scope (Pulse ISA F67): no problem, gap or stuck mark wears an alarm colour.
          <div data-sensitive {...sampledScope(sample)} style={{ display: "flex", flexDirection: "column", gap: 28 }}>
            <Hero telos={telos} tone={tweaks.vals.narrativeTone} showIds={showIds} onTrace={trace} openFile={openFile} isPersonalized={isPersonalized || !!sample} />
            <Problems {...common} />
            <MissionGoals
              {...common}
              missionId={mission}
              onMission={setMission}
              onOpenGoal={(g) => openItem(g.id)}
              goalsNote={<CampaignsBehind />}
            />
            <Metrics {...common} />
            <ChallengeStrategy {...common} onOpenGoal={(g) => openItem(g.id)} />
            <What telos={telos} showIds={showIds} onOpenItem={openItem} />
            <Team {...common} />
            <Budget {...common} />
            <Recommendations {...common} />
            <Stranded telos={telos} showIds={showIds} openFile={openFile} />
            <SubTabs telos={telos} />
            <Preferences telos={telos} openFile={openFile} />
          </div>
        )}
        <TelosRiskBoard />
        <footer className="ftr">
          <span style={{ whiteSpace: "nowrap" }}>LifeOS · Life Operating System</span>
          <span className="ftr-sep">·</span>
          <span style={{ whiteSpace: "nowrap" }}>11 primitives</span>
          {!isFreshInstall && (
            <>
              <span style={{ whiteSpace: "nowrap" }}>{`${telos.goals.length} goals`}</span>
              <span style={{ whiteSpace: "nowrap" }}>{`${telos.metrics.length} metrics`}</span>
              <span style={{ whiteSpace: "nowrap" }}>{`${telos.team.length} on team`}</span>
            </>
          )}
        </footer>
      </div>
      <FileEditor
        open={!!editingFile}
        filename={editingFile}
        onClose={() => setEditingFile(null)}
        onSaved={() => {
          setEditingFile(null);
          refetch();
        }}
      />
    </div>
    </TelosSampleContext.Provider>
  );
}

export default App;
