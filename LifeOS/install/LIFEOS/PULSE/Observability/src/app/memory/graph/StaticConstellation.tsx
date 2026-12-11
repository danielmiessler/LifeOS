"use client";

/**
 * The Cortex cloud as a still picture, for a browser that cannot start WebGL (Pulse ISA F67: a first-time reader without
 * WebGL saw a black box and an error sentence where the page's main picture should be). Each memory type is a cluster on
 * a ring, each record a point sized by how often it is cited, each declared link or wikilink a faint line; the same lit
 * set, focus and picking as the moving cloud, so every panel below still drives it. Positions are deterministic: the
 * same graph in the same box always draws the same picture.
 *
 * The picture is laid out in the box's own pixels, so it fills a phone's tall box as well as a desktop's wide one and its
 * words stay at their drawn size (F67 wave 7: at 390 the fixed 800 by 460 drawing shrank to a small cluster in a large
 * black field with unreadable labels). Every label is placed against the ones already placed and moved or dropped rather
 * than drawn over another (at 1440 type names ran into record titles).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DRAWN_KINDS, hashStr, mulberry32, presentTypes, type MemGraph } from "./cloud-model";
import { typeColor, typeLabel } from "./LivePanels";

/** The box the picture is drawn in, in CSS pixels. */
export interface StillBox { w: number; h: number }
const DEFAULT_BOX: StillBox = { w: 800, h: 460 };
/** Room kept under the picture for its one-line caption. */
const CAPTION = 26;
/** Below this width the record titles stay off the picture: the type names are all a phone's box can hold legibly. */
const TITLES_FROM = 520;
const PAD = 10;

export interface StillLayout {
  box: StillBox;
  pos: Map<string, [number, number]>;
  centres: Array<{ type: string; x: number; y: number; lx: number; ly: number; n: number }>;
  ring: { cx: number; cy: number; rx: number; ry: number };
}

/** Where every record sits in the still picture: its type's cluster on a ring sized to the box, a seeded spot inside it. Pure. */
export function stillLayout(graph: Pick<MemGraph, "nodes">, box: StillBox = DEFAULT_BOX): StillLayout {
  const w = Math.max(200, box.w), h = Math.max(200, box.h);
  const types = presentTypes(graph.nodes);
  const byType = new Map<string, number>();
  for (const n of graph.nodes) byType.set(n.type, (byType.get(n.type) ?? 0) + 1);
  const max = Math.max(1, ...byType.values());
  const narrow = w < TITLES_FROM;
  // the drawing's scale against the 800 by 460 picture it was designed at, so clusters keep their proportion in any box
  const k = Math.min(1.25, Math.max(0.42, Math.min(w / 800, (h - CAPTION) / 434)));
  const cx = w / 2, cy = (h - CAPTION) / 2 + 6;
  // a wide box keeps room beside the ring for the type names; a narrow one writes them over their clusters
  const rx = narrow ? w * 0.31 : Math.min(w * 0.3, w / 2 - 150);
  const ry = narrow ? (h - CAPTION) * 0.32 : (h - CAPTION) * 0.3;
  const centres = types.map((type, i) => {
    const a = -Math.PI / 2 + (i / Math.max(1, types.length)) * Math.PI * 2;
    const x = cx + Math.cos(a) * rx, y = cy + Math.sin(a) * ry;
    const lx = narrow ? x : cx + Math.cos(a) * (rx + 68 * k + 10), ly = narrow ? y - (34 * k + 14) : cy + Math.sin(a) * (ry + 52 * k + 10);
    return { type, x, y, lx, ly, n: byType.get(type) ?? 0 };
  });
  const at = new Map(centres.map((c) => [c.type, c]));
  const pos = new Map<string, [number, number]>();
  for (const n of graph.nodes) {
    const c = at.get(n.type) ?? { x: cx, y: cy, n: 1 };
    const rnd = mulberry32(hashStr(n.id));
    const spread = (26 + 34 * Math.sqrt(c.n / max)) * k;
    const r = spread * Math.sqrt(rnd()), th = rnd() * Math.PI * 2;
    pos.set(n.id, [c.x + Math.cos(th) * r * 1.25, c.y + Math.sin(th) * r]);
  }
  return { box: { w, h }, pos, centres, ring: { cx, cy, rx, ry } };
}

export interface StillLabel { key: string; kind: "type" | "title"; x: number; y: number; anchor: "start" | "middle" | "end"; size: number; text: string; count?: number; color: string;
  /** A title too long for one line, broken at a word into two, drawn one under the other. */
  lines?: [string, string] }

/** Title labels wrap past this many characters instead of being cut. */
const TITLE_LINE = 22;

/**
 * A record title as one or two lines, broken at the space nearest the middle, so the still picture shows the whole title
 * rather than cutting it with an ellipsis (Pulse ISA F67). A title with no space, or past two lines, keeps its first words
 * and ends on an ellipsis. Pure.
 */
