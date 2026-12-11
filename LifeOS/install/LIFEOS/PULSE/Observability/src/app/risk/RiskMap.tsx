"use client";

// One risk's relations drawn as the same 3D cloud Cortex and Atlas draw, through the shared renderer
// (src/components/cloud/GraphCloud.tsx). Cassandra ISA ISC-42; Pulse ISA ISC-545. Clicking a dot
// focuses it and lights its neighbours; its card opens the thing itself (a Pulse page or the GitHub
// issue). Under the cloud the same relations are listed by system, so every link also works without WebGL.
import { useEffect, useMemo, useRef, useState } from "react";
import { countWord } from "@/lib/count-words";
import dynamic from "next/dynamic";
import { ExternalLink } from "lucide-react";
import { useApi } from "@/lib/api";
import { own } from "@/lib/samples";
import { adjacency, litForFocus, makePalette, type CloudPalette } from "@/components/cloud/cloud-core";
import { THEME_EVENT, resolveColor } from "@/lib/themes";
import { createBus } from "@/components/cloud/live";
import { playbookWords } from "./RiskViews";
import { RISK_LAYOUT, RISK_PALETTE, buildRiskGraph, systemCounts, type Relations, type RiskCloudNode } from "./risk-graph";

const GraphCloud = dynamic(() => import("@/components/cloud/GraphCloud"), { ssr: false });
const LABELS = { name: "CASSANDRA", noun: "links", cluster: "system" } as const;
const SAFE = { top: 8, bottom: 8, side: 8 } as const;
const NONE = new Set<string>();
const NO_CLUSTERS: readonly string[] = [];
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

const color = (k: string) => RISK_PALETTE.byKey[k]?.color ?? RISK_PALETTE.fallback;

function NodeLink({ n, className = "" }: { n: RiskCloudNode; className?: string }) {
  const body = <><span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: color(n.kind) }} /><span className="mono min-w-0 [overflow-wrap:anywhere]">{n.kind === "work" ? n.id : /\.md$/.test(n.raw) ? playbookWords(n.raw) : n.raw}</span>{n.kind !== "life" && n.kind !== "estate" && n.title !== n.raw && <span className="truncate text-ash" data-sensitive data-literal title={n.kind === "work" ? n.title.replace(/^#\d+\s*/, "") : n.title}>{n.kind === "work" ? n.title.replace(/^#\d+\s*/, "") : n.title}</span>}{n.external && <ExternalLink className="w-3 h-3 shrink-0 opacity-60" aria-hidden />}</>;
  const cls = `inline-flex items-center gap-1.5 max-w-full text-[12.5px] text-bone ${className}`;
  if (!n.href) return <span className={`${cls} ${n.resolves === false ? "text-flare" : ""}`} title={n.resolves === false ? "does not resolve" : undefined}>{body}</span>;
  return <a href={n.href} target={n.external ? "_blank" : undefined} rel={n.external ? "noreferrer" : undefined} className={`${cls} underline decoration-slate underline-offset-4 hover:text-halo hover:decoration-[color:var(--halo)]`}>{body}</a>;
}

/** True once the element has come within a screen of the viewport, and from then on: a cloud is only built for a map
 *  someone can see, so opening every row at once does not start a dozen WebGL scenes (F44 ISC-1055). */
function useNearView<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setNear(true); io.disconnect(); } }, { rootMargin: "400px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return [ref, near];
}

