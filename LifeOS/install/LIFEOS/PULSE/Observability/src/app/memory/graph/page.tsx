"use client";

// Cortex: the whole memory graph as a 3D cloud with instrument panels (Pulse ISA F10).
// Modelled on a "second brain" reference visual, in Pulse's navy and blue. Every node the API returns is drawn (ISC-67); a focus lights its
// neighbours (ISC-68); every panel figure comes from the payload (ISC-70).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { fmtClock } from "@/lib/time";
import { wikiPageUrl } from "@/lib/wiki-links";
import {
  KIND_LABEL, KIND_ORDER, adjacency, litForFocus, matchSpan, panelStats, redactGraph, scanPool, searchHits, shortCodes,
  type MemGraph, type MemNode,
} from "./cloud-model";
import { createBus } from "./live";
import { installCaptureClock } from "./capture-clock";

// ?capture=1 puts the page on a virtual clock for frame-exact recording (ISC-74); a no-op otherwise
installCaptureClock();
import { ConsoleBody, HubsBody, IndexBody, MatrixBody, Num, ScanRecord, ScanTicker, typeColor, typeLabel } from "./LivePanels";
import { Region } from "@/app/atlas/atlasMarks";
import { Gauge, Maximize2, Network, Radio, X } from "lucide-react";
import { escapeStep } from "../memory-nav";
import { BAND_ACCENT, MemorySystemBand } from "../MemoryMarks";
import StaticConstellation from "./StaticConstellation";
import { probeWebGL } from "@/components/cloud/webgl";

// Halo: the cloud is lit in halo white (the instrument); a focus lights its neighbours in bone.
// These stay hex because the WebGL cloud parses them.
const ICE = "var(--halo)";
const FOCUS_LIT = "var(--bone)";
// search hits glow halo white over the dimmed cloud, apart from every type colour
const SEARCH = "var(--halo)";

/**
 * Halo corrections for the shared cloud renderer and panels (src/components/cloud), scoped to
 * this page. Those files belong to the shared layer; until their own pass lands, Cortex puts
 * them on the room from here, without changing what they show or do:
 *  - the cloud keeps its own field (GraphCloud paints --field), so the room never shows behind it (ThemeISA HALO-16);
 *  - the letter-spaced CORTEX watermark goes (it also sat under the no-WebGL sentence);
 *  - the all-caps mono readouts read in sentence case: the census caption, the camera HUD,
 *    the Inspector's scanning line and the Graph index labels (In view, Az, El, Z, Fps).
 */
const CLOUD_HALO_CSS = `
.cx-cloud [class*="tracking-[0.3em]"] { display: none !important; }
.cx-cloud > div > .inset-0.flex.items-center.justify-center { padding: 0 16px; text-align: center; }
@media (min-width: 640px) { .cx-cloud > div > .inset-0.flex.items-center.justify-center { padding: 0 32px; } }
.cx-cloud .left-3.top-2, .cx-cloud .right-3.top-2 { text-transform: lowercase; }
/* The cloud's bottom status line duplicates the header counts and can overlap Full view on narrow screens
   (F67 wave 9), so hide it. The still picture's
   caption is a div and stays. */
.cx-cloud span.left-3.bottom-2 { display: none; }
.cx-cloud .left-3.top-2::first-letter { text-transform: uppercase; }
.cx-scan .text-pewter, .cx-index .text-pewter { text-transform: lowercase; }
.cx-scan .justify-between > span:first-child { text-transform: lowercase; }
.cx-scan .justify-between > span:first-child::first-letter,
.cx-index .justify-between > .text-pewter::first-letter { text-transform: uppercase; }
/* the scanner's chip reads dark like the cluster labels, so it is not the brightest thing on the page */
/* the hub bars stand as tall as the matrix beside them, so the row holds no blank band */
.cx-hubs [class~="h-[112px]"] { height: 164px; }
.cx-cloud .bg-halo.text-abyss { background: color-mix(in srgb, var(--abyss) 82%, transparent) !important; color: var(--halo) !important; box-shadow: inset 0 0 0 1px var(--line-2) !important; }
`;

/** Words in sentence case: Halo has no all-caps labels. */
const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s);

/** A meter: lead track and a fill in the row's colour, a hairline by default, 6 px where it must read under blur. */
function Meter({ v, max, color, thick = false }: { v: number; max: number; color: string; thick?: boolean }) {
  return (
    <span className={"relative block w-full bg-lead " + (thick ? "h-[6px] rounded-full" : "h-[2px] rounded-[1px]")}>
      <span className={"absolute inset-y-0 left-0 motion-safe:transition-[width] motion-safe:duration-700 " + (thick ? "rounded-full" : "rounded-[1px]")}
        style={{ width: `${Math.max(2, (v / Math.max(1, max)) * 100)}%`, background: color }} />
    </span>
  );
}

/**
 * One instrument inside a deck Region: a hairline over it, a heading with a mono count, a pewter footnote. The deck's
 * Region carries the one colour; instruments carry none of their own (F44 ISC-984: eight colours read as noise).
 */
function Deck({ title, meta, active, live, children, foot, bodyClassName = "" }: { title: string; meta?: React.ReactNode; active?: boolean; live?: boolean; children: React.ReactNode; foot?: React.ReactNode; bodyClassName?: string }) {
  return (
    <div data-instrument={title} className="relative flex flex-col min-h-[200px] min-w-0 pt-3 border-t border-line-1">
      {/* the instrument the current mode drives carries the chartreuse tick */}
      <span aria-hidden className="absolute left-0 top-[-1px] h-[2px] w-10 transition-opacity" style={{ background: "var(--hand)", opacity: active ? 1 : 0 }} />
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 mb-2.5 min-w-0">
        <h3 className="text-[15px] leading-[20px] font-bold text-halo min-w-0">{title}</h3>
        <span className="ml-auto inline-flex items-center gap-1.5 font-mono text-[12px] text-pewter">{live && <span aria-hidden className="inline-block w-1.5 h-1.5 rounded-full bg-halo opacity-80" />}{meta}</span>
      </div>
      <div className={"flex-1 min-h-0 min-w-0 text-[12.5px] text-ash " + bodyClassName}>{children}</div>
      {foot && <footer className="mt-3 text-[12.5px] font-semibold text-pewter break-words">{foot}</footer>}
    </div>
  );
}