export function titleLines(title: string, max = TITLE_LINE): [string] | [string, string] {
  const t = title.trim();
  if (t.length <= max) return [t];
  const spaces = [...t.matchAll(/ /g)].map((m) => m.index!);
  if (!spaces.length) return [t.slice(0, max - 1) + "…"];
  const mid = t.length / 2;
  const cut = spaces.reduce((best, i) => (Math.abs(i - mid) < Math.abs(best - mid) ? i : best), spaces[0]!);
  const a = t.slice(0, cut), b = t.slice(cut + 1);
  const fit = (s: string) => (s.length <= max + 4 ? s : s.slice(0, s.lastIndexOf(" ", max) > 0 ? s.lastIndexOf(" ", max) : max).trimEnd() + "…");
  return [fit(a), fit(b)];
}

/** A label's box from its text: a sans glyph runs about 0.58 of its size wide. Pure. */
function labelBox(l: Pick<StillLabel, "x" | "y" | "anchor" | "size" | "text" | "count" | "lines">): [number, number, number, number] {
  const longest = l.lines ? Math.max(l.lines[0].length, l.lines[1].length) : l.text.length;
  const chars = longest + (l.count !== undefined ? String(l.count).length + 1 : 0);
  const wide = chars * l.size * 0.58;
  const x0 = l.anchor === "start" ? l.x : l.anchor === "end" ? l.x - wide : l.x - wide / 2;
  return [x0 - 3, l.y - l.size * 0.62, x0 + wide + 3, l.y + l.size * (l.lines ? 1.82 : 0.62)];
}
const overlaps = (a: number[], b: number[]) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/**
 * Every label the still picture draws, placed so none runs into another or past the box: the type names first (each is
 * nudged up or down until it is clear), then up to five record titles, each beside its point, flipped to the point's left
 * near the right edge, and left out when no nearby spot is clear. Pure.
 */
export function placeStillLabels(layout: StillLayout, titles: Array<{ id: string; title: string; type: string }>, hidden: ReadonlySet<string>): StillLabel[] {
  const { w, h } = layout.box;
  const narrow = w < TITLES_FROM;
  const placed: number[][] = [];
  const out: StillLabel[] = [];
  const clampX = (l: StillLabel): StillLabel => {
    const [x0, , x1] = labelBox(l);
    if (x0 < PAD) return { ...l, x: l.x + (PAD - x0) };
    if (x1 > w - PAD) return { ...l, x: l.x - (x1 - (w - PAD)) };
    return l;
  };
  const tryPlace = (l: StillLabel, steps: number[], mustDraw: boolean): boolean => {
    for (const dy of steps) {
      const c = clampX({ ...l, y: Math.min(h - CAPTION - 4, Math.max(PAD + 6, l.y + dy)) });
      const b = labelBox(c);
      if (!placed.some((p) => overlaps(p, b))) { placed.push(b); out.push(c); return true; }
    }
    if (mustDraw) { const c = clampX(l); placed.push(labelBox(c)); out.push(c); return true; }
    return false;
  };
  const cx = layout.ring.cx;
  for (const c of layout.centres) {
    if (hidden.has(c.type)) continue;
    const anchor = narrow ? "middle" : c.lx < cx - 40 ? "end" : c.lx > cx + 40 ? "start" : "middle";
    tryPlace({ key: "type:" + c.type, kind: "type", x: c.lx, y: c.ly, anchor, size: narrow ? 12.5 : 13, text: typeLabel(c.type), count: c.n, color: typeColor(c.type) },
      [0, -14, 14, -26, 26, -38, 38], true);
  }
  if (narrow) return out;
  let drawn = 0;
  for (const t of titles) {
    if (drawn >= 5) break;
    if (hidden.has(t.type)) continue;
    const p = layout.pos.get(t.id);
    if (!p) continue;
    const split = titleLines(t.title);
    const right: StillLabel = { key: "title:" + t.id, kind: "title", x: p[0] + 8, y: p[1] - 8, anchor: "start", size: 11.5, text: split.join(" "), color: "var(--bone)",
      ...(split.length === 2 ? { lines: split } : {}) };
    const fitsRight = labelBox(right)[2] <= w - PAD;
    const first = fitsRight ? right : { ...right, x: p[0] - 8, anchor: "end" as const };
    if (tryPlace(first, [0, 16, -12, 28], false)) { drawn++; continue; }
    const other = first.anchor === "start" ? { ...first, x: p[0] - 8, anchor: "end" as const } : { ...first, x: p[0] + 8, anchor: "start" as const };
    if (tryPlace(other, [0, 16, -12], false)) drawn++;
  }
  return out;
}