export function RiskMap({ id }: { id: string }) {
  const [boxRef, near] = useNearView<HTMLDivElement>();
  const { data, isError } = useApi<Relations>(`/api/cassandra/relations/${id}`, { refetchInterval: 120_000 });
  // Only the reader's own relations are drawn: a sampled risk opens to its mark on the page, never to a map (Pulse ISA F67).
  const mine = own(data);
  const graph = useMemo(() => (mine ? buildRiskGraph(mine) : null), [mine]);
  const byId = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n])), [graph]);
  const adj = useMemo(() => adjacency(graph?.edges ?? []), [graph]);
  const titles = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.title])), [graph]);
  const codes = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.kind === "work" ? n.id : n.raw])), [graph]);
  const bus = useMemo(() => createBus(), []);
  const tick = useThemeTick();
  // the cloud bakes colours into its scene when the graph changes, so a theme change hands it a fresh graph and a resolved palette
  const cloudGraph = useMemo(() => (graph && tick ? { ...graph } : graph), [graph, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const cloudPalette = useMemo(() => resolvePalette(RISK_PALETTE), [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const litRgb = useMemo(() => resolveColor("var(--halo)"), [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const fpsEl = useRef<HTMLSpanElement>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [webgl, setWebgl] = useState(true);
  useEffect(() => { try { const c = document.createElement("canvas"); setWebgl(Boolean(c.getContext("webgl2") || c.getContext("webgl"))); } catch { setWebgl(false); } }, []);

  if (isError) return <p className="text-[13px] text-flare">Relations for {id} are unavailable.</p>;
  if (!data || !graph) return <p className="text-[13px] text-pewter">Mapping {id}…</p>;

  const center = data.center;
  const lit = focus ? litForFocus(focus, adj) : null;
  // a small graph labels everything; a big one labels the centre, its direct links, then by weight
  const ranked = [...graph.nodes].sort((a, b) => Number(b.id === center) - Number(a.id === center) || Number(adj.get(center)?.has(b.id)) - Number(adj.get(center)?.has(a.id)) || b.backlinkCount - a.backlinkCount);
  const labelIds = ranked.slice(0, 14).map((n) => n.id);
  const codeIds = ranked.slice(14, 40).map((n) => n.id);
  const focusNode = focus ? byId.get(focus) ?? null : null;
  const counts = systemCounts(graph.nodes.filter((n) => n.id !== center));
  const card = focusNode && (
    <div className="glass-raised max-w-[280px] rounded-md p-3 text-[13px] text-bone">
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-pewter"><span className="w-1.5 h-1.5 rounded-full" style={{ background: color(focusNode.kind) }} />{RISK_PALETTE.byKey[focusNode.kind]?.label ?? focusNode.kind}{focusNode.tone ? ` · ${focusNode.tone}` : ""}</div>
      <div className="mt-1 leading-snug font-semibold text-halo" data-sensitive>{focusNode.title}</div>
      <div className="mt-1 font-mono text-[12px] text-pewter">{countWord(adj.get(focusNode.id)?.size ?? 0, "link")}</div>
      <div className="mt-2 flex gap-3 font-semibold">
        {focusNode.href && <a href={focusNode.href} target={focusNode.external ? "_blank" : undefined} rel={focusNode.external ? "noreferrer" : undefined} className="underline underline-offset-4 text-halo">Open{focusNode.external ? " issue" : ""} →</a>}
        <button onClick={() => setFocus(null)} className="text-ash hover:text-halo">Close</button>
      </div>
    </div>
  );
  const groups = counts.map((c) => ({ ...c, nodes: graph.nodes.filter((n) => n.kind === c.key || (c.key === "finding" && n.kind === "more")) }));

  return (
    <div data-testid={`risk-map-${id}`} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] font-semibold text-ash">
        <span className="text-pewter">Connected to</span>
        {counts.map((c) => <span key={c.key} className="inline-flex items-center gap-1.5"><span className="w-[5px] h-[5px] rounded-full" style={{ background: c.color }} />{c.label} <span className="mono text-halo font-normal">{c.n}</span></span>)}
        {counts.length === 0 && <span className="text-pewter">nothing yet: no findings, questions, assets or work point at this risk.</span>}
      </div>
      {webgl && graph.nodes.length > 1 && (
        <div ref={boxRef} className="glass-sunken relative rounded-md overflow-hidden" style={{ height: "clamp(320px, 52vh, 520px)" }}>
          {near && <GraphCloud graph={cloudGraph ?? graph} palette={cloudPalette} layout={RISK_LAYOUT} labels={LABELS} layoutKey={`risk-map-v1:${id}`}
            lit={lit} litColor={litRgb} focus={focus} hidden={NONE} fly={focus ? [focus] : null} flyKey={focus ? `f:${focus}` : `all:${id}`}
            labelIds={labelIds} codeIds={codeIds} codes={codes} titles={titles} focusTitle={focusNode?.title ?? null}
            focusCard={card} onPick={setFocus} onBackground={() => setFocus(null)} fpsEl={fpsEl} bus={bus}
            clusterLabels={NO_CLUSTERS} nodeMinSize={3.2} safeArea={SAFE} />}
          <span ref={fpsEl} className="absolute right-3 top-7 text-[11px] mono text-pewter" />
          <span className="absolute right-3 bottom-2 text-[12px] font-semibold text-pewter">Click a dot to trace it · drag to orbit</span>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        {groups.filter((g) => g.key !== "life" || g.nodes.some((n) => n.id !== center)).map((g) => (
          <div key={g.key} className="flex flex-wrap items-baseline gap-1.5">
            <span className="text-[12.5px] font-semibold text-pewter w-28 shrink-0">{g.label}</span>
            {g.nodes.filter((n) => n.id !== center).map((n) => <NodeLink key={n.id} n={n} />)}
          </div>
        ))}
      </div>
    </div>
  );
}
