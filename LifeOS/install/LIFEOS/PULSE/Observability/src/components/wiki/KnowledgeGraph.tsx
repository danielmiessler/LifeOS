"use client";

import { useEffect, useRef, useCallback } from "react";
import * as d3 from "d3";
import { SERIES } from "@/lib/halo-series";
import { resolveColor, THEME_EVENT } from "@/lib/themes";

// Canvas cannot paint var(); resolve against the live theme, cached until THEME_EVENT.
const colorCache = new Map<string, string>();
function rc(css: string): string {
  let v = colorCache.get(css);
  if (v === undefined) {
    v = resolveColor(css);
    colorCache.set(css, v);
  }
  return v;
}

interface GraphNode {
  id: string;
  title: string;
  category: string;
  quality?: number;
  backlinkCount: number;
}

interface GraphEdge {
  source: string;
  target: string;
}

interface KnowledgeGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  onNodeClick?: (slug: string, category: string) => void;
  hiddenCategories?: Set<string>;
  searchQuery?: string;
  // When provided (memory-graph mode), color by this map (category=community id).
  // Every category, mapped or not, gets its own packed cluster (knowledgeLayout).
  colorMap?: Record<string, string>;
}

// Every category is a cluster, so each takes its own series colour (lib/halo-series.ts; canvas resolves them at
// draw time). Eight series slots cover the eight largest categories; system docs take the instrument colour (halo)
// and the handful of wisdom notes the secondary ink (ash). No flare or hand: a category is never an alarm or "now".
// The legend on /system/graph renders this same list, so the two cannot drift.
export const KNOWLEDGE_CATEGORIES: ReadonlyArray<{ key: string; label: string; color: string }> = [
  { key: "lesson", label: "Lessons", color: SERIES[1] },
  { key: "idea", label: "Ideas", color: SERIES[4] },
  { key: "blog", label: "Blogs", color: SERIES[6] },
  { key: "isa", label: "ISAs", color: SERIES[5] },
  { key: "book", label: "Books", color: SERIES[2] },
  { key: "research", label: "Research", color: SERIES[7] },
  { key: "company", label: "Companies", color: SERIES[3] },
  { key: "person", label: "People", color: SERIES[0] },
  { key: "system-doc", label: "System", color: "var(--halo)" },
  { key: "wisdom", label: "Wisdom", color: "var(--ash)" },
];
const CATEGORY_COLORS: Record<string, string> = Object.fromEntries(KNOWLEDGE_CATEGORIES.map((c) => [c.key, c.color]));

/**
 * The knowledge graph's layout, sized to the graph so any node count spreads across the field (ThemeISA HALO-21).
 * Each category is one cluster whose area grows with its count: the clusters are circle-packed, the pack is scaled
 * to the field (and stretched sideways on a wide field), and the charge is set so a cluster settles at its packed
 * size, since a cluster of m nodes settles at a radius of about sqrt(m * charge / gravity). Dots shrink with the
 * node count so the whole graph covers about 30% of the field. With fixed forces and dot sizes, dense graphs
 * spread beyond the viewport, and applying collision forces to every node makes each tick more expensive.
 */
export interface KnowledgeLayout {
  centers: Record<string, { x: number; y: number }>;
  /** Each cluster's packed radius in px (vertical; the x axis is stretched by `stretch`). */
  radii: Record<string, number>;
  /** How much wider than tall the pack is drawn on a wide field (1 to 1.5). */
  stretch: number;
  /** The base dot radius in px. */
  dot: number;
  gravity: number;
  charge: number;
  theta: number;
  alphaDecay: number;
  /** Collision only pays for itself on small graphs. */
  collide: boolean;
  /** null keeps d3's default (1 / the smaller endpoint degree). */
  linkStrength: number | null;
}

const LAYOUT_GRAVITY = 0.12;
const LAYOUT_FILL = 0.3;
const BIG_GRAPH = 5000;

