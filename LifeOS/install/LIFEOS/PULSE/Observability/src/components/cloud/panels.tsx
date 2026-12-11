"use client";

// The graph cloud instrument deck, shared by /memory/graph (Cortex, Pulse ISA F10) and
// /atlas (F13). Each live body subscribes to the bus for exactly what it draws; every number
// it shows is a reading of the cloud or the payload (ISC-72). A page passes its own palette.
import { useEffect, useMemo, useRef, useState } from "react";
import { withAlpha } from "@/lib/themes";
import { kindColor, kindLabel, kindShort, scanCells, type CloudMatrix, type CloudNode, type CloudPalette } from "./cloud-core";
import { useCountUp, useLog, useReducedMotion, useScan, useTelemetry, type CloudBus } from "./live";

export const mono = { fontFamily: "var(--font-mono)" } as const;
// Halo (2026-11-16): the instrument is halo white, the lit/scan mark is the cool
// tick white from the gauge vocabulary. Literal hex because consumers append hex alpha.
export const ACCENT = "var(--halo)";
export const ICE = "var(--freedom)";

export function Panel({ n, title, meta, active, live, children, foot }: { n: string; title: string; meta?: React.ReactNode; active?: boolean; live?: boolean; children: React.ReactNode; foot?: React.ReactNode }) {
  return (
    // Halo: the crystal (translucent glass over the cloud), a hairline rim that lights halo when active.
    <section className="glass relative flex flex-col min-h-[212px] rounded-md p-3 overflow-hidden" style={{ ...mono, boxShadow: active ? `inset 0 0 0 1px ${ACCENT}, 0 0 18px color-mix(in srgb, var(--halo) 14%, transparent)` : "inset 0 0 0 1px var(--line-2)" }}>
      <header className="flex items-baseline justify-between gap-2 mb-2 pb-1.5 border-b border-line-1 min-w-0">
        <span className="flex items-baseline gap-1.5 min-w-0">
          {live && <span aria-hidden className="inline-block w-[5px] h-[5px] rounded-full bg-hand self-center shrink-0" />}
          <span className="font-mono text-[12px] text-pewter">{n}</span>
          <span className={"font-sans text-[13.5px] font-bold truncate " + (active ? "text-halo" : "text-bone")}>{title}</span>
        </span>
        {meta && <span className={"font-mono text-[12px] shrink-0 " + (active ? "text-halo" : "text-pewter")}>{meta}</span>}
      </header>
      <div className="flex-1 min-h-0 text-[12.5px] text-ash">{children}</div>
      {foot && <footer className="mt-2 pt-1.5 border-t border-line-1 text-[12px] text-pewter truncate">{foot}</footer>}
    </section>
  );
}

export function Bar({ v, max, color = ACCENT }: { v: number; max: number; color?: string }) {
  return (
    <span className="relative block h-[5px] w-full bg-lead">
      <span className="absolute inset-y-0 left-0 motion-safe:transition-[width] motion-safe:duration-700" style={{ width: `${Math.max(2, (v / Math.max(1, max)) * 100)}%`, background: color, boxShadow: `0 0 6px ${withAlpha(color, 0.4)}` }} />
    </span>
  );
}

export function Num({ v, className }: { v: number; className?: string }) {
  const c = useCountUp(v);
  return <span className={"tabular-nums " + (className ?? "")}>{c.toLocaleString()}</span>;
}

/** Walks the scan pool one node at a time and publishes each step; no UI of its own. */
export function ScanTicker({ bus, pool, active, titles, codes, backlinks }: { bus: CloudBus; pool: string[]; active: boolean; titles: Map<string, string>; codes: Map<string, string>; backlinks: Map<string, number> }) {
  const key = pool.join("|");
  useEffect(() => {
    if (!active || pool.length === 0) { bus.emitScan(null); return; }
    let i = 0;
    const step = () => {
      const id = pool[i % pool.length];
      bus.emitScan({ id, i: i % pool.length, n: pool.length });
      bus.event("SCAN", `${codes.get(id) ?? ""} ${(titles.get(id) ?? id).slice(0, 34)} · ${backlinks.get(id) ?? 0} links`);
      i++;
    };
    step();
    const t = setInterval(step, 2400); // not-data: scan ticker over the loaded graph
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bus, key, active]);
  return null;
}