/** Connections rows shown before "Show all", at every width: the list grows instead of scrolling inside its panel,
 * so it always ends on a whole row (F44 ISC-983: a scrolled row was cut by the panel's edge at 1920). */
const CONN_ROWS = 7;

/** Every type's share of the graph as one stacked bar in the type colours; a hidden type drops out of it. */
function TypeShare({ types, counts, hidden }: { types: string[]; counts: Record<string, number>; hidden: Set<string> }) {
  const shown = types.filter((t) => !hidden.has(t) && (counts[t] ?? 0) > 0);
  const total = Math.max(1, shown.reduce((n, t) => n + (counts[t] ?? 0), 0));
  return (
    <div role="img" aria-label={"Share of the graph by type: " + shown.map((t) => typeLabel(t) + " " + (counts[t] ?? 0)).join(", ")}
      className="flex h-[8px] w-full rounded-full overflow-hidden gap-[2px] mb-3">
      {shown.map((t) => <span key={t} title={typeLabel(t) + ": " + (counts[t] ?? 0).toLocaleString()} style={{ width: ((counts[t] ?? 0) / total) * 100 + "%", background: typeColor(t) }} />)}
    </div>
  );
}

const CortexCloud = dynamic(() => import("./CortexCloud"), { ssr: false });


// Every silo's nodes are wiki-indexed, so a focused node can open as a note.
function noteUrl(node: MemNode): string | null {
  if (node.silo === "work") return wikiPageUrl("isa", node.id.replace(/^work:/, ""));
  if (node.silo === "wisdom") return wikiPageUrl("wisdom", node.id);
  if (node.silo === "lesson" || node.silo === "synthesis") return wikiPageUrl("lesson", node.id);
  if (node.silo === "knowledge" && node.type) return wikiPageUrl(node.type, node.id);
  return null;
}

type Mode =
  | { kind: "all" }
  | { kind: "type"; type: string }
  | { kind: "theme"; tag: string }
  | { kind: "cell"; type: string; tag: string };