export function knowledgeLayout(counts: Record<string, number>, width: number, height: number): KnowledgeLayout {
  const keys = Object.keys(counts).filter((k) => counts[k] > 0).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b));
  const n = keys.reduce((t, k) => t + counts[k], 0);
  const circles = keys.map((k) => ({ k, r: Math.sqrt(counts[k]), x: 0, y: 0 }));
  d3.packSiblings(circles);
  const margin = Math.min(80, Math.min(width, height) * 0.11);
  const ex = Math.max(1, ...circles.map((c) => Math.abs(c.x) + c.r));
  const ey = Math.max(1, ...circles.map((c) => Math.abs(c.y) + c.r));
  const scale = Math.max(0.1, Math.min((height / 2 - margin) / ey, (width / 2 - margin) / ex));
  const stretch = Math.max(1, Math.min((width / 2 - margin) / (ex * scale), 1.5));
  const centers: Record<string, { x: number; y: number }> = {};
  const radii: Record<string, number> = {};
  for (const c of circles) { centers[c.k] = { x: width / 2 + c.x * scale * stretch, y: height / 2 + c.y * scale }; radii[c.k] = c.r * scale; }
  const big = n > BIG_GRAPH;
  return {
    centers,
    radii,
    stretch,
    dot: Math.min(4.5, Math.sqrt((LAYOUT_FILL * width * height) / (Math.PI * Math.max(n, 1)))),
    gravity: LAYOUT_GRAVITY,
    charge: LAYOUT_GRAVITY * (0.78 * scale) ** 2,
    theta: big ? 1.1 : 0.9,
    alphaDecay: big ? 0.035 : 0.02,
    collide: n <= 2000,
    linkStrength: big ? 0.05 : null,
  };
}

/** The force simulation for a laid-out graph. d3 starts it at once; the caller attaches its tick handler. */
export function layoutSimulation(simNodes: Array<{ category: string; r: number }>, simEdges: Array<{ source: unknown; target: unknown }>, lay: KnowledgeLayout) {
  const sparse = simEdges.length / Math.max(simNodes.length, 1) < 0.1;
  const link = d3.forceLink(simEdges as any).id((d: any) => d.id).distance(sparse ? 15 : Math.min(50, lay.dot * 8));
  if (lay.linkStrength !== null) link.strength(lay.linkStrength);
  const sim = d3
    .forceSimulation(simNodes as any)
    .force("link", link)
    .force("charge", d3.forceManyBody().strength(-lay.charge).theta(lay.theta))
    .force("x", d3.forceX((d: any) => lay.centers[d.category].x).strength(lay.gravity))
    .force("y", d3.forceY((d: any) => lay.centers[d.category].y).strength(lay.gravity))
    .velocityDecay(0.4)
    .alphaDecay(lay.alphaDecay);
  if (lay.collide) sim.force("collision", d3.forceCollide().radius((d: any) => d.r + 1));
  return sim;
}

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/**
 * A large graph's layout without a force simulation: each category's nodes are laid on a sunflower spiral inside the
 * cluster's packed circle, the most-linked nodes at its centre. It is computed once, in one pass, so a graph of tens
 * of thousands of nodes can draw without running a live force simulation on the main thread.
 * Mutates and returns the nodes. Pure apart from that.
 */
export function placeOnSpirals<T extends { category: string; backlinkCount: number; x: number; y: number }>(nodes: T[], lay: KnowledgeLayout, width: number, height: number, pad = 20): T[] {
  const byCat = new Map<string, T[]>();
  for (const n of nodes) { const l = byCat.get(n.category); if (l) l.push(n); else byCat.set(n.category, [n]); }
  for (const [cat, list] of byCat) {
    const c = lay.centers[cat] ?? { x: width / 2, y: height / 2 };
    const R = Math.max(4, (lay.radii[cat] ?? 20) * 0.92);
    list.sort((a, b) => (b.backlinkCount || 0) - (a.backlinkCount || 0));
    const m = list.length;
    for (let i = 0; i < m; i++) {
      const rad = R * Math.sqrt((i + 0.5) / m);
      const a = i * GOLDEN;
      list[i]!.x = Math.max(pad, Math.min(width - pad, c.x + rad * Math.cos(a) * lay.stretch));
      list[i]!.y = Math.max(pad, Math.min(height - pad, c.y + rad * Math.sin(a)));
    }
  }
  return nodes;
}