export default function StaticConstellation({ graph, lit, focus, hidden, labelIds, onPick, onBackground }: {
  graph: MemGraph; lit: Set<string> | null; focus: string | null; hidden: Set<string>; labelIds: string[];
  onPick: (id: string) => void; onBackground: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<StillBox>(DEFAULT_BOX);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setBox((b) => (Math.abs(b.w - r.width) < 1 && Math.abs(b.h - r.height) < 1 ? b : { w: Math.round(r.width), h: Math.round(r.height) }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const layout = useMemo(() => stillLayout(graph, box), [graph, box]);
  const { w: W, h: H } = layout.box;
  const small = W < TITLES_FROM;
  const maxCited = useMemo(() => Math.max(1, ...graph.nodes.map((n) => n.backlinkCount)), [graph]);
  const edges = useMemo(() => graph.edges.filter((e) => DRAWN_KINDS.has(e.kind)), [graph]);
  const shown = (id: string, type: string) => !hidden.has(type) && layout.pos.has(id);
  const typeOf = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.type])), [graph]);
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const labels = useMemo(
    () => placeStillLabels(layout, labelIds.map((id) => byId.get(id)).filter((n): n is NonNullable<typeof n> => !!n), hidden),
    [layout, labelIds, byId, hidden],
  );
  const dot = small ? 0.8 : 1;
  return (
    <div ref={boxRef} data-cortex-still className="relative h-full w-full" style={{ background: "var(--field)" }}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" className="block w-full h-full" role="img"
        aria-label={`Memory graph: ${graph.nodes.length} records in ${layout.centres.length} types, ${edges.length} links drawn`}
        onClick={(e) => { if (e.target === e.currentTarget) onBackground(); }}>
        <defs>
          <radialGradient id="cxStillGlow" cx="50%" cy="48%" r="55%">
            <stop offset="0" stopColor="var(--halo)" stopOpacity="0.07" />
            <stop offset="1" stopColor="var(--halo)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect x="0" y="0" width={W} height={H} fill="url(#cxStillGlow)" pointerEvents="none" />
        <ellipse cx={layout.ring.cx} cy={layout.ring.cy} rx={layout.ring.rx} ry={layout.ring.ry} fill="none" stroke="var(--line-1)" strokeDasharray="2 5" pointerEvents="none" />
        <g pointerEvents="none">
          {edges.map((e, i) => {
            const a = layout.pos.get(e.source), b = layout.pos.get(e.target);
            if (!a || !b || !shown(e.source, typeOf.get(e.source) ?? "") || !shown(e.target, typeOf.get(e.target) ?? "")) return null;
            const on = !!lit && lit.has(e.source) && lit.has(e.target);
            return <line key={i} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={on ? "var(--halo)" : "var(--ash)"} strokeOpacity={on ? 0.55 : lit ? 0.06 : 0.16} strokeWidth={on ? 1 : 0.7} />;
          })}
        </g>
        {graph.nodes.map((n) => {
          const p = layout.pos.get(n.id);
          if (!p || hidden.has(n.type)) return null;
          const r = (2.2 + 4.2 * Math.sqrt(n.backlinkCount / maxCited)) * dot;
          const dim = !!lit && !lit.has(n.id);
          const isFocus = focus === n.id;
          return (
            <circle key={n.id} cx={p[0]} cy={p[1]} r={isFocus ? r + 2.5 : r} fill={typeColor(n.type)} fillOpacity={dim ? 0.18 : 0.92}
              stroke={isFocus ? "var(--halo)" : "none"} strokeWidth={1.5} className="cursor-pointer" onClick={() => onPick(n.id)}>
              <title>{n.title + " · " + typeLabel(n.type)}</title>
            </circle>
          );
        })}
        {/* every word carries a stroke in the field's colour under its fill, so a label over points and lines stays readable */}
        <g pointerEvents="none" data-still-labels={labels.length}>
          {labels.map((l) => (
            <text key={l.key} x={l.x} y={l.y} textAnchor={l.anchor} dominantBaseline="middle" className="font-sans"
              fontSize={l.size} fontWeight={l.kind === "type" ? 600 : 500} fill={l.color}
              stroke="var(--field)" strokeWidth={3.5} strokeLinejoin="round" paintOrder="stroke">
              {l.lines ? <><tspan x={l.x}>{l.lines[0]}</tspan><tspan x={l.x} dy="1.2em">{l.lines[1]}</tspan></> : l.text}
              {l.count !== undefined && <tspan fill="var(--pewter)" fontWeight={400}>{" " + l.count}</tspan>}
            </text>
          ))}
        </g>
      </svg>
      <div className="absolute left-3 bottom-2 right-3 text-[12px] font-medium text-pewter leading-snug">{small ? "Click any point to trace it." : "A still picture of the cloud: click any point to trace it."}</div>
    </div>
  );
}
