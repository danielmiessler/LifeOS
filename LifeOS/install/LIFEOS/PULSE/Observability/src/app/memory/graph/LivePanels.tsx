"use client";

// The Cortex instrument deck: the shared graph cloud panels (src/components/cloud/panels.tsx,
// Pulse ISA F13) bound to Cortex's types and link kinds. Every number each panel shows is a
// reading of the cloud or the payload (ISC-72). The Inspector, Graph index and Console are drawn
// here in plain words (Pulse ISA F67: a scanner code, a camera angle or a link-kind abbreviation
// read as debug output to a first-time reader); Hubs and the matrix stay the shared bodies.
import { useEffect, useMemo, useState } from "react";
import { Bar, HubsBody as SharedHubs, ICE } from "../../../components/cloud/panels";
import { kindColor, kindLabel, scanCells } from "../../../components/cloud/cloud-core";
import { useLog, useReducedMotion, useScan, useTelemetry, type CloudBus } from "../../../components/cloud/live";
import { withAlpha } from "@/lib/themes";
import { CORTEX_PALETTE, KIND_LABEL, KIND_ORDER, type MemNode, type PanelStats } from "./cloud-model";

export { ACCENT, Bar, ICE, Num, Panel, ScanTicker, mono } from "../../../components/cloud/panels";

export const typeColor = (t: string) => kindColor(CORTEX_PALETTE, t);
export const typeLabel = (t: string) => kindLabel(CORTEX_PALETTE, t);

// Halo: declared links and wikilinks in halo, inferred in ash, shared tags in slate (they never draw).
const EDGE_KINDS = KIND_ORDER.map((k) => ({ key: k, label: KIND_LABEL[k] ?? k, color: k === "tag" ? "var(--slate)" : k === "inferred" ? "var(--ash)" : "var(--halo)" }));

/** A record's short code ("per:0001 ") at the start of a log line: the cloud's own key, never words for a reader. Pure. */
const CODE_LEAD = /^[a-z]{2,4}:\d{3,5}\s+/;
export function plainLogText(text: string): string {
  return text.replace(CODE_LEAD, "");
}

/** The console's event tags in words. Pure. */
const TAG_WORDS: Record<string, string> = {
  SCAN: "Read", FOCUS: "Focus", TYPE: "Type", THEME: "Theme", MATRIX: "Cell", HIDE: "Hide", SHOW: "Show", CLEAR: "Clear",
  SEARCH: "Search", LOADER: "Loaded", LAYOUT: "Laid out", CACHE: "Layout", ORBIT: "Turn", BACK: "Back", KIND: "Kind", EDGE: "Link",
};
export function tagWord(tag: string): string {
  return TAG_WORDS[tag] ?? (tag ? tag.charAt(0).toUpperCase() + tag.slice(1).toLowerCase() : tag);
}

/** Inspector while nothing is focused: the record the scanner is reading, and the notes it links to. */
export function ScanRecord({ bus, nodeById, degree, neighbors }: {
  bus: CloudBus; nodeById: Map<string, MemNode>; codes?: Map<string, string>; degree: (id: string) => number;
  /** The ids a record links to, best first. */
  neighbors: (id: string) => string[];
}) {
  const s = useScan(bus);
  const n = s ? nodeById.get(s.id) : null;
  if (!s || !n) return <div className="text-pewter">Waiting for the first record.</div>;
  const col = typeColor(n.type);
  const links = neighbors(n.id).map((id) => nodeById.get(id)).filter((x): x is MemNode => !!x).slice(0, 3);
  return (
    <div key={s.id} className="space-y-1.5 motion-safe:animate-[cortexIn_0.35s_ease-out]">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2 text-[12px]">
        <span className="truncate whitespace-nowrap font-semibold" style={{ color: col }}>Reading {typeLabel(n.type).toLowerCase()}</span>
        <span className="text-pewter tabular-nums whitespace-nowrap">{s.i + 1} of {s.n}</span>
      </div>
      <div className="text-[14px] font-semibold text-halo leading-snug line-clamp-2" title={n.title}>{n.title}</div>
      <div className="text-ash">{degree(n.id)} {degree(n.id) === 1 ? "link" : "links"} · cited by {n.backlinkCount}</div>
      {n.tags.length > 0 && <div className="text-pewter break-words sm:truncate" title={"#" + n.tags.join(" #")}>{"#" + n.tags.slice(0, 4).join(" #")}</div>}
      {links.length > 0 && (
        <div className="pt-1 space-y-[2px]">
          <div className="text-[12px] font-semibold text-pewter">Linked to</div>
          {links.map((l) => (
            <div key={l.id} className="flex items-center gap-2 min-w-0">
              <span aria-hidden className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: typeColor(l.type) }} />
              <span className="min-w-0 truncate text-bone" title={l.title}>{l.title}</span>
            </div>
          ))}
        </div>
      )}
      <Bar v={s.i + 1} max={s.n} color={ICE} />
    </div>
  );
}