/** A node's dot: the base size, growing with the square root of its backlinks, up to three times the base. */
export function dotRadius(dot: number, backlinks: number): number {
  return Math.min(dot * 3, dot * (1 + 0.35 * Math.sqrt(Math.max(0, backlinks))));
}

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
  r: number;
}

interface SimEdge {
  source: SimNode | string;
  target: SimNode | string;
}

interface TransformAnim {
  from: { x: number; y: number; k: number };
  to: { x: number; y: number; k: number };
  start: number;
  dur: number;
}

export default function KnowledgeGraph({ nodes, edges, onNodeClick, hiddenCategories, searchQuery, colorMap }: KnowledgeGraphProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const simulationRef = useRef<d3.Simulation<any, any> | null>(null);
  const colorMapRef = useRef(colorMap);
  colorMapRef.current = colorMap;

  const stateRef = useRef<{
    simNodes: SimNode[];
    nodeById: Map<string, SimNode>;
    simEdges: SimEdge[];
    neighbors: Map<string, Set<string>>;
    transform: { x: number; y: number; k: number };
    transformAnim: TransformAnim | null;
    focused: string | null;
    hovered: string | null;
    dim: number; // animated 0..1 — how far the non-highlighted graph has faded
    dragNode: SimNode | null;
    needsRender: boolean;
    width: number;
    height: number;
  } | null>(null);

  const markDirty = useCallback(() => {
    if (stateRef.current) stateRef.current.needsRender = true;
  }, []);

  const render = useCallback(() => {
    const state = stateRef.current;
    const canvas = canvasRef.current;
    if (!state || !canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { transform, simNodes, simEdges, neighbors, focused, hovered, dim, width, height } = state;
    const cmap = colorMapRef.current;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.k, transform.k);

    // The active node drives highlighting: an explicit focus wins, otherwise hover.
    const active = focused ?? hovered;
    const activeNeighbors = active ? neighbors.get(active) ?? new Set<string>() : null;
    const dimAlpha = 1 - dim * 0.94; // dimmed elements fade toward 0.06

    // Labels fade in with zoom; highlight state overrides the threshold.
    const zoomLabelAlpha = Math.max(0, Math.min(1, (transform.k - 1.6) / 0.8));

    // With no highlight, batch edges into one path and nodes into one path per color.
    if (!active && dim === 0) {
      ctx.globalAlpha = 0.25;
      ctx.strokeStyle = rc("var(--slate)");
      ctx.lineWidth = 0.5 / transform.k;
      ctx.beginPath();
      for (const e of simEdges) {
        const s = e.source as SimNode, t = e.target as SimNode;
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      const byColor = new Map<string, SimNode[]>();
      for (const n of simNodes) {
        const color = cmap?.[n.category] || CATEGORY_COLORS[n.category] || "var(--pewter)";
        const l = byColor.get(color); if (l) l.push(n); else byColor.set(color, [n]);
      }
      for (const [color, list] of byColor) {
        ctx.fillStyle = rc(color);
        ctx.beginPath();
        for (const n of list) { ctx.moveTo(n.x + n.r, n.y); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); }
        ctx.fill();
      }
      if (zoomLabelAlpha > 0) {
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.font = `600 ${Math.max(3, 10 / transform.k)}px 'Jura', system-ui, sans-serif`;
        ctx.globalAlpha = zoomLabelAlpha;
        ctx.fillStyle = rc("var(--pewter)");
        for (const n of simNodes) ctx.fillText(n.title.length > 25 ? n.title.slice(0, 22) + "..." : n.title, n.x, n.y - n.r - 2);
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      return;
    }

    // Edges
    for (const e of simEdges) {
      const s = e.source as SimNode;
      const t = e.target as SimNode;
      const connects = active !== null && (s.id === active || t.id === active);
      if (active && !connects) {
        ctx.globalAlpha = 0.25 * dimAlpha;
        ctx.strokeStyle = rc("var(--slate)");
        ctx.lineWidth = 0.5 / transform.k;
      } else if (connects) {
        ctx.globalAlpha = 0.25 + dim * 0.35;
        ctx.strokeStyle = rc("var(--ash)");
        ctx.lineWidth = (0.5 + dim) / transform.k;
      } else {
        ctx.globalAlpha = 0.25;
        ctx.strokeStyle = rc("var(--slate)");
        ctx.lineWidth = 0.5 / transform.k;
      }
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Nodes
    for (const n of simNodes) {
      const isActive = n.id === active;
      const isNeighbor = activeNeighbors?.has(n.id) ?? false;
      const dimmed = active !== null && !isActive && !isNeighbor;
      const color = cmap?.[n.category] || CATEGORY_COLORS[n.category] || "var(--pewter)";

      ctx.globalAlpha = dimmed ? dimAlpha : 1;
      ctx.beginPath();
      ctx.arc(n.x, n.y, isActive ? n.r * (1 + dim * 0.35) : n.r, 0, Math.PI * 2);
      ctx.fillStyle = rc(color);
      ctx.fill();
      if (isActive) {
        ctx.globalAlpha = 0.4 + dim * 0.6;
        ctx.strokeStyle = rc("var(--halo)");
        ctx.lineWidth = 1.5 / transform.k;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // Labels
    if (zoomLabelAlpha > 0 || active) {
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      const fontSize = Math.max(3, 10 / transform.k);
      ctx.font = `600 ${fontSize}px 'Jura', system-ui, sans-serif`;

      for (const n of simNodes) {
        const isActive = n.id === active;
        const isNeighbor = activeNeighbors?.has(n.id) ?? false;

        let alpha = zoomLabelAlpha;
        if (active) {
          if (isActive) alpha = Math.max(alpha, dim);
          else if (isNeighbor) alpha = Math.max(alpha * dimAlpha, dim * 0.8);
          else alpha = alpha * dimAlpha;
        }
        if (alpha <= 0.02) continue;

        ctx.globalAlpha = alpha;
        ctx.fillStyle = rc(isActive ? "var(--halo)" : isNeighbor ? "var(--ash)" : "var(--pewter)");
        const label = n.title.length > 25 ? n.title.slice(0, 22) + "..." : n.title;
        ctx.fillText(label, n.x, n.y - n.r - 2);
      }
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }, []);

  // Build (or rebuild) the live simulation
  const draw = useCallback(() => {
    if (!canvasRef.current || !containerRef.current || nodes.length === 0) return;

    const container = containerRef.current;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width === 0 || height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const canvas = canvasRef.current;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";

    simulationRef.current?.stop();

    // Filter nodes
    const visibleNodes = hiddenCategories?.size
      ? nodes.filter((n) => !hiddenCategories.has(n.category))
      : nodes;
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));

    // Build adjacency
    const neighbors = new Map<string, Set<string>>();
    for (const e of visibleEdges) {
      if (!neighbors.has(e.source)) neighbors.set(e.source, new Set());
      if (!neighbors.has(e.target)) neighbors.set(e.target, new Set());
      neighbors.get(e.source)!.add(e.target);
      neighbors.get(e.target)!.add(e.source);
    }

    // Every category gets its own cluster, sized to its count and packed to fill the field (knowledgeLayout).
    const counts: Record<string, number> = {};
    for (const n of visibleNodes) counts[n.category] = (counts[n.category] ?? 0) + 1;
    const lay = knowledgeLayout(counts, width, height);
    const cats = lay.centers;

    // Build simulation nodes with initial positions near their cluster center
    const simNodes: SimNode[] = visibleNodes.map((n) => {
      const c = cats[n.category];
      return {
        ...n,
        x: c.x + (Math.random() - 0.5) * width * 0.1,
        y: c.y + (Math.random() - 0.5) * height * 0.1,
        r: dotRadius(lay.dot, n.backlinkCount || 0),
      };
    });
    const nodeById = new Map(simNodes.map((n) => [n.id, n]));
    const simEdges: SimEdge[] = visibleEdges
      .filter((e) => nodeById.has(e.source) && nodeById.has(e.target))
      .map((e) => ({ source: e.source, target: e.target }));

    const pad0 = 20;
    const reportSettled = () => {
      // The container reports the share of nodes held at the field's edge, so a probe can check the graph spread
      // across its field instead of piling against the containment (ThemeISA HALO-21).
      const held = simNodes.filter((n) => n.x <= pad0 + 0.5 || n.x >= width - pad0 - 0.5 || n.y <= pad0 + 0.5 || n.y >= height - pad0 - 0.5).length;
      const el = containerRef.current;
      if (el) { el.dataset.settled = "1"; el.dataset.edgeShare = (held / Math.max(simNodes.length, 1)).toFixed(4); }
    };
    if (simNodes.length > BIG_GRAPH) {
      // A big graph is laid out once, on spirals inside its packed clusters, with no simulation left running.
      placeOnSpirals(simNodes, lay, width, height, pad0);
      for (const e of simEdges) { e.source = nodeById.get(e.source as string)!; e.target = nodeById.get(e.target as string)!; }
      simulationRef.current = null;
      stateRef.current = {
        simNodes, nodeById, simEdges, neighbors,
        transform: stateRef.current?.transform ?? { x: 0, y: 0, k: 1 },
        transformAnim: null, focused: null, hovered: null, dim: 0, dragNode: null, needsRender: true, width, height,
      };
      reportSettled();
      return;
    }

    const simulation = layoutSimulation(simNodes, simEdges, lay)
      .on("tick", () => {
        // Soft viewport containment — without it the dense communities push
        // themselves off-frame and the initial view opens on empty space.
        const pad = 20;
        for (const n of simNodes) {
          n.x = Math.max(pad, Math.min(width - pad, n.x));
          n.y = Math.max(pad, Math.min(height - pad, n.y));
        }
        markDirty();
      })
      // When the layout settles, the container reports the share of nodes held at the field's edge, so a probe can
      // check the graph spread across its field instead of piling against the containment (ThemeISA HALO-21).
      .on("end", reportSettled);

    // A few warmup ticks so the first painted frame is clustered, not exploded —
    // the visible part of the settle still plays out live.
    for (let i = 0; i < 15; i++) simulation.tick();

    simulationRef.current = simulation;
    stateRef.current = {
      simNodes,
      nodeById,
      simEdges,
      neighbors,
      transform: stateRef.current?.transform ?? { x: 0, y: 0, k: 1 },
      transformAnim: null,
      focused: null,
      hovered: null,
      dim: 0,
      dragNode: null,
      needsRender: true,
      width,
      height,
    };
  }, [nodes, edges, hiddenCategories, colorMap, markDirty]);

  // Theme change: drop cached colours and repaint without a reload
  useEffect(() => {
    const onTheme = () => {
      colorCache.clear();
      markDirty();
    };
    window.addEventListener(THEME_EVENT, onTheme);
    return () => window.removeEventListener(THEME_EVENT, onTheme);
  }, [markDirty]);

  // Animation / render loop — paints only when something changed or is animating
  useEffect(() => {
    let raf = 0;
    const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const state = stateRef.current;
      if (!state) return;

      // Animate the highlight fade
      const dimTarget = state.focused || state.hovered ? 1 : 0;
      if (Math.abs(state.dim - dimTarget) > 0.005) {
        state.dim += (dimTarget - state.dim) * 0.18;
        state.needsRender = true;
      } else if (state.dim !== dimTarget) {
        state.dim = dimTarget;
        state.needsRender = true;
      }

      // Animate camera moves (focus zoom)
      if (state.transformAnim) {
        const a = state.transformAnim;
        const t = Math.min(1, (performance.now() - a.start) / a.dur);
        const e = easeOut(t);
        state.transform = {
          x: a.from.x + (a.to.x - a.from.x) * e,
          y: a.from.y + (a.to.y - a.from.y) * e,
          k: a.from.k + (a.to.k - a.from.k) * e,
        };
        if (t >= 1) state.transformAnim = null;
        state.needsRender = true;
      }

      if (state.needsRender) {
        state.needsRender = false;
        render();
      }
    };

    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [render]);

  // Camera helper — animate toward centering a node
  const animateTo = useCallback((to: { x: number; y: number; k: number }, dur = 450) => {
    const state = stateRef.current;
    if (!state) return;
    state.transformAnim = { from: { ...state.transform }, to, start: performance.now(), dur };
  }, []);

  // Search: auto-focus first match (no physics rebuild on keystrokes)
  useEffect(() => {
    const state = stateRef.current;
    if (!state || !searchQuery || searchQuery.length < 2) return;
    const q = searchQuery.toLowerCase();
    for (const n of state.simNodes) {
      if (n.title.toLowerCase().includes(q)) {
        state.focused = n.id;
        animateTo({ x: state.width / 2 - n.x * 3, y: state.height / 2 - n.y * 3, k: 3 });
        break;
      }
    }
  }, [searchQuery, animateTo]);

  // Mouse interaction
  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas: HTMLCanvasElement = canvasRef.current;

    let isPanning = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;

    function toWorld(mx: number, my: number) {
      const t = stateRef.current!.transform;
      return { x: (mx - t.x) / t.k, y: (my - t.y) / t.k };
    }

    function hitTest(mx: number, my: number): SimNode | null {
      const state = stateRef.current;
      if (!state) return null;
      const w = toWorld(mx, my);
      let closest: SimNode | null = null;
      let closestDist = Infinity;
      for (const n of state.simNodes) {
        const dx = n.x - w.x;
        const dy = n.y - w.y;
        const dist = dx * dx + dy * dy;
        const hitR = Math.max(n.r + 3, 8 / state.transform.k);
        if (dist < hitR * hitR && dist < closestDist) {
          closest = n;
          closestDist = dist;
        }
      }
      return closest;
    }

    // Tooltip element
    const tooltipEl = document.createElement("div");
    tooltipEl.className = "graph-tooltip glass-raised";
    Object.assign(tooltipEl.style, {
      position: "absolute",
      pointerEvents: "none",
      borderRadius: "8px",
      padding: "8px 12px",
      opacity: "0",
      zIndex: "100",
      fontFamily: "var(--jura)",
      transition: "opacity 0.15s",
    });
    canvas.parentElement?.appendChild(tooltipEl);

    function showTooltip(n: SimNode, mx: number, my: number) {
      const state = stateRef.current;
      if (!state) return;
      const color = colorMapRef.current?.[n.category] || CATEGORY_COLORS[n.category] || "var(--ash)";
      // GHSA-f3j2-2rq6-34g4: treat note metadata as text in the tooltip.
      const row = (style: string, content: string): HTMLDivElement => {
        const el = document.createElement("div");
        el.setAttribute("style", style);
        el.textContent = content;
        return el;
      };
      tooltipEl.replaceChildren(
        row(`font-size: 12.5px; font-weight: 700; color: ${color}`, n.category.replace("-", " ")),
        row("font-size: 14px; font-weight: 700; color: var(--halo); margin-top: 2px", n.title),
        ...(n.backlinkCount > 0 ? [row("font-family: var(--mono); font-size: 12px; color: var(--ash); margin-top: 2px", `${n.backlinkCount} backlinks`)] : []),
        row("font-size: 12px; font-weight: 600; color: var(--pewter); margin-top: 3px", state.focused === n.id ? "click again to open" : "click to focus · drag to move"),
      );
      tooltipEl.style.opacity = "1";
      tooltipEl.style.left = mx + 12 + "px";
      tooltipEl.style.top = my - 12 + "px";
    }

    function hideTooltip() {
      tooltipEl.style.opacity = "0";
    }

    function handleWheel(e: WheelEvent) {
      e.preventDefault();
      const state = stateRef.current;
      if (!state) return;
      state.transformAnim = null;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY > 0 ? 0.9 : 1.1;
      const newK = Math.max(0.3, Math.min(8, state.transform.k * factor));
      state.transform.x = mx - (mx - state.transform.x) * (newK / state.transform.k);
      state.transform.y = my - (my - state.transform.y) * (newK / state.transform.k);
      state.transform.k = newK;
      state.needsRender = true;
    }

    function handleMouseDown(e: MouseEvent) {
      const state = stateRef.current;
      if (!state) return;
      moved = false;
      lastX = e.clientX;
      lastY = e.clientY;
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);

      if (hit) {
        // Grab the node: pin it to the pointer and reheat the physics so the
        // rest of the graph springs around it (the Obsidian drag feel).
        state.dragNode = hit;
        hit.fx = hit.x;
        hit.fy = hit.y;
        simulationRef.current?.alphaTarget(0.3).restart();
        canvas.style.cursor = "grabbing";
      } else {
        isPanning = true;
        canvas.style.cursor = "grabbing";
      }
    }

    function handleMouseMove(e: MouseEvent) {
      const state = stateRef.current;
      if (!state) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      if (Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY) > 3) moved = true;

      if (state.dragNode) {
        const w = toWorld(mx, my);
        state.dragNode.fx = w.x;
        state.dragNode.fy = w.y;
        if (!simulationRef.current) { state.dragNode.x = w.x; state.dragNode.y = w.y; state.needsRender = true; }
        hideTooltip();
        return;
      }

      if (isPanning) {
        state.transformAnim = null;
        state.transform.x += e.clientX - lastX;
        state.transform.y += e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        state.needsRender = true;
        hideTooltip();
        return;
      }
      lastX = e.clientX;
      lastY = e.clientY;

      const hit = hitTest(mx, my);
      canvas.style.cursor = hit ? "pointer" : "grab";
      const newHover = hit?.id ?? null;
      if (newHover !== state.hovered) {
        state.hovered = newHover;
        state.needsRender = true;
      }
      if (hit) showTooltip(hit, mx, my);
      else hideTooltip();
    }

    function handleMouseUp() {
      const state = stateRef.current;
      if (!state) return;
      if (state.dragNode) {
        state.dragNode.fx = null;
        state.dragNode.fy = null;
        state.dragNode = null;
        simulationRef.current?.alphaTarget(0);
      }
      isPanning = false;
      canvas.style.cursor = "grab";
    }

    function handleClick(e: MouseEvent) {
      const state = stateRef.current;
      if (!state || moved) return; // a drag, not a click
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);

      if (hit) {
        if (state.focused === hit.id) {
          // Second click — navigate
          if (onNodeClick) onNodeClick(hit.id, hit.category);
        } else {
          state.focused = hit.id;
          const targetK = 3;
          animateTo({
            x: state.width / 2 - hit.x * targetK,
            y: state.height / 2 - hit.y * targetK,
            k: targetK,
          });
        }
        state.needsRender = true;
      } else if (state.focused) {
        state.focused = null;
        animateTo({ x: 0, y: 0, k: 1 });
      }
    }

    canvas.addEventListener("wheel", handleWheel, { passive: false });
    canvas.addEventListener("mousedown", handleMouseDown);
    canvas.addEventListener("mousemove", handleMouseMove);
    canvas.addEventListener("mouseup", handleMouseUp);
    canvas.addEventListener("mouseleave", handleMouseUp);
    canvas.addEventListener("click", handleClick);

    return () => {
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("mousedown", handleMouseDown);
      canvas.removeEventListener("mousemove", handleMouseMove);
      canvas.removeEventListener("mouseup", handleMouseUp);
      canvas.removeEventListener("mouseleave", handleMouseUp);
      canvas.removeEventListener("click", handleClick);
      tooltipEl.remove();
    };
  }, [onNodeClick, animateTo]);

  useEffect(() => {
    draw();
    const handleResize = () => draw();
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      simulationRef.current?.stop();
    };
  }, [draw]);

  return (
    // The graph draws on its own field (ThemeISA HALO-16), so the room's grid and horizon never show behind the nodes.
    <div ref={containerRef} className="relative w-full h-full" style={{ background: "var(--field)" }}>
      {nodes.length === 0 ? (
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-[14px] font-semibold text-ash">
          Nothing to draw yet. The graph fills in as your notes link to each other.
        </div>
      ) : (
        <canvas ref={canvasRef} className="w-full h-full" />
      )}
    </div>
  );
}
