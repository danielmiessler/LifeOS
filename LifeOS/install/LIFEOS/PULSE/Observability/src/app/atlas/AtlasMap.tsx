"use client";

// Atlas map (Pulse ISA F13): the whole owned estate as the same 3D cloud Cortex draws, through
// the one shared renderer (src/components/cloud/GraphCloud.tsx), with the estate's asset kinds
// as its clusters. Every asset in the redacted snapshot is drawn (ISC-487); a focus lights its
// neighbours across every edge kind (ISC-488); the command line lights matches (ISC-489).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { fmtClock } from "@/lib/time";
import { adjacency, kindColor, kindLabel, kindDir, litForFocus, makePalette, scanPool, type CloudPalette } from "../../components/cloud/cloud-core";
import { THEME_EVENT, resolveColor } from "@/lib/themes";
import { createBus } from "../../components/cloud/live";
import { Bar, ConsoleBody, HubsBody, ICE, IndexBody, MatrixBody, Num, ScanRecord, ScanTicker } from "../../components/cloud/panels";
import { Panel, PanelHeader } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import {
  ATLAS_LAYOUT, ATLAS_MIN_NODE_SIZE, ATLAS_PALETTE, atlasCodes, atlasNodeWeight, labelKinds, atlasSearch, atlasStats, buildAtlasGraph, linksOf, rankNodes,
  type AtlasAsset, type AtlasEdgeRow, type AtlasNode, type AtlasObservation,
} from "./atlas-cloud";
import { AtlasFocusCard } from "./AtlasFocusCard";
import { AtlasCommandLine } from "./AtlasCommandLine";

const GraphCloud = dynamic(() => import("@/components/cloud/GraphCloud"), { ssr: false });

// name is empty so the cloud draws no letter-spaced watermark under the map (Halo: no all-caps eyebrows)
const LABELS = { name: "", noun: "assets", cluster: "kind" } as const;

/** One instrument section under the map, in Halo: a hairline with its heading, no box and no fill. */
function Section({ title, meta, active, foot, children }: { title: string; meta?: ReactNode; active?: boolean; foot?: ReactNode; children: ReactNode }) {
  return (
    <Panel className="flex flex-col min-w-0">
      <PanelHeader title={title} meta={meta == null ? undefined : <span className={active ? "text-halo" : undefined}>{meta}</span>} />
      <div className="flex-1 min-h-0 min-w-0 text-[13px] text-ash">{children}</div>
      {foot && <div className="mt-3 text-[12.5px] font-semibold text-pewter min-w-0 break-words">{foot}</div>}
    </Panel>
  );
}

/** Bumps when the theme or mode changes (THEME_EVENT), so canvas colours are re-resolved against the live theme. */
function useThemeTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((n) => n + 1);
    window.addEventListener(THEME_EVENT, on);
    return () => window.removeEventListener(THEME_EVENT, on);
  }, []);
  return tick;
}

/** The palette with every colour resolved to a concrete rgb() the WebGL cloud can paint. */
function resolvePalette(p: CloudPalette): CloudPalette {
  return makePalette(p.kinds.map((k) => ({ ...k, color: resolveColor(k.color) })), resolveColor(p.fallback));
}

const NONE: string[] = [];