export default function CortexPage() {
  // ?redact=1 is the showcase view: real structure, every name and title replaced by its type code (ISC-73). The server
  // redacts that answer before it sends it, so the page learns the mode first (null until then) and fetches only the
  // answer it will draw: a showcase never loads the full graph, not even for a moment (rc review, 2026-12-07).
  const [redact, setRedact] = useState<boolean | null>(null);
  useEffect(() => { setRedact(new URLSearchParams(window.location.search).get("redact") === "1"); }, []);
  const { data, isLoading, isError, error } = useApi<MemGraph>(redact ? "/api/memory/graph?redact=1" : "/api/memory/graph", { staleTime: 60_000, enabled: redact !== null });
  // A graph never built draws the shipped sample under its mark (Pulse ISA F67). Its notes do not exist, so a focused
  // sample node offers no "Open note", and its build time is never read as the reader's graph freshness.
  const sample = sampleOf(data);
  // every sampled card says so in its own header; the setup action stands once, under the page title
  const sampleChip = sample ? <SampleMark sample={sample} compact /> : undefined;
  // focus and its back-trail move together in one pure update
  const [ft, setFt] = useState<{ focus: string | null; trail: string[] }>({ focus: null, trail: [] });
  const focus = ft.focus, trail = ft.trail;
  const setFocus = useCallback((f: string | null) => setFt((p) => ({ ...p, focus: f })), []);
  const setTrail = useCallback((t: string[]) => setFt((p) => ({ ...p, trail: t })), []);
  const [mode, setMode] = useState<Mode>({ kind: "all" });
  // the Connections list shows its first rows and opens to all of them, instead of scrolling inside its panel
  const [allLinks, setAllLinks] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  // the cloud follows the query a beat after typing stops, so the camera does not chase every keystroke
  const [sq, setSq] = useState("");
  useEffect(() => { const t = setTimeout(() => setSq(q), q.trim() ? 220 : 0); return () => clearTimeout(t); }, [q]);
  const [sel, setSel] = useState(0);
  useEffect(() => setSel(0), [q]);
  const [now, setNow] = useState(() => new Date());
  const fpsEl = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // the full view: the same cloud, lifted to fill the window, so the scene and layout are never rebuilt (ISC-1138)
  const [full, setFull] = useState(false);
  const fullRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // the camera reframes once the box has its new size (two frames on, after the cloud's resize), so the cloud fills the view
  const [fullFrame, setFullFrame] = useState(0);
  const fullSeen = useRef(false);
  useEffect(() => {
    if (!fullSeen.current) { fullSeen.current = true; return; }
    let b = 0;
    const a = requestAnimationFrame(() => { b = requestAnimationFrame(() => setFullFrame((n) => n + 1)); });
    return () => { cancelAnimationFrame(a); cancelAnimationFrame(b); };
  }, [full]);
  useEffect(() => {
    if (!full) return;
    const html = document.documentElement, prev = html.style.overflow;
    html.style.overflow = "hidden";
    closeRef.current?.focus({ preventScroll: true });
    return () => { html.style.overflow = prev; };
  }, [full]);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000); // not-data: header clock
    return () => clearInterval(t);
  }, []);

  // The browser pass stays as a second line: a sample graph (F67) is laid over in the browser, after the server's pass,
  // and redacting an already redacted graph changes nothing a reader sees.
  const graph = useMemo(() => (data ? (redact ? redactGraph(data) : data) : null), [data, redact]);
  const nodeById = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n])), [graph]);
  const adj = useMemo(() => adjacency(graph?.edges ?? []), [graph]);
  const stats = useMemo(() => (graph ? panelStats(graph, { themeCols: 8, hubN: 40 }) : null), [graph]);
  const codes = useMemo(() => shortCodes(graph?.nodes ?? []), [graph]);
  const titles = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.title])), [graph]);
  const byRank = useMemo(() => [...(graph?.nodes ?? [])].sort((a, b) => b.pagerank - a.pagerank), [graph]);
  const backlinks = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.backlinkCount])), [graph]);
  const bus = useMemo(() => createBus(), []);
  // null until the page has looked: the cloud mounts only where WebGL starts, the still picture everywhere else
  const [webgl, setWebgl] = useState<boolean | null>(null);
  // probeWebGL asks for WebGL2 (all Three draws on) and releases its probe context; a cloud that still cannot start, or
  // loses its context while drawing (a busy GPU), hands back to the still picture through onNoGl.
  useEffect(() => { setWebgl(probeWebGL()); }, []);
  // the console opens on what was read, so it never starts as a bare cursor
  const opened = useRef(false);
  useEffect(() => {
    if (!graph || !stats || opened.current) return;
    opened.current = true;
    const top = stats.matrix.types.map((t) => [t, stats.typeCounts[t] ?? 0] as const).sort((a, b) => b[1] - a[1])[0];
    bus.event("LOADER", `${graph.nodes.length.toLocaleString()} records and ${graph.edges.length.toLocaleString()} links`);
    if (top) bus.event("TYPE", `${stats.matrix.types.length} types, the most ${typeLabel(top[0]).toLowerCase()} (${top[1]})`);
    if (stats.themes[0]) bus.event("THEME", `${stats.themes.length} themes, the widest #${stats.themes[0].tag} (${stats.themes[0].count})`);
  }, [graph, stats, bus]);

  const go = useCallback((id: string) => {
    setFt((p) => ({ focus: id, trail: p.focus && p.focus !== id ? [...p.trail, p.focus] : p.trail }));
    setQ("");
  }, []);
  const back = () => setFt((p) => { const t = [...p.trail]; const prev = t.pop() ?? null; return { focus: prev, trail: t }; });
  const clear = () => { setFt({ focus: null, trail: [] }); setMode({ kind: "all" }); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const typing = el === inputRef.current || el === fullRef.current;
      const inField = typing || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || !!el?.isContentEditable;
      if (e.key === "/" && !typing) { e.preventDefault(); (full ? fullRef : inputRef).current?.focus(); }
      if ((e.key === "f" || e.key === "F") && !inField && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setFull((v) => !v); }
      if (e.key === "Escape") {
        const step = escapeStep({ query: q, full, focused: !!ft.focus, modeAll: mode.kind === "all" });
        if (step === "clear-query") { setQ(""); if (typing) el?.blur(); }
        else if (step === "clear-focus") clear();
        else if (step === "close-full") setFull(false);
      }
      if (e.key === "Backspace" && !typing) { e.preventDefault(); back(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [q, full, ft.focus, mode.kind]);

  const hits = useMemo(() => searchHits(byRank, sq), [byRank, sq]);
  const searching = sq.trim().replace(/^#/, "").length >= 2;

  // What is lit, in what colour, and what the camera frames
  const { lit, litColor, fly, flyKey, modeLabel } = useMemo(() => {
    if (!graph) return { lit: null, litColor: ICE, fly: null, flyKey: "none", modeLabel: "LOADING" };
    if (focus) return { lit: litForFocus(focus, adj), litColor: FOCUS_LIT, fly: [focus], flyKey: `f:${focus}`, modeLabel: "FOCUS" };
    if (searching) { const ids = hits.map((n) => n.id); return { lit: new Set(ids), litColor: SEARCH, fly: ids.length ? ids : null, flyKey: `s:${sq}`, modeLabel: "SEARCH" }; }
    const match = (pred: (n: MemNode) => boolean) => new Set(graph.nodes.filter(pred).map((n) => n.id));
    const hasTag = (n: MemNode, t: string) => n.tags.some((x) => x.toLowerCase() === t);
    if (mode.kind === "cell") { const s = match((n) => n.type === mode.type && hasTag(n, mode.tag)); return { lit: s, litColor: typeColor(mode.type), fly: [...s], flyKey: `c:${mode.type}:${mode.tag}`, modeLabel: "MATRIX" }; }
    if (mode.kind === "theme") { const s = match((n) => hasTag(n, mode.tag)); return { lit: s, litColor: ICE, fly: [...s], flyKey: `t:${mode.tag}`, modeLabel: "THEME" }; }
    if (mode.kind === "type") { const s = match((n) => n.type === mode.type); return { lit: s, litColor: typeColor(mode.type), fly: [...s], flyKey: `y:${mode.type}`, modeLabel: typeLabel(mode.type).toUpperCase() }; }
    return { lit: null, litColor: ICE, fly: null, flyKey: `all:${[...hidden].join(",")}`, modeLabel: "CONSTELLATION" };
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
    if (!graph) return;
    if (firstMode.current) { firstMode.current = false; return; } // the opening view is not something anyone did
    if (focus) { const nd = nodeById.get(focus); bus.event("FOCUS", `${(nd?.title ?? focus).slice(0, 30)} · ${adj.get(focus)?.size ?? 0} links`); return; }
    if (mode.kind === "type") bus.event("TYPE", `${typeLabel(mode.type).toLowerCase()} lit · ${lit?.size ?? 0} items`);
    else if (mode.kind === "theme") bus.event("THEME", `#${mode.tag} lit · ${lit?.size ?? 0} items`);
    else if (mode.kind === "cell") bus.event("MATRIX", `${typeLabel(mode.type).toLowerCase()} × #${mode.tag} · ${lit?.size ?? 0} items`);
    else bus.event("CLEAR", "constellation · whole memory");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, focus, mode]);
  useEffect(() => {
    if (searching) bus.event("SEARCH", `"${sq.trim().slice(0, 24)}" · ${hits.length.toLocaleString()} ${hits.length === 1 ? "match" : "matches"}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sq]);
  useEffect(() => {
    for (const t of hidden) if (!prevHidden.current.has(t)) bus.event("HIDE", `${typeLabel(t).toLowerCase()} hidden`);
    for (const t of prevHidden.current) if (!hidden.has(t)) bus.event("SHOW", `${typeLabel(t).toLowerCase()} shown`);
    prevHidden.current = hidden;
  }, [hidden, bus]);

  const allResults = useMemo(() => searchHits(byRank, q), [q, byRank]);
  const results = allResults.slice(0, 8);
  const rankOf = useMemo(() => new Map(byRank.map((n, i) => [n.id, i + 1])), [byRank]);

  if (isError) {
    return (
      <div className="flex items-center justify-center px-6 text-center h-full min-h-[320px]">
        <div className="text-[14px] font-semibold text-flare">Cortex could not read <span className="font-mono text-[13px]">/api/memory/graph</span> · <span className="font-mono text-[13px]">{String((error as Error | null)?.message ?? "no answer")}</span></div>
      </div>
    );
  }
  if (graph && graph.nodes.length === 0) {
    return (
      <div className="px-6 py-10 max-w-3xl mx-auto min-h-[320px]">
        <EmptyStateGuide
          section="Cortex"
          description="Cortex draws everything the system remembers (people, companies, ideas, research, lessons) as one connected cloud. It appears here once there are notes to connect."
          hideInterview
          daPromptExample="help me start my memory archive"
        />
      </div>
    );
  }
  if (isLoading || !graph || !stats) {
    return (
      <div className="flex items-center justify-center h-full min-h-[320px]">
        <div className="text-[14px] font-semibold text-ash">Reading the memory graph…</div>
      </div>
    );
  }

  const focusNode = focus ? nodeById.get(focus) ?? null : null;
  const neighbors = focus ? [...(adj.get(focus) ?? new Map()).entries()] : [];
  const types = stats.matrix.types;
  const maxType = Math.max(...types.map((t) => stats.typeCounts[t] ?? 0));
  const maxKind = Math.max(1, ...Object.values(stats.kindCounts));
  const themes = stats.themes.slice(0, 16);
  const activeTheme = mode.kind === "theme" || mode.kind === "cell" ? mode.tag : null;
  const activeType = mode.kind === "type" || mode.kind === "cell" ? mode.type : null;
  const litCount = lit?.size ?? 0;
  const scanIds = scanPool(byRank, lit, hidden, stats.hubs);
  const hiddenCount = graph.nodes.filter((n) => hidden.has(n.type)).length;
  // Connections: a focus's links by kind then rank, or the top of the lit set (or the whole graph) by rank, one row per title
  const connRows = (focusNode
    ? KIND_ORDER.flatMap((k) => neighbors.filter(([, kind]) => kind === k).map(([id]) => ({ id, k })).sort((a, b) => (nodeById.get(b.id)?.pagerank ?? 0) - (nodeById.get(a.id)?.pagerank ?? 0)))
    : (() => { const seen = new Set<string>(); return (lit ? byRank.filter((n) => lit.has(n.id)) : byRank).filter((n) => { const k = n.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 30).map((n) => ({ id: n.id, k: "" })); })()
  ).slice(0, 40).filter(({ id }) => nodeById.has(id));

  // the focus card: what the node is, how it sits in the graph, and where you can go from it
  const topLinks = focusNode ? KIND_ORDER.flatMap((k) => neighbors.filter(([, kind]) => kind === k).map(([id]) => ({ id, k })))
    .sort((a, b) => (nodeById.get(b.id)?.pagerank ?? 0) - (nodeById.get(a.id)?.pagerank ?? 0)).slice(0, 4) : [];
  const card = focusNode && (() => {
    const tc = typeColor(focusNode.type);
    return (
      <div className="relative w-[288px] max-w-[calc(100vw-32px)] glass-raised rounded-lg overflow-hidden">
        <div className="h-[2px]" style={{ background: tc }} />
        <div className="px-3.5 pt-2.5 pb-3">
          <div className="flex items-center gap-2 text-[12.5px] font-semibold">
            <span className="w-2 h-2 rounded-full" style={{ background: tc }} />
            <span style={{ color: tc }}>{typeLabel(focusNode.type)}</span>
            <span className="font-mono text-[12px] font-normal text-pewter">{codes.get(focusNode.id)}</span>
            <button onClick={clear} aria-label="Close" className="ml-auto text-ash hover:text-halo text-[16px] leading-none">×</button>
          </div>
          <div className="mt-1.5 text-[15.5px] font-bold text-halo leading-snug">{focusNode.title}</div>
          <div className="mt-2.5 grid grid-cols-3 border-y border-line-1 divide-x divide-line-1">
            {[["Links", neighbors.length], ["Degree", focusNode.backlinkCount], ["Rank", `#${rankOf.get(focusNode.id) ?? "–"}`]].map(([k, v]) => (
              <div key={String(k)} className="px-2 py-1.5 first:pl-0">
                <div className="text-[12px] font-semibold text-pewter">{k}</div>
                <div className="font-mono text-[14px] tabular-nums text-halo">{typeof v === "number" ? v.toLocaleString() : v}</div>
              </div>
            ))}
          </div>
          {focusNode.tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-x-2.5 gap-y-1">
              {focusNode.tags.slice(0, 5).map((t) => (
                <button key={t} onClick={() => { setFt({ focus: null, trail: [] }); setMode({ kind: "theme", tag: t.toLowerCase() }); }}
                  className="font-mono text-[12px] text-ash hover:text-halo underline-offset-2 hover:underline">#{t.toLowerCase()}</button>
              ))}
            </div>
          )}
          {topLinks.length > 0 && (
            <div className="mt-2.5">
              <div className="text-[12px] font-semibold text-pewter mb-1">Jump to a link</div>
              {topLinks.map(({ id, k }) => {
                const nd = nodeById.get(id);
                if (!nd) return null;
                return (
                  <button key={id} onClick={() => go(id)} className="group flex items-center gap-2 w-full text-left py-[4px] px-1 -mx-1 rounded-sm hover:bg-surface-3">
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: typeColor(nd.type) }} />
                    <span className="min-w-0 flex-1 break-words sm:truncate text-[13.5px] font-medium text-bone group-hover:text-halo" title={nd.title}>{nd.title}</span>
                    <span className="text-[12px] text-pewter">{KIND_LABEL[k] ?? k}</span>
                    <span className="text-halo opacity-0 group-hover:opacity-100">→</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="mt-2.5 pt-2 border-t border-line-1 flex items-center justify-between text-[12.5px] font-semibold">
            {trail.length ? <button onClick={back} className="text-ash hover:text-halo truncate max-w-[60%]">← {(titles.get(trail[trail.length - 1]) ?? "").slice(0, 20)}</button> : <span className="text-pewter">Esc closes</span>}
            {!sample && noteUrl(focusNode) ? <Link href={noteUrl(focusNode)!} className="text-halo hover:underline underline-offset-2">Open note ↗</Link> : <span className="text-pewter">Click space to close</span>}
          </div>
        </div>
      </div>
    );
  })();

  // the type tabs, the search keys and the match list are shared by the inline view and the full view
  const tabButtons = [{ key: "all", label: "All" }, ...types.map((t) => ({ key: t, label: typeLabel(t) }))].map((t) => {
              const on = t.key === "all" ? mode.kind === "all" && !focus : activeType === t.key && !focus;
              return (
                <button key={t.key} onClick={() => { setFocus(null); setTrail([]); setMode(t.key === "all" ? { kind: "all" } : { kind: "type", type: t.key }); }}
                  className={"flex items-center gap-1.5 px-2.5 py-2 -mb-px whitespace-nowrap border-b-2 text-[14px] transition-colors " + (on ? "border-hand text-hand font-bold" : "border-transparent font-semibold text-ash hover:text-halo")}>
                  {t.key !== "all" && <span className="w-1.5 h-1.5 rounded-full" style={{ background: typeColor(t.key), opacity: on ? 1 : 0.6 }} />}
                  {t.label}
                </button>
              );
            });
  const searchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && results.length) { e.preventDefault(); setSel((i) => (i + 1) % results.length); }
    if (e.key === "ArrowUp" && results.length) { e.preventDefault(); setSel((i) => (i - 1 + results.length) % results.length); }
    if (e.key === "Enter" && results[sel]) { go(results[sel].id); e.currentTarget.blur(); }
  };
  const resultsList = (where: string) => (
    <div className={where}>
      <div className="flex items-center justify-between gap-3 px-3.5 pt-2 pb-1.5 text-[12.5px] font-semibold text-pewter border-b border-line-1">
        <span><span className="font-mono text-halo">{allResults.length.toLocaleString()}</span> {allResults.length === 1 ? "match" : "matches"} lit in the cloud</span>
        <span className="hidden sm:inline">↑↓ pick · Enter fly</span>
      </div>
      {results.map((r, i) => {
        const [a, m, b] = matchSpan(r.title, q);
        const tagHit = !m ? r.tags.find((t) => t.toLowerCase().startsWith(q.trim().replace(/^#/, "").toLowerCase())) : undefined;
        return (
          <button key={r.id} onMouseEnter={() => setSel(i)} onClick={() => { go(r.id); (document.activeElement as HTMLElement | null)?.blur(); }}
            className={"relative flex items-center gap-2.5 w-full text-left px-3.5 py-[6px] text-[14px] " + (i === sel ? "bg-surface-3 text-halo" : "text-bone")}>
            {i === sel && <span className="absolute left-0 top-0 bottom-0 w-[2px] bg-hand" />}
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: typeColor(r.type) }} />
            <span className="truncate flex-1 font-medium">{a}{m && <span className="text-abyss bg-halo px-[1px] rounded-[2px]">{m}</span>}{b}{tagHit && <span className="ml-2 font-mono text-[12px] text-halo">#{tagHit.toLowerCase()}</span>}</span>
            <span className="hidden sm:inline text-[12.5px] font-semibold" style={{ color: typeColor(r.type) }}>{typeLabel(r.type)}</span>
            <span className="w-[68px] text-right font-mono text-[12px] text-pewter tabular-nums">{r.backlinkCount} links</span>
          </button>
        );
      })}
    </div>
  );
  const matchCount = q.trim().replace(/^#/, "").length >= 2 && (
    <span className={"font-mono text-[12.5px] tabular-nums whitespace-nowrap " + (allResults.length ? "text-halo" : "text-pewter")}>
      {allResults.length ? `${allResults.length.toLocaleString()} lit` : "No match"}
    </span>
  );

  // the full view's own bar: title, search, how to drive it, the type tabs and the way out
  const fullBar = (
    <div className="relative z-10 shrink-0 px-3 sm:px-5 pt-2.5 border-b border-line-1" style={{ background: "var(--abyss)" }}>
      <div className="flex items-center gap-3 min-w-0">
        <h2 className="shrink-0 font-sans font-light text-[20px] text-halo">Cortex</h2>
        <span className="hidden md:inline shrink-0 font-mono text-[12.5px] text-pewter">{graph.nodes.length.toLocaleString()} nodes · {graph.edges.length.toLocaleString()} links</span>
        <div className="relative flex-1 min-w-0 max-w-[560px] flex items-center gap-2 px-3 h-9 rounded-md border border-line-2" style={{ background: "var(--field)" }}>
          <span className="font-mono text-ash text-[14px]">{">"}</span>
          <input ref={fullRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={searchKey}
            placeholder="Search names, titles or #themes" aria-label="Search memory"
            className="flex-1 min-w-0 bg-transparent outline-none font-sans text-[14.5px] font-medium text-halo placeholder:text-pewter caret-halo" />
          {matchCount}
          {results.length > 0 && resultsList("absolute left-0 right-0 sm:right-auto sm:w-[540px] top-full mt-1.5 z-30 glass-raised rounded-lg overflow-hidden")}
        </div>
        <span className="hidden xl:inline text-[12.5px] font-semibold text-pewter whitespace-nowrap">Drag to orbit · scroll to zoom · click a point · Esc steps back</span>
        <button ref={closeRef} type="button" onClick={() => setFull(false)} aria-label="Close the full view"
          className="ml-auto shrink-0 inline-flex items-center gap-1.5 h-9 px-3 rounded-md border border-line-2 text-[13px] font-semibold text-ash hover:text-halo hover:border-line-1">
          <X size={15} aria-hidden /> Close
        </button>
      </div>
      <div className="flex flex-wrap items-stretch gap-0 mt-1">{tabButtons}</div>
    </div>
  );

  return (
    <div className="flex flex-col text-bone min-h-screen" data-sampled={sample ? "" : undefined}>
      <style>{CLOUD_HALO_CSS}</style>
      {/* page heading: Jura title, mono census, the local clock — straight on the room, no band */}
      <div className="flex items-end justify-between gap-4 px-4 sm:px-8 pt-5 pb-3">
        <div className="min-w-0">
          <h1 className="font-sans font-light text-[26px] sm:text-[30px] leading-[1.15] text-halo">Cortex <span className="text-ash">/ Memory graph</span></h1>
          {sample && <SampleMark sample={sample} className="mt-2" />}
          <div className="mt-1.5 font-mono text-[12.5px] text-ash sm:truncate">
            {types.length} types <span className="text-pewter">/</span> {(graph.themes?.length ?? stats.themes.length)} themes <span className="text-pewter">/</span> {graph.nodes.length.toLocaleString()} nodes <span className="text-pewter">/</span> {graph.edges.length.toLocaleString()} links
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[12.5px] font-semibold text-pewter">Local</div>
          {/* the clock alone: the cloud's frame rate is a developer reading, not something a reader needs (Pulse ISA F67) */}
          <div className="font-mono text-[15px] tabular-nums text-halo">{fmtClock(now)}</div>
        </div>
      </div>

      {/* instrument panels — live readings of the cloud and the payload (ISC-70, ISC-72) */}
      <ScanTicker bus={bus} pool={scanIds} active={!focus} titles={titles} codes={codes} backlinks={backlinks} />
      <div className="flex flex-col gap-6 px-4 sm:px-8 pt-4 min-w-0">
        <Region name="memory-constellation" accent={BAND_ACCENT} icon={<Network size={16} />} title="Constellation"
          meta={`${graph.nodes.length.toLocaleString()} records · ${graph.edges.length.toLocaleString()} links`} actions={sampleChip}>
          {/* type tabs: text tabs, the current one chartreuse with a 2 px underline; they wrap on a
              phone instead of scrolling, so no tab is ever cut at the edge */}
          <div className="flex flex-wrap items-stretch gap-0 border-b border-line-1 -mt-1">
            {tabButtons}
            <div className="ml-auto hidden md:flex items-center px-4 font-mono text-[12.5px] text-pewter whitespace-nowrap">
              {">"} {focusNode ? `focus ${focusNode.id.slice(0, 36)}` : modeLabel.toLowerCase()}{litCount ? ` · ${litCount.toLocaleString()} lit` : ""}
            </div>
          </div>

          <div className="grid gap-6 grid-cols-1 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-start min-w-0">
          {/* the cloud: an opaque field inset in the card, sized by the card, not by what the viewport has left.
              Full view lifts this same box to fill the window, so the WebGL scene is never rebuilt (ISC-1138). */}
          <div className={full ? "fixed inset-0 z-[100] flex flex-col" : "relative min-w-0 h-[360px] sm:h-[420px] xl:h-[460px]"}
            style={full ? { background: "var(--field)" } : undefined}
            role={full ? "dialog" : undefined} aria-modal={full ? true : undefined} aria-label={full ? "Cortex, full view" : undefined} data-cortex-full={full ? "1" : "0"}>
          {full && fullBar}
          <div className={"cx-cloud relative min-w-0 overflow-hidden " + (full ? "flex-1 min-h-0" : "h-full rounded-lg border border-line-1")}>
            {webgl === false ? (
              <StaticConstellation graph={graph} lit={lit} focus={focus} hidden={hidden} labelIds={labelIds} onPick={go} onBackground={() => setFt({ focus: null, trail: [] })} />
            ) : webgl ? (
            <CortexCloud graph={graph} lit={lit} litColor={litColor} focus={focus} hidden={hidden} fly={fly} flyKey={flyKey + "#" + fullFrame}
              labelIds={labelIds} codeIds={[]} codes={codes} titles={titles} focusTitle={focusNode?.title ?? null}
              focusCard={card} onPick={go} onBackground={() => setFt({ focus: null, trail: [] })} onNoGl={() => setWebgl(false)} fpsEl={fpsEl} bus={bus} />
            ) : null}
            {webgl === false && card && <div className="absolute right-3 top-3 z-10">{card}</div>}
            {!full && webgl !== false && (
              <button type="button" onClick={() => setFull(true)} aria-label="Open the full view" title="Full view (F)"
                className="absolute right-3 bottom-3 z-10 inline-flex items-center gap-1.5 h-9 px-3 rounded-md border border-line-2 text-[13px] font-semibold text-ash hover:text-halo hover:border-line-1"
                style={{ background: "color-mix(in srgb, var(--abyss) 82%, transparent)" }}>
                <Maximize2 size={14} aria-hidden /> Full view
              </button>
            )}
          </div>
          </div>
          <Deck title="Types" meta={`${types.length - hidden.size} / ${types.length} shown`} active={mode.kind === "type"}
            foot={<span>Click a row to hide or show it</span>}>
            <div className="space-y-[2px]">
              <TypeShare types={types} counts={stats.typeCounts} hidden={hidden} />
              {types.map((t) => {
                const off = hidden.has(t);
                return (
                  <button key={t} onClick={() => setHidden((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; })}
                    className={"grid grid-cols-[8px_96px_minmax(0,1fr)_56px] items-center gap-2.5 w-full min-h-[30px] text-left " + (off ? "opacity-35" : "text-bone hover:text-halo")}>
                    <span className="w-2 h-2 rounded-full" style={{ background: typeColor(t) }} />
                    <span className="truncate text-[13.5px] font-medium">{typeLabel(t)}</span>
                    <Meter thick v={stats.typeCounts[t] ?? 0} max={maxType} color={typeColor(t)} />
                    <Num v={stats.typeCounts[t] ?? 0} className="text-right font-mono text-[13px] text-halo" />
                  </button>
                );
              })}
            </div>
          </Deck>
          </div>
          {/* command line */}
          <div className="relative flex items-center gap-3 pt-3 border-t border-line-1">
            <span className="font-mono text-ash text-[15px]">{">"}</span>
            <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)}
              onKeyDown={searchKey}
              placeholder="Search names, titles or #themes"
              aria-label="Search memory"
              className="flex-1 min-w-0 bg-transparent outline-none font-sans text-[15px] font-medium text-halo placeholder:text-pewter caret-halo" />
            {matchCount}
            <span className="hidden md:inline text-[12.5px] font-semibold text-pewter whitespace-nowrap">/ to type · Esc clears</span>
            <span className="hidden sm:inline-flex items-center gap-1.5 text-[12.5px] font-bold whitespace-nowrap" style={{ color: litColor }}>
              <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: litColor }} />{sentence(modeLabel)}
            </span>
            {results.length > 0 && resultsList("absolute left-0 right-0 sm:right-auto sm:w-[540px] bottom-full mb-1.5 z-30 glass-raised rounded-lg overflow-hidden")}
          </div>

        </Region>
        <Region name="memory-holds" accent={BAND_ACCENT} icon={<Gauge size={16} />} title="What the graph holds" meta={`${types.length} types · ${themes.length} themes · top ${stats.hubs.length} hubs`} actions={sampleChip}>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-8 gap-y-6 min-w-0">
            <Deck title="Hubs" meta={`top ${stats.hubs.length}`} live bodyClassName="cx-hubs" foot={<span>The most cited records · the cursor follows the reader</span>}>
              <HubsBody bus={bus} hubs={stats.hubs} focus={focus} lit={lit} onGo={go} />
            </Deck>
            <Deck title="Themes" meta={activeTheme ? `#${activeTheme}`.slice(0, 18) : `${themes.length} tags`} active={mode.kind === "theme"}
              foot={<span>A theme is a tag running through your notes</span>}>
              <div className="grid grid-cols-1 gap-y-[3px]">
                {themes.slice(0, 10).map((t) => {
                  const on = activeTheme === t.tag && mode.kind === "theme";
                  return (
                    <button key={t.tag} onClick={() => { setFocus(null); setTrail([]); setMode(on ? { kind: "all" } : { kind: "theme", tag: t.tag }); }}
                      className={"grid grid-cols-[minmax(0,92px)_minmax(0,1fr)_28px] items-center gap-2.5 min-h-[20px] text-left text-[13.5px] " + (on ? "text-hand font-bold" : "font-medium text-bone hover:text-halo")}>
                      <span className="truncate">#{t.tag}</span>
                      <Meter v={t.count} max={themes[0]?.count ?? 1} color={on ? "var(--hand)" : "var(--ash)"} />
                      <span className="font-mono text-[12px] text-pewter tabular-nums text-right">{t.count}</span>
                    </button>
                  );
                })}
                {themes.length > 10 && <div className="pt-1 text-[12px] text-pewter">and {themes.length - 10} more</div>}
              </div>
            </Deck>

            <Deck title="Type × theme" meta={`${types.length} × ${stats.matrix.themes.length}`} live active={mode.kind === "cell"}
              foot={<span>{mode.kind === "cell" ? <><span className="font-mono font-normal">{litCount}</span> items lit · click again to clear</> : "Scanning cells · click one to light it"}</span>}>
              <MatrixBody stats={stats} cellOn={mode.kind === "cell" ? { type: mode.type, tag: mode.tag } : null}
                onCell={(t, tag) => { setFocus(null); setTrail([]); setMode(mode.kind === "cell" && mode.type === t && mode.tag === tag ? { kind: "all" } : { kind: "cell", type: t, tag }); }} />
            </Deck>

          </div>
        </Region>
        <Region name="memory-live" accent={BAND_ACCENT} icon={<Radio size={16} />} title="Live readings" meta={focusNode ? "tracing a note" : "reading the graph"} actions={sampleChip}>
          {/* two instruments a row until the screen is wide enough for four whole ones: at four a row, 1440 cut every title (F67) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 min-[1800px]:grid-cols-4 gap-x-8 gap-y-6 min-w-0">
            <Deck title="Inspector" meta={focusNode ? "trace" : "scan"} active={!!focusNode} live={!focusNode} bodyClassName="cx-scan"
              foot={focusNode ? <span><span className="font-mono font-normal">{codes.get(focusNode.id)}</span> · rank by PageRank</span> : <span>{lit ? "Reading the lit set" : "Reading the most cited records"} · click any point</span>}>
              {focusNode ? (
                <div className="space-y-1.5">
                  <div className="text-[15px] font-bold text-halo leading-snug">{focusNode.title}</div>
                  <div><span className="text-pewter font-semibold">Type </span><span className="font-semibold" style={{ color: typeColor(focusNode.type) }}>{typeLabel(focusNode.type)}</span><span className="text-pewter font-semibold"> · Silo </span><span className="font-mono text-bone">{focusNode.silo}</span></div>
                  <div><span className="text-pewter font-semibold">Links </span><span className="font-mono text-halo">{neighbors.length}</span> <span className="text-pewter font-semibold">· Degree </span><span className="font-mono text-halo">{focusNode.backlinkCount}</span></div>
                  <div className="flex flex-wrap gap-x-2.5 gap-y-1">
                    {focusNode.tags.slice(0, 8).map((t) => (
                      <button key={t} onClick={() => { setFocus(null); setTrail([]); setMode({ kind: "theme", tag: t.toLowerCase() }); }} className="font-mono text-[12px] text-ash hover:text-halo hover:underline underline-offset-2">#{t.toLowerCase()}</button>
                    ))}
                  </div>
                  {!sample && noteUrl(focusNode) && <Link href={noteUrl(focusNode)!} className="inline-block font-semibold text-halo hover:underline underline-offset-2">Open note ↗</Link>}
                </div>
              ) : (
                <ScanRecord bus={bus} nodeById={nodeById} codes={codes} degree={(id) => adj.get(id)?.size ?? 0}
                  neighbors={(id) => [...(adj.get(id)?.keys() ?? [])].sort((a, b) => (nodeById.get(b)?.pagerank ?? 0) - (nodeById.get(a)?.pagerank ?? 0))} />
              )}
            </Deck>

            <Deck title="Connections" meta={focusNode ? `${neighbors.length} links` : lit ? `${litCount.toLocaleString()} lit` : `top ${connRows.length}`} active={!!focusNode}
              foot={trail.length ? <button onClick={back} className="text-ash hover:text-halo">← Back to {(titles.get(trail[trail.length - 1]) ?? "").slice(0, 24)}</button> : <span>{focusNode ? "By kind, then rank" : "Top by rank"}</span>}>
              <div id="cx-connections" className="space-y-[2px] pr-1">
                {connRows.map(({ id, k }, i) => {
                  const nd = nodeById.get(id);
                  if (!nd) return null;
                  return (
                    <button key={`${k}:${id}`} onClick={() => go(id)} className={(i >= CONN_ROWS && !allLinks ? "hidden" : "grid") + " grid-cols-[84px_8px_minmax(0,1fr)_44px] items-center gap-1.5 w-full min-h-[22px] py-[1px] text-left text-bone hover:text-halo"}>
                      <span className="text-[12px] text-pewter break-words">{k ? KIND_LABEL[k] ?? k : typeLabel(nd.type)}</span>
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: typeColor(nd.type) }} />
                      <span className="min-w-0 break-words text-[13.5px] font-medium leading-snug" title={nd.title}>{nd.title}</span>
                      <Meter v={nd.backlinkCount} max={stats.hubs[0]?.backlinkCount ?? 1} color={typeColor(nd.type)} />
                    </button>
                  );
                })}
              </div>
              {connRows.length > CONN_ROWS && (
                <button type="button" aria-expanded={allLinks} aria-controls="cx-connections" onClick={() => setAllLinks((v) => !v)}
                  className="mt-2 min-h-11 text-[13px] font-semibold text-ash underline decoration-[color:var(--slate)] underline-offset-4 hover:text-halo">
                  {allLinks ? "Show fewer" : "Show all " + connRows.length}
                </button>
              )}
            </Deck>

            <Deck title="Graph index" meta="live" live active={mode.kind === "type"} bodyClassName="cx-index"
              foot={activeType ? <span>{typeLabel(activeType)} lit · type <span className="font-mono font-normal">{types.indexOf(activeType) + 1} of {types.length}</span></span> : <span>Click a type on the radar to light it</span>}>
              <IndexBody bus={bus} types={types} counts={stats.typeCounts} maxType={maxType} activeType={activeType}
                kindCounts={stats.kindCounts} total={graph.nodes.length - hiddenCount} onType={(t) => { setFocus(null); setTrail([]); setMode({ kind: "type", type: t }); }} />
            </Deck>

            <Deck title="Console" meta="tail" live foot={<span>What the cloud and you did, newest last</span>}>
              <ConsoleBody bus={bus} />
            </Deck>

          </div>
        </Region>
      </div>

      {/* the memory system itself: hot memory, proposals, the reviewer, freshness (F44 ISC-982), after the graph's own instruments */}
      <div className="px-4 sm:px-8 pt-10 pb-12">
        <MemorySystemBand graphBuilt={sample ? null : graph.built} />
      </div>
    </div>
  );
}