/** Inspector while nothing is focused: the record the scanner is reading. */
export function ScanRecord({ bus, nodeById, codes, degree, palette, kindWord = "TYPE", describe }: {
  bus: CloudBus; nodeById: Map<string, CloudNode>; codes: Map<string, string>; degree: (id: string) => number; palette: CloudPalette;
  /** The word for a node's cluster ("TYPE", "KIND"). */
  kindWord?: string;
  /** The record's last line; Cortex shows its tags. */
  describe?: (n: CloudNode) => string;
}) {
  const s = useScan(bus);
  const n = s ? nodeById.get(s.id) : null;
  if (!s || !n) return <div className="text-pewter">Scanner idle.</div>;
  const col = kindColor(palette, n.type);
  return (
    <div key={s.id} className="space-y-1.5 motion-safe:animate-[cortexIn_0.35s_ease-out]">
      {/* one line: the record's code may shorten (with its title), the counter never wraps */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2 text-[12px]">
        <span className="truncate whitespace-nowrap" style={{ color: col }} title={"SCANNING " + (codes.get(n.id) ?? "")}>SCANNING {codes.get(n.id)}</span>
        <span className="text-pewter tabular-nums whitespace-nowrap">{String(s.i + 1).padStart(3, "0")} / {String(s.n).padStart(3, "0")}</span>
      </div>
      <div className="text-[13px] text-halo leading-snug line-clamp-2" title={n.title}>{n.title}</div>
      <div><span className="text-pewter">{kindWord} </span><span style={{ color: col }}>{kindLabel(palette, n.type)}</span><span className="text-pewter"> · LINKS </span>{degree(n.id)}<span className="text-pewter"> · DEGREE </span>{n.backlinkCount}</div>
      {/* whole on a phone, where there is no hover to read a title; one line with its title from sm up */}
      {(() => { const d = describe ? describe(n) : n.tags.length ? "#" + n.tags.slice(0, 5).join(" #") : "untagged"; return <div className="text-pewter break-words sm:truncate" title={d}>{d}</div>; })()}
      <Bar v={s.i + 1} max={s.n} color={ICE} />
    </div>
  );
}

/** One edge kind as the index panel lists it. */
export interface EdgeKindRow { key: string; code: string; color: string }

/** Graph index: a radar whose sweep is the camera's real azimuth, plus live camera readouts. */
export function IndexBody({ bus, types, counts, maxType, activeType, kindCounts, onType, total, palette, edgeKinds, radarOf }: {
  bus: CloudBus; types: string[]; counts: Record<string, number>; maxType: number; activeType: string | null;
  kindCounts: Record<string, number>; onType: (t: string) => void; total: number; palette: CloudPalette;
  /** Edge kinds to list under the readouts, in order. */
  edgeKinds: EdgeKindRow[];
  /** What the radar's dots are, for its accessible name ("memory types"). */
  radarOf: string;
}) {
  const t = useTelemetry(bus);
  const az = t?.az ?? 0;
  const a = ((az - 90) * Math.PI) / 180;
  const sx = 66 + Math.cos(a) * 58, sy = 66 + Math.sin(a) * 58;
  const wedge = (deg: number) => { const r = ((az - 90 - deg) * Math.PI) / 180; return `${66 + Math.cos(r) * 58},${66 + Math.sin(r) * 58}`; };
  const maxKind = Math.max(1, ...Object.values(kindCounts));
  const col = (ty: string) => kindColor(palette, ty);
  return (
    <div className="flex gap-3">
      <svg viewBox="0 0 132 132" className="w-[124px] h-[124px] shrink-0" role="img" aria-label={`Radar of ${radarOf}; sweep at camera azimuth ${az.toFixed(0)} degrees`}>
        {[20, 39, 58].map((r) => <circle key={r} cx="66" cy="66" r={r} fill="none" stroke="var(--slate)" strokeDasharray="2 3" />)}
        <polygon points={`66,66 ${wedge(0)} ${wedge(14)} ${wedge(28)}`} fill="url(#sweepFade)" />
        <defs>
          <linearGradient id="sweepFade" x1="0" x2="1"><stop offset="0" stopColor={ICE} stopOpacity="0" /><stop offset="1" stopColor={ICE} stopOpacity="0.28" /></linearGradient>
        </defs>
        <line x1="66" y1="66" x2={sx} y2={sy} stroke={ICE} strokeWidth="1.2" />
        {types.map((ty, i) => {
          const bd = t?.typeAz?.[ty] ?? (i / types.length) * 360; // the cluster's real bearing around the orbit target
          const ang = ((bd - 90) * Math.PI) / 180;
          const L = 14 + 44 * (Math.log(1 + (counts[ty] ?? 0)) / Math.log(1 + maxType));
          const x = 66 + Math.cos(ang) * L, y = 66 + Math.sin(ang) * L;
          const near = Math.abs(((bd - az + 540) % 360) - 180) < 20;
          const on = activeType === ty;
          return (
            <g key={ty} className="cursor-pointer" onClick={() => onType(ty)}>
              <line x1="66" y1="66" x2={x} y2={y} stroke={on || near ? col(ty) : "var(--slate)"} strokeWidth={on ? 1.6 : 1} />
              <circle cx={x} cy={y} r={on ? 4.5 : near ? 4 : 2.8} fill={col(ty)} style={{ filter: near ? `drop-shadow(0 0 4px ${col(ty)})` : undefined }} />
            </g>
          );
        })}
        <circle cx="66" cy="66" r="2.5" fill={ICE} />
      </svg>
      <div className="flex-1 min-w-0 space-y-1 text-[12px]">
        {/* the label over its reading, so a narrow column never wraps one into the next row */}
        <div className="leading-tight">
          <div className="text-pewter whitespace-nowrap">IN VIEW</div>
          <div className="text-[15px] text-halo tabular-nums whitespace-nowrap">{(t?.inView ?? 0).toLocaleString()}<span className="text-[12px] text-pewter"> / {total.toLocaleString()}</span></div>
        </div>
        <div className="grid grid-cols-[auto_1fr_auto_1fr] gap-x-1.5 tabular-nums whitespace-nowrap"><span className="text-pewter">AZ</span><span className="text-right">{az.toFixed(1)}°</span><span className="text-pewter">EL</span><span className="text-right">{(t?.el ?? 0).toFixed(1)}°</span></div>
        <div className="grid grid-cols-[auto_1fr_auto_1fr] gap-x-1.5 tabular-nums whitespace-nowrap"><span className="text-pewter">Z</span><span className="text-right">{Math.round(t?.z ?? 0)}</span><span className="text-pewter">FPS</span><span className="text-right text-halo">{t?.fps ?? "--"}</span></div>
        <div className="pt-1 space-y-[3px]">
          {edgeKinds.filter((k) => kindCounts[k.key]).map((k) => (
            <div key={k.key} className="grid grid-cols-[28px_1fr_42px] items-center gap-1.5">
              <span className="text-[12px] text-pewter">{k.code}</span>
              <Bar v={kindCounts[k.key]} max={maxKind} color={k.color} />
              <span className="text-right tabular-nums text-halo">{kindCounts[k.key].toLocaleString()}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const TAG_COLOR: Record<string, string> = {
  LOADER: "var(--ash)", LAYOUT: ICE, CACHE: ICE, SCAN: "var(--pewter)", FOCUS: "var(--halo)", ORBIT: "var(--bone)", TYPE: "var(--bone)", THEME: ICE, MATRIX: ACCENT,
  HIDE: "var(--ash)", SHOW: "var(--ash)", BACK: "var(--ash)", CLEAR: "var(--ash)", KIND: "var(--bone)", EDGE: ICE,
};

/** Console: the running log of what the cloud and the principal did. */
export function ConsoleBody({ bus }: { bus: CloudBus }) {
  const lines = useLog(bus, 10);
  return (
    <div className="space-y-[2px] text-[12px] leading-[1.45]">
      {lines.map((l) => (
        <div key={l.key} className="grid grid-cols-[46px_54px_1fr] gap-1.5 motion-safe:animate-[cortexIn_0.3s_ease-out]">
          <span className="text-pewter tabular-nums">{l.t.toFixed(2)}</span>
          <span style={{ color: TAG_COLOR[l.tag] ?? "var(--ash)" }}>{l.tag}</span>
          <span className="min-w-0 break-words sm:truncate text-ash" title={l.text}>{l.text}</span>
        </div>
      ))}
      <div className="text-pewter"><span>▍</span></div>
    </div>
  );
}

/** A kind × column matrix with a scanner stepping through its non-empty cells. */
/** One matrix row's pitch: a 14 px cell plus the 3 px grid gap. */
export const MATRIX_ROW_PX = 17;

export function MatrixBody({ matrix, cellOn, onCell, palette, colPrefix = "#", relation = "tagged", maxRows }: {
  matrix: CloudMatrix; cellOn: { type: string; tag: string } | null; onCell: (type: string, tag: string) => void; palette: CloudPalette;
  /** Drawn before a column name in the readout ("#" for Cortex's theme tags). */
  colPrefix?: string;
  /** How a row relates to a column in a cell's accessible name ("tagged", "seen by"). */
  relation?: string;
  /**
   * With more rows than this, the rows scroll inside a window this many rows tall under a fixed
   * column header, and the scanner keeps its row in view, so a long matrix never towers over its
   * panel row. Absent, every row is drawn at once.
   */
  maxRows?: number;
}) {
  const cells = useMemo(() => scanCells(matrix), [matrix]);
  const reduced = useReducedMotion();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (reduced || !cells.length) return;
    const t = setInterval(() => setK((x) => (x + 1) % cells.length), 900); // not-data: matrix scanner
    return () => clearInterval(t);
  }, [cells.length, reduced]);
  const cur = cellOn ? cells.find((c) => c.type === cellOn.type && c.tag === cellOn.tag) ?? null : cells[k] ?? null;
  const windowed = maxRows !== undefined && matrix.types.length > maxRows;
  const cols = { gridTemplateColumns: `34px repeat(${matrix.themes.length}, minmax(26px, 1fr))` };
  const header = (
    <>
      <span />
      {matrix.themes.map((t, c) => <span key={t} className={"text-[11px] truncate text-center " + (cur?.c === c ? "text-halo" : "text-pewter")} title={t}>{t.slice(0, 4)}</span>)}
    </>
  );
  const rows = matrix.types.map((t, r) => (
    <div key={t} className="contents">
      <span className={"text-[11px] self-center " + (cur?.r === r ? "text-halo" : "text-pewter")}>{kindShort(palette, t)}</span>
      {matrix.cells[r].map((v, c) => {
        const tag = matrix.themes[c];
        const here = cur?.r === r && cur?.c === c;
        const a = v ? 0.12 + 0.88 * Math.sqrt(v / matrix.max) : 0;
        return (
          <button key={c} disabled={!v} onClick={() => onCell(t, tag)} aria-label={`${kindLabel(palette, t)} ${relation} ${tag}: ${v}`}
            className="h-[14px] disabled:cursor-default motion-safe:transition-shadow motion-safe:duration-300"
            style={{ background: v ? withAlpha("var(--halo)", a) : "color-mix(in srgb, var(--lead) 45%, transparent)", boxShadow: here ? `0 0 0 1px ${ICE}, 0 0 10px ${ICE}` : undefined }} />
        );
      })}
    </div>
  ));
  return (
    <div>
      {windowed ? (
        <div className="overflow-x-auto">
          <div className="grid gap-[3px] mb-[3px]" style={cols}>{header}</div>
          <MatrixWindow rows={maxRows} curRow={cur?.r ?? null} reduced={reduced}>
            <div className="grid gap-[3px]" style={cols}>{rows}</div>
          </MatrixWindow>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <div className="grid gap-[3px]" style={cols}>
            {header}
            {rows}
          </div>
        </div>
      )}
      <div className="mt-2 flex justify-between text-[12px]">
        <span className="text-pewter truncate">{cur ? `${kindLabel(palette, cur.type).toUpperCase()} × ${colPrefix}${cur.tag.toUpperCase()}` : "—"}</span>
        <span className="text-halo tabular-nums">{cur?.v ?? 0}</span>
      </div>
    </div>
  );
}

/**
 * The scrolling window over a long matrix's rows. It follows the scanner's row by setting its own
 * scrollTop (never scrollIntoView, which would scroll the page too), and holds still while the
 * pointer is over it so a reader can scroll it by hand. Fades mark rows hidden above and below.
 */
function MatrixWindow({ rows, curRow, reduced, children }: { rows: number; curRow: number | null; reduced: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const hover = useRef(false);
  const [edge, setEdge] = useState({ above: false, below: true });
  const height = rows * MATRIX_ROW_PX - 3;
  const sync = () => {
    const el = ref.current;
    if (el) setEdge({ above: el.scrollTop > 1, below: el.scrollTop + el.clientHeight < el.scrollHeight - 1 });
  };
  useEffect(() => {
    const el = ref.current;
    if (!el || curRow === null || hover.current) return;
    const top = curRow * MATRIX_ROW_PX, bottom = top + MATRIX_ROW_PX - 3;
    let to = el.scrollTop;
    if (top < el.scrollTop) to = top;
    else if (bottom > el.scrollTop + el.clientHeight) to = bottom - el.clientHeight;
    if (to !== el.scrollTop) el.scrollTo({ top: to, behavior: reduced ? "auto" : "smooth" });
  }, [curRow, reduced]);
  return (
    <div className="relative">
      <div ref={ref} data-matrix-window={rows} onScroll={sync}
        onPointerEnter={() => { hover.current = true; }} onPointerLeave={() => { hover.current = false; }}
        className="overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={{ height }}>
        {children}
      </div>
      {edge.above && <div className="pointer-events-none absolute inset-x-0 top-0 h-3 bg-gradient-to-b from-[color:var(--midnight)] to-transparent" />}
      {edge.below && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-[color:var(--midnight)] to-transparent" />}
    </div>
  );
}

/** Hub bars with a cursor on the node the scanner is reading. */
export function HubsBody({ bus, hubs, focus, lit, onGo, palette }: { bus: CloudBus; hubs: CloudNode[]; focus: string | null; lit: Set<string> | null; onGo: (id: string) => void; palette: CloudPalette }) {
  const s = useScan(bus);
  const top = Math.max(1, hubs[0]?.backlinkCount ?? 1);
  const cur = s ? hubs.find((h) => h.id === s.id) : null;
  return (
    <div>
      <div className="flex items-end gap-[2px] h-[112px]">
        {hubs.map((n) => {
          const on = focus === n.id || (lit?.has(n.id) ?? false);
          const scanning = s?.id === n.id;
          const col = kindColor(palette, n.type);
          return (
            <button key={n.id} onClick={() => onGo(n.id)} title={`${n.title} · ${n.backlinkCount}`} aria-label={`${n.title}, degree ${n.backlinkCount}`}
              className="flex-1 min-w-[3px] motion-safe:transition-[opacity,box-shadow] motion-safe:duration-300 hover:opacity-100"
              style={{
                height: `${Math.max(4, (n.backlinkCount / top) * 100)}%`,
                background: scanning ? "var(--halo)" : col,
                opacity: scanning ? 1 : lit ? (on ? 1 : 0.25) : 0.7,
                boxShadow: scanning || on ? `0 0 9px ${scanning ? ICE : col}` : undefined,
              }} />
          );
        })}
      </div>
      <div className="mt-2 flex justify-between text-[12px]">
        <span className="text-pewter truncate">{cur ? `▸ ${cur.title.toUpperCase().slice(0, 26)}` : `TOP ${hubs[0]?.title.toUpperCase().slice(0, 24) ?? ""}`}</span>
        <span className="text-halo tabular-nums">{cur?.backlinkCount ?? hubs[0]?.backlinkCount ?? 0}</span>
      </div>
    </div>
  );
}