/** Whether this browser can start WebGL; without it the cloud cannot place its labels, so none are sent. */
function useWebGl(): boolean {
  const [ok, setOk] = useState(true);
  useEffect(() => {
    try {
      const c = document.createElement("canvas");
      const ctx = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
      setOk(!!ctx);
      ctx?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch { setOk(false); }
  }, []);
  return ok;
}
// search hits glow ice-white over the dimmed cloud, apart from every kind colour
const SEARCH = "var(--halo)";
// the focus card and hover popup stay clear of the HUD readout above and the caption below
const SAFE = { top: 26, bottom: 26, side: 8 } as const;
const color = (t: string) => kindColor(ATLAS_PALETTE, t);
const label = (t: string) => kindLabel(ATLAS_PALETTE, t);

type Mode =
  | { kind: "all" }
  | { kind: "type"; type: string }
  | { kind: "edge"; edge: string }
  | { kind: "cell"; type: string; source: string };

export interface AtlasMapProps {
  assets: AtlasAsset[];
  edges: AtlasEdgeRow[];
  observations: AtlasObservation[];
  snapshotAgeMin: number;
  /** Domains with no curated auth-boundary target, from the snapshot's gaps. */
  unregistered: number;
  /** The asset to focus when the map opens (its node id), e.g. coming back from Browse. */
  initialFocus?: string | null;
  /** Opens an asset in the Browse tab; the focus card offers it as Cortex offers "open note". */
  onOpenAsset?: (id: string) => void;
}

export function AtlasMap({ assets, edges, observations, snapshotAgeMin, unregistered, initialFocus = null, onOpenAsset }: AtlasMapProps) {
  const graph = useMemo(() => buildAtlasGraph(assets, edges, observations), [assets, edges, observations]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const adj = useMemo(() => adjacency(graph.edges), [graph]);
  const byRank = useMemo(() => rankNodes(graph.nodes), [graph]);
  const stats = useMemo(() => atlasStats(graph, byRank, { sourceCols: 8, hubN: 40 }), [graph, byRank]);
  const codes = useMemo(() => atlasCodes(byRank), [byRank]);
  const titles = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.title])), [graph]);
  const backlinks = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.backlinkCount])), [graph]);
  const rankOf = useMemo(() => new Map(byRank.map((n, i) => [n.id, i + 1])), [byRank]);
  const bus = useMemo(() => createBus(), []);

  // focus and its back-trail move together in one pure update
  const [ft, setFt] = useState<{ focus: string | null; trail: string[] }>({ focus: initialFocus, trail: [] });
  const focus = ft.focus && nodeById.has(ft.focus) ? ft.focus : null;
  const trail = ft.trail;
  const [mode, setMode] = useState<Mode>({ kind: "all" });
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  // the cloud follows the query a beat after typing stops, so the camera does not chase every keystroke
  const [sq, setSq] = useState("");
  useEffect(() => { const t = setTimeout(() => setSq(q), q.trim() ? 220 : 0); return () => clearTimeout(t); }, [q]);
  const [sel, setSel] = useState(0);
  useEffect(() => setSel(0), [q]);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(t); }, []); // not-data: header clock
  const fpsEl = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The cloud takes what the viewport has left after the command line and one row of panels, as on
  // /memory/graph, measured, because the Pulse nav, page tabs and HUD above it wrap at every width.
  const cloudRef = useRef<HTMLDivElement>(null);
  const [cloudH, setCloudH] = useState<number | null>(null);
  useEffect(() => {
    const measure = () => {
      const el = cloudRef.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      setCloudH(Math.round(Math.max(380, Math.min(1400, window.innerHeight - top - 46 - 226))));
    };
    measure();
    const later = [300, 1200, 3000].map((ms) => setTimeout(measure, ms)); // web fonts re-wrap the nav after first paint
    window.addEventListener("resize", measure);
    return () => { later.forEach(clearTimeout); window.removeEventListener("resize", measure); };
  }, []);

  const go = useCallback((id: string) => {
    setFt((p) => ({ focus: id, trail: p.focus && p.focus !== id ? [...p.trail, p.focus] : p.trail }));
    setQ("");
  }, []);
  const back = useCallback(() => setFt((p) => { const t = [...p.trail]; const prev = t.pop() ?? null; return { focus: prev, trail: t }; }), []);
  const clear = useCallback(() => { setFt({ focus: null, trail: [] }); setMode({ kind: "all" }); }, []);
  const light = (m: Mode) => { setFt({ focus: null, trail: [] }); setMode(m); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = document.activeElement === inputRef.current;
      if (e.key === "/" && !typing) { e.preventDefault(); inputRef.current?.focus(); }
      if (e.key === "Escape") { if (q) { setQ(""); inputRef.current?.blur(); } else clear(); }
      if (e.key === "Backspace" && !typing && document.activeElement === document.body) { e.preventDefault(); back(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [q, back, clear]);

  const hits = useMemo(() => atlasSearch(byRank, sq), [byRank, sq]);
  const searching = sq.trim().length >= 2;

  // What is lit, in what colour, and what the camera frames
  const { lit, litColor, fly, flyKey, modeLabel } = useMemo(() => {
    if (focus) return { lit: litForFocus(focus, adj), litColor: "var(--halo)", fly: [focus], flyKey: `f:${focus}`, modeLabel: "Focus" };
    if (searching) { const ids = hits.map((n) => n.id); return { lit: new Set(ids), litColor: SEARCH, fly: ids.length ? ids : null, flyKey: `s:${sq}`, modeLabel: "Search" }; }
    const match = (pred: (n: AtlasNode) => boolean) => new Set(graph.nodes.filter(pred).map((n) => n.id));
    if (mode.kind === "cell") { const s = match((n) => n.type === mode.type && n.tags.includes(mode.source)); return { lit: s, litColor: color(mode.type), fly: [...s], flyKey: `c:${mode.type}:${mode.source}`, modeLabel: "Matrix" }; }
    if (mode.kind === "edge") {
      const s = new Set<string>();
      for (const e of graph.edges) if (e.kind === mode.edge) { s.add(e.source); s.add(e.target); }
      return { lit: s, litColor: ICE, fly: [...s], flyKey: `e:${mode.edge}`, modeLabel: mode.edge };
    }
    if (mode.kind === "type") { const s = match((n) => n.type === mode.type); return { lit: s, litColor: color(mode.type), fly: [...s], flyKey: `y:${mode.type}`, modeLabel: label(mode.type) }; }
    return { lit: null, litColor: ICE, fly: null, flyKey: `all:${[...hidden].join(",")}`, modeLabel: "Estate" };
  }, [graph, focus, adj, mode, hidden, searching, hits, sq]);

  const { labelIds, codeIds } = useMemo(() => {
    const pool = (lit ? byRank.filter((n) => lit.has(n.id)) : byRank).filter((n) => !hidden.has(n.type));
    const seen = new Set<string>();
    const uniq = pool.filter((n) => { const k = n.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    return { labelIds: uniq.slice(0, 7).map((n) => n.id), codeIds: uniq.slice(7, 15).map((n) => n.id) };
  }, [byRank, lit, hidden]);

  // the console logs every change of what is lit
  const prevHidden = useRef<Set<string>>(new Set());
  const firstMode = useRef(true);
  useEffect(() => {
    if (firstMode.current) { firstMode.current = false; return; } // the opening view is not something anyone did
    if (focus) { const nd = nodeById.get(focus); bus.event("FOCUS", `${codes.get(focus) ?? ""} ${(nd?.title ?? focus).slice(0, 30)} · ${adj.get(focus)?.size ?? 0} links`); return; }
    if (mode.kind === "type") bus.event("KIND", `${label(mode.type).toLowerCase()} lit · ${lit?.size ?? 0} assets`);
    else if (mode.kind === "edge") bus.event("EDGE", `${mode.edge} lit · ${lit?.size ?? 0} assets`);
    else if (mode.kind === "cell") bus.event("MATRIX", `${label(mode.type).toLowerCase()} × ${mode.source} · ${lit?.size ?? 0} assets`);
    else bus.event("CLEAR", "whole estate");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, mode]);
  useEffect(() => {
    if (searching) bus.event("SEARCH", `"${sq.trim().slice(0, 24)}" · ${hits.length.toLocaleString()} ${hits.length === 1 ? "match" : "matches"}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sq]);
  useEffect(() => {
    for (const t of hidden) if (!prevHidden.current.has(t)) bus.event("HIDE", `${label(t).toLowerCase()} hidden`);
    for (const t of prevHidden.current) if (!hidden.has(t)) bus.event("SHOW", `${label(t).toLowerCase()} shown`);
    prevHidden.current = hidden;
  }, [hidden, bus]);

  const allResults = useMemo(() => atlasSearch(byRank, q), [q, byRank]);

  const focusNode = focus ? nodeById.get(focus) ?? null : null;
  const degreeOf = useCallback((id: string) => backlinks.get(id) ?? 0, [backlinks]);
  const links = useMemo(() => (focus ? linksOf(focus, graph.edges, degreeOf) : []), [focus, graph, degreeOf]);
  const types = stats.matrix.types;
  const maxType = Math.max(1, ...types.map((t) => stats.kindCounts[t] ?? 0));
  const activeType = mode.kind === "type" || mode.kind === "cell" ? mode.type : null;
  const litCount = lit?.size ?? 0;
  const scanIds = scanPool(byRank, lit, hidden, stats.hubs);
  const hiddenCount = graph.nodes.filter((n) => hidden.has(n.type)).length;
  const activeEdges = graph.edges.length - stats.staleEdges;
  const edgeRows = stats.edgeKinds.map((k) => ({ key: k, code: k.replace(/_/g, "").slice(0, 3), color: ICE }));
  const backTitle = trail.length ? titles.get(trail[trail.length - 1]) ?? "" : null;
  // Without WebGL the cloud cannot place its node and cluster labels, and unplaced labels pile up
  // invisibly at the canvas origin, so none are handed to it.
  const webgl = useWebGl();
  // the cloud bakes colours into its scene when the graph changes, so a theme change hands it a fresh graph, a resolved palette and a resolved lit colour
  const tick = useThemeTick();
  const cloudGraph = useMemo(() => (tick ? { ...graph } : graph), [graph, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const cloudPalette = useMemo(() => resolvePalette(ATLAS_PALETTE), [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const litRgb = useMemo(() => resolveColor(litColor), [litColor, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const clusterKinds = useMemo(() => (webgl ? labelKinds(stats.kindCounts) : NONE), [stats, webgl]);

  const card = focusNode && (
    <AtlasFocusCard node={focusNode} code={codes.get(focusNode.id) ?? ""} links={links} nodeById={nodeById}
      backTitle={backTitle} onJump={go} onBack={back} onClose={clear} onOpen={onOpenAsset ? () => onOpenAsset(focusNode.id) : undefined} />
  );

  return (
    // Halo: no slab of its own. The room shows through the header, the chips and the panels;
    // only the cloud's canvas is drawn by the shared renderer.
    <div className="flex flex-col text-bone" data-atlas-map>
      {/* map header: Jura words, mono numbers, on the room */}
      <div className="max-w-[1680px] mx-auto w-full flex flex-wrap items-end justify-between gap-x-6 gap-y-2 px-4 sm:px-6 pt-3 pb-3 border-b border-line-1">
        <div className="min-w-0">
          <h1 className="font-sans font-light text-[30px] leading-tight text-halo">Atlas</h1>
          {/* the map's readings as coloured beads, the way the Overview header draws them */}
          <ul data-map-beads className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5 text-[13px]">
            {[
              { k: "Estate map", v: null, c: "var(--hand)" },
              { k: "kinds", v: types.length.toLocaleString(), c: SERIES[1] },
              { k: "assets", v: graph.nodes.length.toLocaleString(), c: "var(--halo)" },
              { k: "live edges", v: activeEdges.toLocaleString(), c: SERIES[2] },
              { k: "stale", v: stats.staleEdges.toLocaleString(), c: stats.staleEdges ? "var(--warn)" : SERIES[2] },
              { k: "sites without a sign-in check", v: String(unregistered), c: unregistered ? "var(--warn)" : SERIES[2] },
              { k: "snapshot", v: snapshotAgeMin + "m ago", c: SERIES[5], first: true },
            ].map((b) => (
              <li key={b.k} className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
                <span aria-hidden className="w-1.5 h-1.5 rounded-full self-center" style={{ background: b.c }} />
                {(b.first || b.v === null) && <span className={b.v === null ? "font-semibold text-bone" : "text-pewter"}>{b.k}</span>}
                {b.v !== null && <span className="font-mono font-semibold" style={{ color: b.c }}>{b.v}</span>}
                {b.v !== null && !b.first && <span className="text-pewter">{b.k}</span>}
              </li>
            ))}
          </ul>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[12.5px] font-semibold text-pewter">Local</div>
          <div className="font-mono text-[13px] tabular-nums text-halo">{fmtClock(now)} <span ref={fpsEl} className="ml-2 text-ash" /></div>
        </div>
      </div>

      {/* kind filter: wraps at every width, so no chip is clipped off the edge on a phone */}
      <div data-kind-tabs className="max-w-[1680px] mx-auto w-full flex flex-wrap items-baseline gap-x-5 gap-y-1.5 px-4 sm:px-6 py-3 border-b border-line-1 text-[13.5px]">
        {[{ key: "all", label: "All" }, ...types.map((t) => ({ key: t, label: label(t) }))].map((t) => {
          const on = t.key === "all" ? mode.kind === "all" && !focus : activeType === t.key && mode.kind === "type" && !focus;
          return (
            <button key={t.key} onClick={() => light(t.key === "all" ? { kind: "all" } : { kind: "type", type: t.key })}
              aria-pressed={on}
              className={"flex items-center gap-1.5 pb-1 whitespace-nowrap border-b-2 transition-colors " + (on ? "text-hand font-bold border-[color:var(--hand)]" : "border-transparent text-ash font-semibold hover:text-halo")}>
              {t.key !== "all" && <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: color(t.key), opacity: on ? 1 : 0.75 }} />}
              {t.label}
              <span className="font-mono font-normal text-[12px] text-pewter">{t.key === "all" ? graph.nodes.length.toLocaleString() : (stats.kindCounts[t.key] ?? 0).toLocaleString()}</span>
            </button>
          );
        })}
        <div className="ml-auto hidden md:flex items-center text-[12.5px] font-semibold text-pewter whitespace-nowrap">
          {focusNode ? <>focus <span className="ml-1 font-mono font-normal">{focusNode.key.slice(0, 36)}</span></> : modeLabel.toLowerCase()}{litCount ? <span className="ml-1">· <span className="font-mono font-normal">{litCount.toLocaleString()}</span> lit</span> : ""}
        </div>
      </div>

      {/* the estate by kind in the cloud's own colours, so the map's key reads before the cloud does */}
      <div className="max-w-[1680px] mx-auto w-full px-4 sm:px-6 py-2.5 border-b border-line-1">
        <div data-segment-bar="map-kinds" role="img" title={"Assets by kind: " + types.map((t) => label(t) + " " + (stats.kindCounts[t] ?? 0)).join(", ")}
          aria-label={"Assets by kind: " + types.map((t) => label(t) + " " + (stats.kindCounts[t] ?? 0)).join(", ")}
          className="flex h-[8px] rounded-full overflow-hidden gap-[2px]" style={{ background: "var(--lead)" }}>
          {types.map((t) => (
            <span key={t} title={label(t) + " " + (stats.kindCounts[t] ?? 0)} style={{ width: ((stats.kindCounts[t] ?? 0) / Math.max(1, graph.nodes.length)) * 100 + "%", minWidth: 3, background: color(t), opacity: hidden.has(t) ? 0.25 : 1 }} />
          ))}
        </div>
      </div>

      {/* the cloud */}
      <div ref={cloudRef} className="relative shrink-0" style={{ height: cloudH ?? "clamp(380px, calc(100vh - 3.5rem - 330px), 1400px)" }}>
        <GraphCloud graph={cloudGraph} palette={cloudPalette} layout={ATLAS_LAYOUT} labels={LABELS} layoutKey="atlas-layout-v1"
          lit={lit} litColor={litRgb} focus={focus} hidden={hidden} fly={fly} flyKey={flyKey}
          labelIds={webgl ? labelIds : NONE} codeIds={webgl ? codeIds : NONE} codes={codes} titles={titles} focusTitle={focusNode?.title ?? null}
          focusCard={card} onPick={go} onBackground={() => setFt({ focus: null, trail: [] })} fpsEl={fpsEl} bus={bus}
          clusterLabels={clusterKinds} clusterAnchor="core" nodeWeight={atlasNodeWeight} nodeMinSize={ATLAS_MIN_NODE_SIZE} safeArea={SAFE} />
      </div>

      <AtlasCommandLine q={q} onQ={setQ} matches={allResults} sel={sel} onSel={setSel} onGo={go} modeLabel={modeLabel} litColor={litColor} inputRef={inputRef} />

      {/* instrument panels — live readings of the cloud and the snapshot */}
      <ScanTicker bus={bus} pool={scanIds} active={!focus} titles={titles} codes={codes} backlinks={backlinks} />
      {/* Halo: hairline sections on the room, no boxes, with room between them */}
      <div className="max-w-[1680px] mx-auto w-full grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-x-10 gap-y-10 px-4 sm:px-6 pt-8 pb-10">
        <Section title="Inspector" meta={focusNode ? "trace" : "scan"} active={!!focusNode}
          foot={focusNode ? <span><span className="font-mono font-normal">{codes.get(focusNode.id)}</span> · rank <span className="font-mono font-normal">#{rankOf.get(focusNode.id) ?? "–"}</span> by edges</span> : <span>{lit ? "Scanning the lit set" : "Scanning the hubs"} · click any point</span>}>
          {focusNode ? (
            <div className="space-y-1.5">
              <div className="text-[15.5px] font-bold text-halo leading-snug break-words">{focusNode.title}</div>
              <div className="font-mono text-[12.5px] text-pewter truncate" title={focusNode.key}>{focusNode.key}</div>
              <div><span className="text-pewter">Kind </span><span className="text-bone font-semibold">{label(focusNode.type)}</span><span className="text-pewter"> · status </span>{focusNode.status}</div>
              <div><span className="text-pewter">Links </span><span className="font-mono text-halo">{links.length}</span> <span className="text-pewter">· edges </span><span className="font-mono text-halo">{focusNode.backlinkCount}</span></div>
              <div className="text-ash truncate" title={focusNode.sources.map((s) => s.collector + (s.fresh ? "" : " (gone)")).join(" · ") || "no collector"}>{focusNode.sources.map((s) => s.collector + (s.fresh ? "" : " (gone)")).join(" · ") || "no collector"}</div>
            </div>
          ) : (
            <ScanRecord bus={bus} nodeById={nodeById} codes={codes} degree={(id) => adj.get(id)?.size ?? 0} palette={ATLAS_PALETTE} kindWord="Kind"
              describe={(n) => { const a = n as AtlasNode; return `${a.status} · seen by ${a.tags.join(", ") || "nothing"}`; }} />
          )}
        </Section>

        <Section title="Connections" meta={focusNode ? `${links.length} links` : `${litCount.toLocaleString()} lit`} active={!!focusNode}
          foot={trail.length ? <button onClick={back} className="text-ash hover:text-halo">← Back to {(backTitle ?? "").slice(0, 24)}</button> : <span>{focusNode ? "Live first, then by edges" : "Top by edges"}</span>}>
          {/* one row per line, each with its own height, so rows never draw over one another */}
          <div className="flex flex-col max-h-[216px] overflow-y-auto pr-1">
            {(focusNode
              ? links.map((l) => ({ id: l.id, k: `${l.dir === "out" ? "→" : "←"}${l.kind.slice(0, 4)}` }))
              : (() => { const seen = new Set<string>(); return (lit ? byRank.filter((n) => lit.has(n.id)) : byRank).filter((n) => { const k = n.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 30).map((n) => ({ id: n.id, k: codes.get(n.id)?.slice(0, 3) ?? "" })); })()
            ).slice(0, 40).map(({ id, k }) => {
              const nd = nodeById.get(id);
              if (!nd) return null;
              return (
                <button key={`${k}:${id}`} onClick={() => go(id)} className="grid grid-cols-[44px_minmax(0,1fr)_44px] items-center gap-2 w-full min-h-[27px] text-left text-bone font-semibold hover:text-halo">
                  <span className="font-mono font-normal text-[12px] text-pewter truncate" title={k}>{k}</span>
                  <span className="truncate min-w-0" title={nd.title}>{nd.title}</span>
                  <Bar v={nd.backlinkCount} max={stats.hubs[0]?.backlinkCount ?? 1} color={color(nd.type)} />
                </button>
              );
            })}
          </div>
        </Section>

        <Section title="Kinds" meta={`${types.length - hidden.size} / ${types.length} shown`} active={mode.kind === "type"}
          foot={<span>Click a row to hide or show it</span>}>
          <div className="flex flex-col max-h-[216px] overflow-y-auto pr-1">
            {types.map((t) => {
              const off = hidden.has(t);
              return (
                <button key={t} onClick={() => setHidden((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; })}
                  aria-pressed={!off}
                  className={"grid grid-cols-[110px_minmax(0,1fr)_44px] items-center gap-2 w-full min-h-[27px] text-left " + (off ? "opacity-40" : "hover:text-halo")}>
                  <span className="truncate font-mono text-[12.5px]" title={kindDir(ATLAS_PALETTE, t)}>{kindDir(ATLAS_PALETTE, t)}</span>
                  <Bar v={stats.kindCounts[t] ?? 0} max={maxType} color={color(t)} />
                  <Num v={stats.kindCounts[t] ?? 0} className="text-right font-mono text-halo" />
                </button>
              );
            })}
          </div>
        </Section>

        <Section title="Graph index" meta="live" active={mode.kind === "type"}
          foot={<span>Sweep = camera azimuth · selected <span className="font-mono font-normal">{activeType ? types.indexOf(activeType) + 1 : 0} / {types.length}</span></span>}>
          <IndexBody bus={bus} types={types} counts={stats.kindCounts} maxType={maxType} activeType={activeType}
            kindCounts={stats.edgeKindCounts} total={graph.nodes.length - hiddenCount} palette={ATLAS_PALETTE}
            edgeKinds={edgeRows.slice(0, 4)} radarOf="estate kinds" onType={(t) => light({ kind: "type", type: t })} />
        </Section>

        <Section title="Console" meta="tail" foot={<span>What the cloud and you did, newest last</span>}>
          <ConsoleBody bus={bus} />
        </Section>

        <Section title="Edge kinds" meta={mode.kind === "edge" ? mode.edge : `${stats.edgeKinds.length} kinds`} active={mode.kind === "edge"}
          foot={<span>Click one to light every asset it joins</span>}>
          {/* plain text toggles, no pills: the lit one is halo with a hairline under it */}
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {stats.edgeKinds.map((k) => {
              const on = mode.kind === "edge" && mode.edge === k;
              return (
                <button key={k} onClick={() => light(on ? { kind: "all" } : { kind: "edge", edge: k })} aria-pressed={on}
                  className={"pb-0.5 border-b font-mono text-[12.5px] whitespace-nowrap " + (on ? "border-[color:var(--halo)] text-halo" : "border-transparent text-ash hover:text-halo")}>
                  {k} <span className="text-pewter tabular-nums">{stats.edgeKindCounts[k]}</span>
                </button>
              );
            })}
          </div>
        </Section>

        <Section title="Kind × source" meta={`${types.length} × ${stats.matrix.themes.length}`} active={mode.kind === "cell"}
          foot={<span>{mode.kind === "cell" ? <><span className="font-mono font-normal">{litCount}</span> assets lit · click again to clear</> : "Scanning cells · click one to light it"}</span>}>
          <MatrixBody matrix={stats.matrix} cellOn={mode.kind === "cell" ? { type: mode.type, tag: mode.source } : null} palette={ATLAS_PALETTE} colPrefix="" relation="seen by" maxRows={7}
            onCell={(t, src) => light(mode.kind === "cell" && mode.type === t && mode.source === src ? { kind: "all" } : { kind: "cell", type: t, source: src })} />
        </Section>

        <Section title="Hubs" meta={`top ${stats.hubs.length}`} foot={<span>By edges · the cursor follows the scanner</span>}>
          <HubsBody bus={bus} hubs={stats.hubs} focus={focus} lit={lit} onGo={go} palette={ATLAS_PALETTE} />
        </Section>
      </div>
    </div>
  );
}