/**
 * Graph index: a radar of the memory types (the sweep follows the camera when the cloud draws), how many records are in
 * view, and the links by kind, each in words.
 */
export function IndexBody({ bus, types, counts, maxType, activeType, kindCounts, onType, total }: {
  bus: CloudBus; types: string[]; counts: Record<string, number>; maxType: number; activeType: string | null;
  kindCounts: Record<string, number>; onType: (t: string) => void; total: number;
}) {
  const t = useTelemetry(bus);
  const az = t?.az ?? 0;
  const a = ((az - 90) * Math.PI) / 180;
  const sx = 66 + Math.cos(a) * 58, sy = 66 + Math.sin(a) * 58;
  const wedge = (deg: number) => { const r = ((az - 90 - deg) * Math.PI) / 180; return `${66 + Math.cos(r) * 58},${66 + Math.sin(r) * 58}`; };
  const maxKind = Math.max(1, ...Object.values(kindCounts));
  return (
    <div className="flex gap-3">
      <svg viewBox="0 0 132 132" className="w-[112px] h-[112px] shrink-0" role="img" aria-label={"Radar of memory types" + (t ? `; facing ${az.toFixed(0)} degrees` : "")}>
        {[20, 39, 58].map((r) => <circle key={r} cx="66" cy="66" r={r} fill="none" stroke="var(--slate)" strokeDasharray="2 3" />)}
        {t && <polygon points={`66,66 ${wedge(0)} ${wedge(14)} ${wedge(28)}`} fill="url(#cxSweepFade)" />}
        <defs>
          <linearGradient id="cxSweepFade" x1="0" x2="1"><stop offset="0" stopColor={ICE} stopOpacity="0" /><stop offset="1" stopColor={ICE} stopOpacity="0.28" /></linearGradient>
        </defs>
        {t && <line x1="66" y1="66" x2={sx} y2={sy} stroke={ICE} strokeWidth="1.2" />}
        {types.map((ty, i) => {
          const bd = t?.typeAz?.[ty] ?? (i / types.length) * 360;
          const ang = ((bd - 90) * Math.PI) / 180;
          const L = 14 + 44 * (Math.log(1 + (counts[ty] ?? 0)) / Math.log(1 + Math.max(1, maxType)));
          const x = 66 + Math.cos(ang) * L, y = 66 + Math.sin(ang) * L;
          const on = activeType === ty;
          return (
            <g key={ty} className="cursor-pointer" onClick={() => onType(ty)}>
              <title>{typeLabel(ty) + ": " + (counts[ty] ?? 0)}</title>
              <line x1="66" y1="66" x2={x} y2={y} stroke={on ? typeColor(ty) : "var(--slate)"} strokeWidth={on ? 1.6 : 1} />
              <circle cx={x} cy={y} r={on ? 4.5 : 3.2} fill={typeColor(ty)} />
            </g>
          );
        })}
        <circle cx="66" cy="66" r="2.5" fill={ICE} />
      </svg>
      <div className="flex-1 min-w-0 space-y-1.5 text-[12px]">
        <div className="leading-tight">
          <div className="text-pewter whitespace-nowrap">{t ? "In view" : "Records"}</div>
          <div className="text-[15px] text-halo tabular-nums whitespace-nowrap">{(t ? t.inView : total).toLocaleString()}{t && <span className="text-[12px] text-pewter"> of {total.toLocaleString()}</span>}</div>
        </div>
        {t && <div className="text-ash tabular-nums whitespace-nowrap">Turned {Math.round(az)}° · {t.fps} frames a second</div>}
        <div className="pt-0.5 space-y-[4px]">
          {EDGE_KINDS.filter((k) => kindCounts[k.key]).map((k) => (
            <div key={k.key} className="grid grid-cols-[76px_minmax(0,1fr)_36px] items-center gap-1.5">
              <span className="text-[12px] text-pewter truncate">{k.label}</span>
              <Bar v={kindCounts[k.key]} max={maxKind} color={k.color} />
              <span className="text-right tabular-nums text-halo">{kindCounts[k.key].toLocaleString()}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Console: the running log of what the cloud and the reader did, newest last, in words. */
export function ConsoleBody({ bus }: { bus: CloudBus }) {
  const lines = useLog(bus, 9);
  return (
    <div className="space-y-[3px] text-[12px] leading-[1.45]">
      {lines.map((l) => (
        <div key={l.key} className="grid grid-cols-[40px_56px_minmax(0,1fr)] gap-1.5 motion-safe:animate-[cortexIn_0.3s_ease-out]">
          <span className="text-pewter tabular-nums">{l.t < 60 ? l.t.toFixed(0) + " s" : Math.floor(l.t / 60) + " min"}</span>
          <span className="font-semibold text-bone">{tagWord(l.tag)}</span>
          <span className="min-w-0 break-words text-ash">{plainLogText(l.text)}</span>
        </div>
      ))}
      <div className="text-pewter"><span>▍</span></div>
    </div>
  );
}

/** A cell's fill strength for a count, 0 for an empty cell: the square root keeps a few small counts visible. Pure. */
export function cellAlpha(v: number, max: number): number {
  return v > 0 ? 0.12 + 0.88 * Math.sqrt(v / Math.max(1, max)) : 0;
}

const EMPTY_CELL = "color-mix(in srgb, var(--lead) 45%, transparent)";

/**
 * Type × theme: one row per memory type and one column per theme, every name written out in full (Pulse ISA F67: the
 * shared matrix's three-letter row codes and four-letter column cuts read as machine tokens), the column names standing
 * upright so eight of them fit a third of the page, and a key under it saying what the shades mean. A scanner steps
 * through the cells that hold anything; a click lights one.
 */
export function MatrixBody({ stats, cellOn, onCell }: { stats: PanelStats; cellOn: { type: string; tag: string } | null; onCell: (type: string, tag: string) => void }) {
  const matrix = stats.matrix;
  const cells = useMemo(() => scanCells(matrix), [matrix]);
  const reduced = useReducedMotion();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (reduced || !cells.length) return;
    const t = setInterval(() => setK((x) => (x + 1) % cells.length), 900); // not-data: matrix scanner
    return () => clearInterval(t);
  }, [cells.length, reduced]);
  const cur = cellOn ? cells.find((c) => c.type === cellOn.type && c.tag === cellOn.tag) ?? null : cells[k] ?? null;
  const cols = { gridTemplateColumns: `76px repeat(${matrix.themes.length}, minmax(18px, 1fr))` };
  const shades = [1, 0.75, 0.5, 0.25].map((f) => Math.max(1, Math.round(matrix.max * f))).reverse();
  return (
    <div data-cortex-matrix>
      <div className="grid gap-[3px]" style={cols}>
        <span />
        {matrix.themes.map((t, c) => (
          <span key={t} className={"flex justify-center items-end h-[68px] pb-1 text-[11.5px] leading-none " + (cur?.c === c ? "text-halo" : "text-pewter")}>
            <span className="[writing-mode:vertical-rl] rotate-180 whitespace-nowrap">#{t}</span>
          </span>
        ))}
        {matrix.types.map((t, r) => (
          <div key={t} className="contents">
            <span className={"text-[12px] self-center truncate " + (cur?.r === r ? "text-halo" : "text-ash")}>{typeLabel(t)}</span>
            {matrix.cells[r]!.map((v, c) => {
              const tag = matrix.themes[c]!;
              const here = cur?.r === r && cur?.c === c;
              return (
                <button key={c} type="button" disabled={!v} onClick={() => onCell(t, tag)} title={`${typeLabel(t)} tagged #${tag}: ${v}`}
                  aria-label={`${typeLabel(t)} tagged #${tag}: ${v}`}
                  className="h-[14px] disabled:cursor-default motion-safe:transition-shadow motion-safe:duration-300"
                  style={{ background: v ? withAlpha("var(--halo)", cellAlpha(v, matrix.max)) : EMPTY_CELL, boxShadow: here ? `0 0 0 1px ${ICE}, 0 0 10px ${ICE}` : undefined }} />
              );
            })}
          </div>
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-[12px]">
        <span className="text-ash min-w-0">{cur ? <>{typeLabel(cur.type)} tagged <span className="text-bone">#{cur.tag}</span></> : "No cell holds anything yet"}</span>
        <span className="text-halo tabular-nums">{cur ? `${cur.v} ${cur.v === 1 ? "record" : "records"}` : ""}</span>
      </div>
      <div data-matrix-key className="mt-1.5 flex items-center gap-1.5 text-[12px] text-pewter" aria-label={`Shade key: an empty cell holds none; the brightest holds ${matrix.max}`}>
        <span>None</span>
        <span aria-hidden className="w-3.5 h-3.5 rounded-[2px]" style={{ background: EMPTY_CELL }} />
        {shades.map((v, i) => <span key={i} aria-hidden className="w-3.5 h-3.5 rounded-[2px]" style={{ background: withAlpha("var(--halo)", cellAlpha(v, matrix.max)) }} />)}
        <span className="tabular-nums">{matrix.max} records</span>
      </div>
    </div>
  );
}

/** Hub bars with a cursor on the node the scanner is reading. */
export function HubsBody(props: { bus: CloudBus; hubs: MemNode[]; focus: string | null; lit: Set<string> | null; onGo: (id: string) => void }) {
  return <SharedHubs {...props} palette={CORTEX_PALETTE} />;
}
