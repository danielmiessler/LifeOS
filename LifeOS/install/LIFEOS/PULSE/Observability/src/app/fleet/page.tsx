"use client";

/**
 * /fleet — the ships and their skiffs (Pulse ISA F34, F36). Reads /api/fleet (modules/fleet.ts), which reads Fleet's own
 * check state, one activity read per ship (Fleet ISA F13) and Replay's skiff rows. Holds no data of its own.
 *
 * Two colours carry the page: ship work (the ship running the job itself) is cyan, skiff work (the job inside a
 * throwaway VM the ship launched) is hand, and GPU use is violet. A run Fleet placed on a machine (a worker's agent run, a
 * heavy command, a batch job head, a browser check) is blue, drawn from the same source as the status line (ISC-1555). Other load is slate and idle is lead. A machine is drawn skiff-ready only when
 * Fleet's probe said so, and a stale check is marked stale (ISC-688).
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Ship, Cpu, MemoryStick, Sailboat, Activity, Server, Workflow, TriangleAlert, Waves, BrainCircuit, Bot, Box, CircleDot, Globe } from "lucide-react";
import { PageShell, Panel, EmptyState } from "@/components/ui/chrome";
import { useApi } from "@/lib/api";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import SampleMark from "@/components/SampleMark";
import { notSetUp, sampleOf } from "@/lib/samples";
import { countWord } from "@/lib/count-words";
import { fmtClock, fmtDateParts } from "@/lib/time";
import { layoutFleet, connectorSegments, hullRadius, pictureBox, orbitRadius, boatRadius, pillWidth, pillCentre, nameMetrics, nameY, captionY, captionFs, captionText, captionMax, PILL_H, type MapMode } from "./fleetLayout";

type Mode = "idle" | "ship" | "skiffs" | "both";
type Kind = "skiff" | "vm" | "training" | "labelling" | "inference" | "agent" | "tool" | "other";
interface MachineView {
  name: string; os: string; self: boolean; reachable: boolean; error: string | null; checkedAt: string | null;
  chip: string | null; model: string | null; cores: number | null; ramGb: number | null; gpu: { model: string; gb: number } | null;
  load: { load1: number; cpuPct: number; memPct: number; memUsedGb: number } | null;
  inference: { ok: boolean; why: string | null; loaded: string | null; models: number };
  jobs: { ok: boolean; slots: number; why: string | null };
  skiff: { ready: boolean; reason: string | null; lima: string | null };
  /** Set while Fleet reads the machine as struggling; it takes no new work until a check reads it clear. Absent from an older server. */
  trouble?: { kind: "memory" | "disk" | "overloaded"; detail: string } | null;
  placement?: "prefer" | "normal" | "less" | "manual";
}
/** What a struggling machine is short of, and how automatic placement treats a machine, in the page's words. */
const TROUBLE_WORD = { memory: "Short on memory", disk: "Almost out of disk", overloaded: "Overloaded" } as const;
const PLACEMENT_WORD = { prefer: "preferred", less: "used last", manual: "manual only" } as const;
interface SkiffView { name: string; status: string; base: boolean }
interface RunView { at: string; machine: string; skiff: string; exit: number; seconds: number; label?: string | null }
interface ActiveView { machine: string; skiff: string; label: string | null; startedAt: string; status: string }
interface Proc { kind: Kind; label: string; pct: number; memGb: number; startedAt: string; work: boolean; approx?: true; count?: number; gpu?: true; gpuInferred?: true }
interface WorkView { at: string; mode: Mode; ship: number; skiff: number; other: number; gpu: number | null; procs: Proc[] }
interface TrailPoint { t: number; ship: number; skiff: number; other: number; gpu?: number | null }
interface ShipJob { machine: string; kind: Kind; label: string; family?: string; startedAt: string; lastSeen: string; live: boolean; gpu?: true }
/** A run Fleet placed on a machine and still has out (ISC-1555): the status line's own source, never a session, pid or run id. */
type PlacedKind = "worker" | "skiff" | "job" | "browser";
interface PlacedRun { host: string; kind: PlacedKind; label: string; startedAt: string }
interface Status {
  /** False when the roster lists no machines: the page then shows a setup state. */
  configured?: boolean; reason?: string;
  generatedAt: string; checkedAt: string | null; stale: boolean;
  machines: MachineView[]; skiffs: Record<string, SkiffView[] | { error: string }>; runs: RunView[]; active?: ActiveView[];
  work?: Record<string, WorkView>; trail?: Record<string, TrailPoint[]>; shipJobs?: ShipJob[]; placed?: PlacedRun[];
  cpu?: { ship: number; skiff: number; other: number; idle: number; unknown: number };
  modes?: { idle: number; ship: number; skiffs: number; both: number; down: number; unread: number; failed?: number };
  counts: { machines: number; up: number; cores: number; ramGb: number; gpuGb: number; slots: number; inference: number; skiffReady: number; skiffsOut: number; runs24h: number; failed24h: number; medianSeconds: number | null };
  loading: { skiffs: boolean; runs: boolean };
}

/** Ship work gets its own hue (cyan), apart from the halo all text uses, so it reads as a category; skiff work is hand. */
const SHIP = "var(--fleet-ship)", SKIFF = "var(--hand)", OTHER = "var(--slate)", DOWN = "var(--flare)", GPU = "var(--fleet-gpu)", PLACED = "var(--fleet-placed)";
/** What a job runs on: CPU work is teal, GPU work purple.
 *  Ship CPU share uses the same teal, so teal always means CPU and purple always means GPU on this page. */
const CPU = SHIP;
const jobColor = (p: { gpu?: true } | undefined) => (p?.gpu ? GPU : CPU);
const KIND_ICON: Record<Kind, LucideIcon> = { skiff: Sailboat, vm: Box, training: BrainCircuit, labelling: CircleDot, inference: Waves, agent: Bot, tool: Cpu, other: Activity };
const KIND_WORD: Record<Kind, string> = { skiff: "Skiff", vm: "Standing VM, not a skiff", training: "Training", labelling: "Labelling", inference: "Inference", agent: "Agent", tool: "Tool", other: "Other" };
/** One truth for what is running (ISC-739): a ship job is live only while the ship's latest read lists it (Pulse marks it), and a
 *  ship is busy when that read lists ship work on it or a skiff is out from it. Every view reads these two and nothing else. */
const jobLive = (j: ShipJob): boolean => j.live === true;

const skiffsOf = (s: Status, name: string): SkiffView[] => { const v = s.skiffs[name]; return Array.isArray(v) ? v : []; };
const readError = (s: Status, name: string): string | null => { const v = s.skiffs[name]; return v && !Array.isArray(v) ? v.error : null; };
/** The runs Fleet placed on a machine that the page draws (ISC-1555), by the status line's rule: none on a machine that is down, and a placed
 *  skiff left out only while this page's own skiff list already shows a skiff there (an active skiff, or skiff load in the read). */
const skiffShown = (s: Status, name: string): boolean => (s.active ?? []).some((k) => k.machine === name) || (s.work?.[name]?.skiff ?? 0) > 0;
const placedOf = (s: Status, name: string): PlacedRun[] => {
  if (!s.machines.some((m) => m.name === name && m.reachable)) return [];
  const shown = skiffShown(s, name);
  return (s.placed ?? []).filter((p) => p.host === name && !(p.kind === "skiff" && shown));
};
/** What a placed run reads as: a worker is "<lane> <slug>", any other run "<kind> <label>"; hidden, a worker is its lane only and any other run its kind only. */
const placedWord = (p: PlacedRun, hide: boolean): string => {
  if (p.kind === "worker") {
    const cut = p.label.lastIndexOf("/"), lane = cut >= 0 ? p.label.slice(cut + 1) : "", slug = cut >= 0 ? p.label.slice(0, cut) : p.label;
    return hide ? lane || "worker" : lane ? `${lane} ${slug}` : slug || "worker";
  }
  return hide || !p.label || p.label === p.kind ? p.kind : `${p.kind} ${p.label}`;
};
const PLACED_KIND_WORD: Record<PlacedKind, string> = { worker: "Worker run placed by Fleet", skiff: "Skiff placed by Fleet", job: "Job placed by Fleet", browser: "Browser check placed by Fleet" };
const PLACED_ICON: Record<PlacedKind, LucideIcon> = { worker: Bot, skiff: Sailboat, job: Workflow, browser: Globe };
/** A worker run is its machine's agent process, named once as the run, so that process is not also listed as a native job. */
const shipWorkOf = (s: Status, name: string): Proc[] => {
  const worker = placedOf(s, name).some((p) => p.kind === "worker");
  return (s.work?.[name]?.procs ?? []).filter((p) => p.work && p.kind !== "skiff" && !(worker && p.kind === "agent"));
};
const isBusy = (s: Status, name: string): boolean => shipWorkOf(s, name).length > 0 || placedOf(s, name).length > 0 || (s.active ?? []).some((k) => k.machine === name);
/** Runs out for the header and the Running now count: every placed run the page draws, a skiff included while the skiff list does not show it. */
const placedCount = (s: Status): number => s.machines.reduce((n, m) => n + placedOf(s, m.name).length, 0);
const agoS = (iso: string | null, now: number) => (iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 1000)) : null);
const agoText = (s: number | null) => (s == null ? "never" : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`);
const short = (chip: string | null) => (chip ?? "").replace(/\(R\)|\(TM\)|CPU|@.*$/g, "").replace(/\s+/g, " ").trim();
const fmtDur = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`);
const pct1 = (n: number) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);

type ShipMode = Mode | "placed" | "down" | "unread" | "failed";
const modeOf = (s: Status, m: MachineView): ShipMode => {
  if (!m.reachable) return "down";
  const w = s.work?.[m.name];
  // A machine with a run out never reads Idle, and one whose only listed work is placed runs (its worker's own agent process
  // hidden) reads placed whatever the raw mode says; real native jobs or skiffs keep their mode (ISC-1555).
  if (w) return (w.mode === "idle" || w.mode === "ship") && placedOf(s, m.name).length > 0 && shipWorkOf(s, m.name).length === 0 ? "placed" : w.mode;
  const v = s.skiffs[m.name];
  return v && !Array.isArray(v) ? "failed" : "unread";
};
const MODE_TEXT: Record<ShipMode, string> = { ship: "Running native", skiffs: "Running in skiff VMs", both: "Native and in skiff VMs", placed: "Runs placed by Fleet", idle: "Idle", down: "Down", unread: "Reading", failed: "Read failed" };
const MODE_COLOR: Record<ShipMode, string> = { ship: SHIP, skiffs: SKIFF, both: SKIFF, placed: PLACED, idle: "var(--pewter)", down: DOWN, unread: "var(--pewter)", failed: "var(--warn)" };

const MOTION = `
html { --fleet-ship: var(--series-6); --fleet-gpu: var(--series-5); --fleet-placed: var(--series-2); }
@keyframes fleet-orbit { to { transform: rotate(360deg); } }
@keyframes fleet-flow { to { stroke-dashoffset: -28; } }
@keyframes fleet-breathe { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }
@keyframes fleet-stripe { to { transform: translateX(10px); } }
@keyframes fleet-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@keyframes fleet-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
.fleet-orbit { animation: fleet-orbit 14s linear infinite; transform-box: view-box; }
.fleet-flow { animation: fleet-flow 1.6s linear infinite; }
.fleet-breathe { animation: fleet-breathe 2.6s ease-in-out infinite; }
.fleet-stripe { animation: fleet-stripe 0.8s linear infinite; }
.fleet-pulse { animation: fleet-pulse 1.2s ease-in-out infinite; }
.fleet-bob { animation: fleet-bob 1.6s ease-in-out infinite; }
.page-enter:has([data-fleet="right-now"]) { animation: none; }
@media (prefers-reduced-motion: reduce) { .fleet-orbit, .fleet-flow, .fleet-breathe, .fleet-stripe, .fleet-pulse, .fleet-bob { animation: none; } }
`;

/** An arc from frac0 to frac1 of the way round, clockwise from 12 o'clock. */
function arc(cx: number, cy: number, r: number, f0: number, f1: number): string {
  const a0 = Math.max(0, Math.min(0.9999, f0)), a1 = Math.max(a0, Math.min(0.9999, f1));
  const p = (f: number) => [cx + r * Math.cos(f * Math.PI * 2 - Math.PI / 2), cy + r * Math.sin(f * Math.PI * 2 - Math.PI / 2)];
  const [x0, y0] = p(a0), [x1, y1] = p(a1);
  return `M ${x0!.toFixed(2)} ${y0!.toFixed(2)} A ${r} ${r} 0 ${a1 - a0 > 0.5 ? 1 : 0} 1 ${x1!.toFixed(2)} ${y1!.toFixed(2)}`;
}

function Swatch({ color, striped, hollow, label }: { color: string; striped?: boolean; hollow?: boolean; label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-ash whitespace-nowrap">
      <span className="w-3 h-3 rounded-[3px] shrink-0" style={{ background: hollow ? "transparent" : striped ? `repeating-linear-gradient(45deg, ${color} 0 3px, color-mix(in srgb, ${color} 40%, transparent) 3px 6px)` : color, border: hollow ? `1px solid ${color}` : "none" }} />
      {label}
    </span>
  );
}

/** The type ramp (ISC-725): six sizes and no others. 11 small caps labels and chart ticks, 13 body, 15 emphasis,
 *  20 headings and ship names, 32 the page title and capacity figures, 56 the two headline counts. The page root is 13
 *  with tabular figures, so every live number keeps its width as it changes. */
function Head({ icon: Icon, title, meta, children, mark }: { icon: LucideIcon; title: string; meta?: React.ReactNode; children?: React.ReactNode; /** the small Sample mark when the panel draws the shipped sample */ mark?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
      <Icon className="w-5 h-5 shrink-0 text-pewter" strokeWidth={1.6} />
      <h2 className="text-[20px] leading-tight font-bold text-halo">{title}</h2>
      {mark}
      {meta && <span className="text-[13px] text-pewter min-w-0">{meta}</span>}
      {children && <div className="ml-auto flex flex-wrap items-center gap-2 min-w-0">{children}</div>}
    </div>
  );
}

/** Right now (ISC-704, ISC-719, ISC-720, ISC-726): native work on a solid teal ground, skiff VMs behind a dashed edge (a throwaway VM),
 *  and under both every core in the fleet, one square each, grouped by ship. */

/** What kind of box a ship is, from Fleet's own check, drawn so each icon looks like its type of box: the model string first, then the chip (an M1 or M2 Mac mini
 *  is the older wide, flat one; a newer chip is the small tall one), then the OS. */
type DeviceKind = "mini" | "mini-m1" | "studio" | "macpro" | "spark" | "vector" | "tower" | "laptop" | "box";
function deviceKind(model: string | null | undefined, os?: string | null, chip?: string | null): DeviceKind {
  const md = model ?? "";
  if (/DGX|Spark/i.test(md)) return "spark";
  if (/Mac ?mini/i.test(md)) return /\bM[12]\b|Intel/i.test(chip ?? "") ? "mini-m1" : "mini";
  if (/Mac ?Studio/i.test(md)) return "studio";
  if (/Mac ?Pro/i.test(md)) return "macpro";
  if (/MacBook/i.test(md)) return "laptop";
  if (/Lambda|Vector/i.test(md)) return "vector";
  return os === "linux" ? "tower" : "box";
}
const DEVICE_WORD: Record<DeviceKind, string> = { mini: "Mac mini", "mini-m1": "Mac mini (earlier design)", studio: "Mac Studio", macpro: "Mac Pro", spark: "DGX Spark", vector: "Lambda Vector", tower: "Linux tower", laptop: "MacBook", box: "Machine" };

/** What a machine's picture glows with (ISC-733): teal for native CPU work, purple when its GPU leads, hand for skiffs,
 *  flare when down, and ash when idle, the same colours the rest of the page uses for the same things. */
type Tone = "cpu" | "gpu" | "skiff" | "placed" | "idle" | "down";
const TONE_COLOR: Record<Tone, string> = { cpu: SHIP, gpu: GPU, skiff: SKIFF, placed: PLACED, idle: "var(--ash)", down: DOWN };
function toneOf(s: Status, m: MachineView): Tone {
  const md = modeOf(s, m), g = s.work?.[m.name]?.gpu;
  if (md === "down") return "down";
  if (md === "placed") return "placed";
  if (md === "idle" || md === "unread" || md === "failed") return "idle";
  if (m.gpu && g != null && g >= 20) return "gpu";
  return md === "skiffs" ? "skiff" : "cpu";
}

/** Isometric projection: x runs down and right, y down and left, z up. */
const C30 = 0.866, S30 = 0.5;
const iso = (x: number, y: number, z: number): [number, number] => [(x - y) * C30, (x + y) * S30 - z];
/** Face frames: details are drawn flat in a face's own units (u across, v down from the face's top edge) and the matrix
 *  lays them onto the box, so a ring on a face becomes the right ellipse. */
const frontFrame = (D: number, H: number) => `matrix(${C30} ${S30} 0 1 ${-C30 * D} ${S30 * D - H})`;
const sideFrame = (W: number, H: number) => `matrix(${-C30} ${S30} 0 1 ${C30 * W} ${S30 * W - H})`;
const topFrame = (H: number) => `matrix(${C30} ${S30} ${-C30} ${S30} 0 ${-H})`;
const NS = { vectorEffect: "non-scaling-stroke" as const };

/** True proportions in centimetres, with each product's corner radius R (the Mac Pro is drawn a little shallower so its
 *  lattice face leads; above and below hold its handles and feet). */
const SPEC: Record<DeviceKind, { W: number; D: number; H: number; R: number; above?: number; below?: number }> = {
  studio: { W: 19.7, D: 19.7, H: 9.5, R: 2.6 },
  mini: { W: 12.7, D: 12.7, H: 5, R: 2.1 },
  "mini-m1": { W: 19.7, D: 19.7, H: 3.6, R: 2.2 },
  spark: { W: 15, D: 15, H: 5.05, R: 0.7 },
  macpro: { W: 21.8, D: 30, H: 52.9, R: 0.9, above: 7.5, below: 4 },
  vector: { W: 21, D: 42, H: 47, R: 0.4 },
  tower: { W: 21, D: 42, H: 47, R: 0.4 },
  laptop: { W: 30, D: 21, H: 1.6, R: 1, above: 19 },
  box: { W: 18, D: 18, H: 8, R: 0.8 },
};

/** A rounded rectangle's outline in a face's own units, sampled finely enough for its projection to be hulled. */
function rrect(W: number, D: number, r: number, dx = 0): [number, number][] {
  const out: [number, number][] = [];
  const cs: [number, number, number][] = [[W - r, D - r, 0], [r, D - r, 90], [r, r, 180], [W - r, r, 270]];
  for (const [cx, cy, a0] of cs) for (let i = 0; i <= 6; i++) { const a = ((a0 + i * 15) * Math.PI) / 180; out.push([cx + r * Math.cos(a) + dx, cy + r * Math.sin(a) + dx]); }
  return out;
}
/** Convex hull (monotone chain) of projected points: the outline of an extruded rounded box. */
function hull(p: [number, number][]): [number, number][] {
  const s = [...p].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: [number, number][] = [], up: [number, number][] = [];
  for (const q of s) { while (lo.length >= 2 && cross(lo[lo.length - 2]!, lo[lo.length - 1]!, q) <= 0) lo.pop(); lo.push(q); }
  for (const q of [...s].reverse()) { while (up.length >= 2 && cross(up[up.length - 2]!, up[up.length - 1]!, q) <= 0) up.pop(); up.push(q); }
  return [...lo.slice(0, -1), ...up.slice(0, -1)];
}
const closed = (p: [number, number][]) => `M ${p.map(([a, b]) => `${a.toFixed(2)} ${b.toFixed(2)}`).join(" L ")} Z`;

/** A small, fixed scatter for the Spark's metal-foam face: the same on every render, so nothing shimmers. */
const FOAM: [number, number, number][] = Array.from({ length: 150 }, (_, i) => {
  const h = (n: number) => { const x = Math.sin(n * 12.9898 + i * 78.233) * 43758.5453; return x - Math.floor(x); };
  return [h(1), h(2), 0.12 + h(3) * 0.14];
});

/** The machine drawn in the page's own language (ISC-731, ISC-733): a dark glass body in isometric view with its true
 *  rounded corners and luminous edges, and one or two signature details lit bold in the tone colour so they survive at
 *  22 px. Fitted into a size × size box centred on (0,0); sets data-device on its own <g> unless mark is false. */
function DeviceArt({ model, os, chip, size = 100, mark = true, tone = "idle", small = false }: { model?: string | null; os?: string | null; chip?: string | null; size?: number; mark?: boolean; tone?: Tone; small?: boolean }) {
  const kind = deviceKind(model, os, chip);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const ac = TONE_COLOR[tone], lit = tone !== "idle";
  const { W, D, H, R, above = 0, below = 0 } = SPEC[kind];
  const corners = [0, W].flatMap((x) => [0, D].flatMap((y) => [-below, H + above].map((z) => iso(x, y, z))));
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
  const bx = Math.min(...xs), by = Math.min(...ys), bw = Math.max(...xs) - bx, bh = Math.max(...ys) - by;
  const scale = (size * 0.9) / Math.max(bw, bh);
  const edge = kind === "spark" ? "color-mix(in srgb, var(--series-4) 60%, var(--bone))" : "var(--bone)";
  const detail = kind === "spark" && !lit ? "var(--series-4)" : ac;
  // The body: the rounded top and bottom outlines, hulled into one silhouette.
  const ring = rrect(W, D, R);
  const topP = ring.map(([x, y]) => iso(x, y, H)), botP = ring.map(([x, y]) => iso(x, y, 0));
  const sil = hull([...topP, ...botP]);
  const silX = sil.map((p) => p[0]), x0 = Math.min(...silX), x1 = Math.max(...silX);
  const split = (C30 * (W - D) - x0) / (x1 - x0);
  const k = 0.7071, cn: [number, number] = [W - R + R * k, D - R + R * k];
  const floor = rrect(W + 3.2, D + 3.2, R + 1.6, -1.6).map(([x, y]) => iso(x, y, -below));
  const port = (u: number, v: number, w: number, h: number) => <rect key={`p${u}`} x={u} y={v - h / 2} width={w} height={h} rx={h / 2} fill={detail} />;
  const led = (u: number, v: number, r: number) => <circle cx={u} cy={v} r={r} fill={detail} />;
  const seam = (len: number, v: number) => <line x1={R} y1={v} x2={len - R} y2={v} stroke={edge} strokeOpacity={0.4} strokeWidth={1} {...NS} />;

  let back: React.ReactNode = null, front: React.ReactNode = null, side: React.ReactNode = null, top: React.ReactNode = null, over: React.ReactNode = null;
  switch (kind) {
    case "studio": {
      // Mac Studio: a tall rounded square block; a lit vent band all round the base, two USB-C, the SD slot and the light.
      const band = (len: number) => <>
        <rect x={R * 0.45} y={H - (small ? 3.6 : 2.7)} width={len - R * 0.9} height={small ? 3.2 : 2.3} rx={0.7} fill={detail} fillOpacity={lit ? 1 : 0.8} />
        {!small && Array.from({ length: Math.floor((len - R * 1.4) / 0.9) }, (_, i) => <circle key={i} cx={R * 0.7 + 0.45 + i * 0.9} cy={H - 1.55} r={0.3} fill="var(--midnight)" fillOpacity={0.9} />)}
      </>;
      front = <>{band(W)}{port(R + 0.4, H * 0.36, 2.3, 0.95)}{port(R + 3.1, H * 0.36, 2.3, 0.95)}{port(R + 6.2, H * 0.36, 3.8, 0.55)}{led(W - R - 0.6, H * 0.36, 0.45)}</>;
      side = band(D);
      break;
    }
    case "mini": {
      // Mac mini M4 (2024): a 5 × 5 inch, 2 inch tall rounded slab; two USB-C and the headphone jack, lit, on the front.
      front = small
        ? <>{port(W * 0.24, H * 0.47, 2.9, 1.3)}{port(W * 0.24 + 3.8, H * 0.47, 2.9, 1.3)}</>
        : <>{seam(W, H - 0.55)}{led(R + 0.2, H * 0.47, 0.42)}{port(W * 0.36, H * 0.47, 1.9, 0.82)}{port(W * 0.36 + 2.5, H * 0.47, 1.9, 0.82)}<circle cx={W * 0.36 + 5.6} cy={H * 0.47} r={0.52} fill={detail} /></>;
      side = seam(D, H - 0.55);
      break;
    }
    case "mini-m1": {
      // Mac mini M1: the older wide, flat slab, with nothing on the front but the status light.
      front = <>{seam(W, H - 0.55)}{led(W - R - 0.4, H * 0.42, 0.4)}</>;
      side = seam(D, H - 0.55);
      top = <rect x={W * 0.3} y={D * 0.3} width={W * 0.4} height={D * 0.4} rx={W * 0.08} fill="none" stroke={edge} strokeOpacity={0.3} strokeWidth={1} {...NS} />;
      break;
    }
    case "spark": {
      // NVIDIA DGX Spark: a small box whose whole front is metal foam, drawn as a dense lit dot field.
      const fu = W - 1.4, fv = H - 1.4;
      front = <>
        <rect x={0.7} y={0.7} width={fu} height={fv} rx={0.35} fill={detail} fillOpacity={0.08} stroke={edge} strokeOpacity={0.5} strokeWidth={0.8} {...NS} />
        {FOAM.map(([u, v, r], i) => <circle key={i} cx={0.9 + u * (fu - 0.4)} cy={0.9 + v * (fv - 0.4)} r={r} fill={detail} fillOpacity={0.45 + (i % 3) * 0.2} />)}
      </>;
      break;
    }
    case "macpro": {
      // Mac Pro (2019): the lattice tower, with its chunky steel handle arches rising above and its feet below.
      const arch = <path d={`M 1.4 0.6 V -4.6 Q 1.4 -7.4 4.2 -7.4 H ${W - 4.2} Q ${W - 1.4} -7.4 ${W - 1.4} -4.6 V 0.6`} fill="none" stroke={edge} strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" {...NS} />;
      const feet = <>{[1.6, W - 1.6].map((u) => <path key={u} d={`M ${u} ${H - 0.4} V ${H + 3.6}`} stroke={edge} strokeWidth={3.2} strokeLinecap="round" {...NS} />)}</>;
      back = <g transform={frontFrame(0, H)}>{arch}{feet}</g>;
      const rows = Math.floor((H - 2.2) / 1.75), cols = Math.floor((W - 2) / 1.9);
      front = <>
        <rect x={0.8} y={0.8} width={W - 1.6} height={H - 1.6} rx={0.6} fill={detail} fillOpacity={lit ? 0.14 : 0.07} />
        {Array.from({ length: rows }, (_, r) => Array.from({ length: cols - (r % 2) }, (_, c) => (
          <circle key={`${r}-${c}`} cx={1.95 + c * 1.9 + (r % 2) * 0.95} cy={1.9 + r * 1.75} r={0.6} fill="none" stroke={detail} strokeOpacity={lit ? 0.95 : 0.75} strokeWidth={0.8} {...NS} />
        )))}
      </>;
      over = <g transform={frontFrame(D, H)}>{arch}{feet}</g>;
      break;
    }
    case "vector":
    case "tower": {
      // Lambda Vector: a tall black tower with the λ lit on its front panel, three fan rings below it, and through the side
      // glass two GPU slabs. A plain Linux tower is the same case without the mark or the GPUs.
      const gpus = kind === "vector";
      front = <>
        {gpus && <path d={`M ${W * 0.34} 2.4 H ${W * 0.42} L ${W * 0.68} 10.6 M ${W * 0.53} 6.1 L ${W * 0.33} 10.6`} fill="none" stroke={detail} strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" {...NS} />}
        {[18, 28.5, 39].map((v) => <g key={v}>
          <circle cx={W / 2} cy={v} r={4.5} fill={detail} fillOpacity={lit ? 0.12 : 0.06} stroke={detail} strokeWidth={1.3} {...NS} />
          <circle cx={W / 2} cy={v} r={2.7} fill="none" stroke={detail} strokeOpacity={0.45} strokeWidth={0.9} {...NS} />
          <circle cx={W / 2} cy={v} r={0.9} fill={detail} />
        </g>)}
      </>;
      side = <>
        <rect x={3} y={3} width={D - 6} height={H - 9} rx={0.8} fill={detail} fillOpacity={0.05} stroke={edge} strokeOpacity={0.35} strokeWidth={0.8} {...NS} />
        {gpus && [21.5, 27.5].map((v) => <g key={v}>
          <rect x={7} y={v} width={D - 16} height={3.6} rx={0.5} fill={detail} fillOpacity={lit ? 0.7 : 0.45} stroke={detail} strokeWidth={1.2} {...NS} />
          <line x1={7.6} y1={v + 0.5} x2={D - 9.6} y2={v + 0.5} stroke="var(--halo)" strokeOpacity={0.6} strokeWidth={0.9} {...NS} />
        </g>)}
        {gpus && <><rect x={D - 17} y={9.5} width={4.2} height={4.2} rx={0.6} fill="none" stroke={detail} strokeOpacity={0.8} strokeWidth={0.9} {...NS} />
          <path d={`M ${D - 14.9} 9.5 C ${D - 14.9} 6 ${D - 8} 5.5 ${D - 5} 6`} fill="none" stroke={detail} strokeOpacity={0.6} strokeWidth={0.9} {...NS} /></>}
      </>;
      break;
    }
    case "laptop": {
      back = <g transform={frontFrame(0, H)}><rect x={0.6} y={-19} width={W - 1.2} height={18.6} rx={0.8} fill="color-mix(in srgb, var(--navy) 80%, transparent)" stroke={edge} strokeWidth={1.1} {...NS} />
        <rect x={1.8} y={-17.6} width={W - 3.6} height={15.6} rx={0.4} fill={detail} fillOpacity={0.12} /></g>;
      break;
    }
    default:
      front = led(1.6, H / 2, 0.35);
  }
  const g = `da${uid}`;
  return (
    <g transform={`scale(${scale}) translate(${-(bx + bw / 2)} ${-(by + bh / 2)})`} data-device={mark ? kind : undefined}>
      {mark && <title>{model ?? DEVICE_WORD[kind]}</title>}
      <defs>
        <linearGradient id={`${g}b`} gradientUnits="userSpaceOnUse" x1={x0} y1={0} x2={x1} y2={0}>
          <stop offset={0} style={{ stopColor: "var(--navy)", stopOpacity: 0.85 }} />
          <stop offset={Math.max(0, split - 0.06)} style={{ stopColor: "var(--navy)", stopOpacity: 0.8 }} />
          <stop offset={Math.min(1, split + 0.06)} style={{ stopColor: "var(--midnight)", stopOpacity: 0.92 }} />
          <stop offset={1} style={{ stopColor: "var(--midnight)", stopOpacity: 0.92 }} />
        </linearGradient>
        <linearGradient id={`${g}t`} x1="1" y1="1" x2="0" y2="0"><stop offset="0" style={{ stopColor: ac, stopOpacity: lit ? 0.38 : 0.16 }} /><stop offset="1" style={{ stopColor: ac, stopOpacity: 0 }} /></linearGradient>
        <linearGradient id={`${g}f`} x1="0" y1="1" x2="0" y2="0"><stop offset="0" style={{ stopColor: ac, stopOpacity: lit ? 0.24 : 0.08 }} /><stop offset="0.5" style={{ stopColor: ac, stopOpacity: 0 }} /></linearGradient>
      </defs>
      <path d={closed(floor)} fill={lit ? ac : "var(--glow)"} fillOpacity={lit ? 0.16 : 0.06} />
      {back}
      <path d={closed(sil)} fill="none" stroke={lit ? ac : "var(--glow)"} strokeOpacity={lit ? 0.35 : 0.14} strokeWidth={4} strokeLinejoin="round" {...NS} />
      <path d={closed(sil)} fill={`url(#${g}b)`} />
      <path d={closed(sil)} fill={`url(#${g}f)`} />
      <path d={closed(topP)} fill="color-mix(in srgb, var(--lapis) 42%, transparent)" />
      <path d={closed(topP)} fill={`url(#${g}t)`} />
      {top && <g transform={topFrame(H)}>{top}</g>}
      {side && <g transform={sideFrame(W, H)}>{side}</g>}
      {front && <g transform={frontFrame(D, H)}>{front}</g>}
      <line x1={iso(cn[0], cn[1], H)[0]} y1={iso(cn[0], cn[1], H)[1]} x2={iso(cn[0], cn[1], 0)[0]} y2={iso(cn[0], cn[1], 0)[1]} stroke={edge} strokeOpacity={0.45} strokeWidth={1} {...NS} />
      <path d={closed(topP)} fill="none" stroke={lit ? `color-mix(in srgb, ${ac} 60%, var(--bone))` : edge} strokeOpacity={0.85} strokeWidth={1.1} strokeLinejoin="round" {...NS} />
      <path d={closed(sil)} fill="none" stroke={edge} strokeOpacity={0.9} strokeWidth={1.2} strokeLinejoin="round" {...NS} />
      {over}
    </g>
  );
}

/** The machine picture as a standalone icon for HTML rows; the mark sits on the <svg>, so its box is the icon size. */
function DeviceIcon({ model, os, chip, tone = "idle", size = 16, className, style }: { model?: string | null; os?: string | null; chip?: string | null; tone?: Tone; size?: number; className?: string; style?: React.CSSProperties }) {
  const kind = deviceKind(model, os, chip);
  return (
    <svg viewBox="-50 -50 100 100" width={size} height={size} className={`shrink-0 overflow-visible ${className ?? ""}`} style={style} role="img" aria-label={DEVICE_WORD[kind]} data-device={kind}>
      <title>{model ?? DEVICE_WORD[kind]}</title>
      <DeviceArt model={model} os={os} chip={chip} tone={tone} mark={false} small={size < 40} />
    </svg>
  );
}

/** Holds its tallest recent height so the page does not jump up and down: a short job or a
 *  background process that comes and goes for one read no longer moves everything under it. It grows at once and gives
 *  the room back only after the content has stayed smaller for `holdMs`. */
function Steady({ children, className, holdMs = 1_800_000 }: { children: React.ReactNode; className?: string; holdMs?: number }) {
  const outer = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const o = outer.current, i = inner.current;
    if (!o || !i) return;
    let max = 0, tallAt = 0;
    const apply = () => {
      const h = i.offsetHeight, now = Date.now();
      if (h >= max) { max = h; tallAt = now; } else if (now - tallAt > holdMs) { max = h; tallAt = now; }
      o.style.minHeight = `${max}px`;
    };
    const ro = new ResizeObserver(apply);
    ro.observe(i);
    const t = setInterval(apply, 15_000);
    return () => { ro.disconnect(); clearInterval(t); };
  }, [holdMs]);
  return <div ref={outer} className={className} data-steady=""><div ref={inner}>{children}</div></div>;
}

function JobChip({ ship, p, model, os, chip }: { ship: string; p: Proc; model?: string | null; os?: string | null; chip?: string | null }) {
  const col = jobColor(p), Icon = KIND_ICON[p.kind];
  // The label has its own line, so a long job name wraps inside the chip and the chip grows to hold it (ISC-738).
  return (
    <span data-chip="" className="flex items-center gap-2.5 rounded-lg pl-1.5 pr-3 py-1.5 min-w-0 w-full" data-job={p.gpu ? "gpu" : "cpu"}
      title={`${ship}: ${p.label} · ${p.gpu ? "GPU job" : "CPU job"}${p.gpuInferred ? " (inferred: this Mac's GPU is busy and this job uses it)" : ""}`}
      style={{ border: `1px solid color-mix(in srgb, ${col} 55%, transparent)`, background: `color-mix(in srgb, ${col} 12%, transparent)` }}>
      <span data-chip="" className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 shrink-0" style={{ background: col, color: "var(--abyss)" }}>
        <Icon className="w-3.5 h-3.5" strokeWidth={2.2} />
        <span className="font-mono text-[11px] font-bold tracking-wider">{p.gpu ? "GPU" : "CPU"}</span>
      </span>
      <DeviceIcon model={model} os={os} chip={chip} tone={p.gpu ? "gpu" : "cpu"} size={22} />
      <span className="min-w-0 flex-1 flex flex-col leading-snug">
        <span className="text-[13px] font-bold text-halo">{ship}</span>
        <span className="text-[13px] text-ash [overflow-wrap:anywhere]">{p.label}</span>
      </span>
    </span>
  );
}

/** A skiff out now: dashed, because the VM is thrown away when its job ends. */
function SkiffChip({ k, model, os, chip }: { k: ActiveView; model?: string | null; os?: string | null; chip?: string | null }) {
  return (
    <span data-chip="" className="flex items-center gap-2.5 rounded-lg pl-1.5 pr-3 py-1.5 min-w-0 w-full" title={`${k.machine}: ${k.label ?? "unlabelled"} in a skiff VM · ${k.status}`}
      style={{ border: `1px dashed ${SKIFF}`, background: `repeating-linear-gradient(45deg, color-mix(in srgb, ${SKIFF} 16%, transparent) 0 6px, transparent 6px 12px)` }}>
      <span data-chip="" className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 shrink-0" style={{ background: SKIFF, color: "var(--abyss)" }}>
        <Sailboat className="w-3.5 h-3.5" strokeWidth={2.2} />
        <span className="font-mono text-[11px] font-bold tracking-wider">VM</span>
      </span>
      <DeviceIcon model={model} os={os} chip={chip} tone="skiff" size={22} />
      <span className="min-w-0 flex-1 flex flex-col leading-snug">
        <span className="text-[13px] font-bold text-halo">{k.machine}</span>
        <span className="text-[13px] text-ash [overflow-wrap:anywhere]">{k.label ?? "unlabelled"}</span>
      </span>
    </span>
  );
}

/** One core's square, filled from the bottom with native work, then skiff work, then other load, all in core units, so a
 *  job using a fifth of a core fills a fifth of a square instead of rounding away. Null when the core is idle. */
function coreFill(i: number, native: number, skiff: number, other: number): string | null {
  const part = (v: number) => Math.round(Math.max(0, Math.min(1, v - i)) * 100);
  const a = part(native), b = part(native + skiff), c = part(native + skiff + other);
  if (c === 0) return null;
  return `linear-gradient(to top, ${SHIP} 0 ${a}%, ${SKIFF} ${a}% ${b}%, color-mix(in srgb, ${OTHER} 85%, transparent) ${b}% ${c}%, transparent ${c}%)`;
}

const CORE_ROWS = 4;
/** Every core in the fleet as a square, grouped by ship, with the ship's GPU as a purple rule under its cores. */
function CoreField({ s, ordered }: { s: Status; ordered: MachineView[] }) {
  const cpu = s.cpu ?? { ship: 0, skiff: 0, other: 0, idle: 0, unknown: s.counts.cores };
  const gpuShips = s.machines.filter((m) => m.reachable && s.work?.[m.name]?.gpu != null && m.gpu);
  const gpuBusy = gpuShips.filter((m) => (s.work?.[m.name]?.gpu ?? 0) >= 20);
  const legend: { k: string; v: number; color: string; label: string; striped?: boolean; hollow?: boolean }[] = [
    { k: "ship", v: cpu.ship, color: SHIP, label: "Native" },
    { k: "skiff", v: cpu.skiff, color: SKIFF, label: "Skiff VMs" },
    { k: "other", v: cpu.other, color: OTHER, label: "Other load" },
    { k: "idle", v: cpu.idle, color: "var(--slate)", label: "Idle", hollow: true },
    ...(cpu.unknown > 0.05 ? [{ k: "unknown", v: cpu.unknown, color: "var(--lead)", label: "Not read", striped: true }] : []),
  ];
  return (
    <div className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 min-w-0">
        <span className="text-[11px] font-bold uppercase tracking-[0.14em] text-ash whitespace-nowrap">Every core, one square each</span>
        {legend.map((x) => (
          <span key={x.k} className="inline-flex items-center gap-1.5">
            <Swatch color={x.color} striped={x.striped} hollow={x.hollow} label={x.label} />
            <span className="font-mono text-[13px] text-bone">{pct1(x.v)}</span>
          </span>
        ))}
        {gpuShips.length > 0 && (
          <span className="ml-auto inline-flex items-baseline gap-1.5 text-[13px] font-semibold text-ash whitespace-nowrap" data-fleet="gpus">
            <span className="font-mono text-[15px] font-bold" style={{ color: GPU }}>{gpuBusy.length}</span>
            <span>{"of " + countWord(gpuShips.length, "GPU") + " busy"}</span>
            <span className="text-pewter hidden sm:inline whitespace-nowrap">(20% or more)</span>
          </span>
        )}
      </div>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-5 min-w-0 [--cell:12px] sm:[--cell:16px] xl:[--cell:20px]" role="img"
        aria-label={`Fleet cores: ${pct1(cpu.ship)} native, ${pct1(cpu.skiff)} in skiff VMs, ${pct1(cpu.other)} other, ${pct1(cpu.idle)} idle`}>
        {ordered.map((m) => {
          const w = s.work?.[m.name], md = modeOf(s, m), n = Math.max(1, m.cores ?? 1);
          const native = w ? (w.ship / 100) * n : 0, skiff = w ? (w.skiff / 100) * n : 0, other = w ? (w.other / 100) * n : 0;
          const g = m.gpu && w?.gpu != null ? w.gpu : null, unread = !w || md === "down";
          const work = w ? w.ship + w.skiff : 0, workCol = !w || work < 0.05 ? "var(--pewter)" : w.skiff > w.ship ? SKIFF : SHIP;
          return (
            <div key={m.name} className="flex flex-col gap-2 min-w-0"
              title={`${m.name}: ${m.cores ?? "?"} cores · native ${pct1(native)} · skiff ${pct1(skiff)} · other ${pct1(other)}${g != null ? ` · GPU ${g}%` : m.gpu ? "" : " · no GPU"}`}>
              <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${Math.ceil(n / CORE_ROWS)}, var(--cell))`, gridTemplateRows: `repeat(${CORE_ROWS}, var(--cell))` }}>
                {Array.from({ length: n }, (_, i) => {
                  const fill = unread ? null : coreFill(i, native, skiff, other);
                  const bg = unread ? (md === "down" ? `repeating-linear-gradient(45deg, color-mix(in srgb, ${DOWN} 60%, transparent) 0 2px, transparent 2px 5px)` : "repeating-linear-gradient(45deg, var(--lead) 0 2px, transparent 2px 5px)")
                    : fill ?? "color-mix(in srgb, var(--midnight) 40%, transparent)";
                  return <span key={i} className="rounded-[3px]" style={{ gridColumn: Math.floor(i / CORE_ROWS) + 1, gridRow: CORE_ROWS - (i % CORE_ROWS), background: bg,
                    border: "1px solid color-mix(in srgb, var(--slate) 38%, transparent)", boxShadow: fill && i < native ? `0 0 6px color-mix(in srgb, ${SHIP} 50%, transparent)` : undefined }} />;
                })}
              </div>
              <div className="h-[3px] rounded-full overflow-hidden" style={{ background: g == null ? "transparent" : "color-mix(in srgb, var(--midnight) 75%, transparent)", borderTop: g == null ? "1px dashed var(--line-2)" : undefined }}>
                {g != null && <div className="h-full rounded-full" style={{ width: `${g}%`, background: GPU, boxShadow: g >= 20 ? `0 0 6px ${GPU}` : "none" }} />}
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <DeviceIcon model={m.model} os={m.os} chip={m.chip} tone={toneOf(s, m)} size={20} />
                <span className="text-[13px] font-bold text-halo whitespace-nowrap">{m.name}</span>
              </div>
              <span className="font-mono text-[11px] whitespace-nowrap -mt-1">
                {md === "down" ? <span style={{ color: DOWN }}>down</span> : !w ? <span className="text-pewter">reading</span> : <span style={{ color: workCol }}>{`cpu ${pct1(work)}%`}</span>}
                {g != null && <span style={{ color: g >= 20 ? GPU : "var(--pewter)" }}>{` · gpu ${g}%`}</span>}
                {!m.gpu && <span className="text-pewter"> · no gpu</span>}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RightNow({ s, ordered, mark }: { s: Status; ordered: MachineView[]; mark?: React.ReactNode }) {
  const md = s.modes ?? { idle: 0, ship: 0, skiffs: 0, both: 0, down: 0, unread: s.machines.length };
  const jobs = s.machines.flatMap((m) => shipWorkOf(s, m.name).map((p) => ({ ship: m.name, model: m.model, os: m.os, chip: m.chip, p })));
  const byName = new Map(s.machines.map((m) => [m.name, m]));
  const gpuJobs = jobs.filter((j) => j.p.gpu).length, cpuJobs = jobs.length - gpuJobs;
  const out = s.active ?? [], c = s.counts;
  const idleN = s.machines.filter((m) => modeOf(s, m) === "idle").length, placedN = placedCount(s);
  const quiet = [idleN && `${idleN} idle`, md.down && `${md.down} down`, md.unread && `${md.unread} reading`].filter(Boolean).join(" · ");
  return (
    <Panel variant="crystal" className="!p-0 overflow-hidden min-w-0">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] min-w-0" data-fleet="right-now">
        <div data-side="ship" className="flex flex-col gap-4 min-w-0 p-5 sm:p-7"
          style={{ background: `linear-gradient(135deg, color-mix(in srgb, ${SHIP} 12%, transparent), color-mix(in srgb, ${SHIP} 2%, transparent) 75%)` }}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1" title="Native: the job runs straight on the machine, with every core, all its memory, its GPU and its files.">
            <Ship className="w-5 h-5 shrink-0" style={{ color: SHIP }} strokeWidth={1.8} />
            <span className="text-[13px] font-bold uppercase tracking-[0.14em] whitespace-nowrap" style={{ color: SHIP }}>Native</span>
            <span className="text-[13px] text-ash">on the ship itself, with every core, its memory, its GPU and its files</span>
            {mark && <span className="ml-auto">{mark}</span>}
          </div>
          <div className="flex flex-wrap items-end gap-x-10 gap-y-3">
            <div className="flex items-baseline gap-3">
              <span className="font-mono text-[56px] leading-[0.9] font-light text-halo">{jobs.length}</span>
              <span className="text-[15px] font-semibold text-ash">{jobs.length === 1 ? "job running" : "jobs running"}</span>
            </div>
            <div className="flex flex-col gap-1.5 min-w-[200px] flex-1 max-w-[360px] pb-1" data-fleet="cpu-gpu" title="Native jobs by what they run on: purple uses a GPU, teal runs on the CPU">
              <div className="flex items-baseline justify-between gap-4 text-[15px] font-bold">
                <span className="whitespace-nowrap" style={{ color: GPU }}>{`${gpuJobs} GPU`}</span>
                <span className="whitespace-nowrap" style={{ color: CPU }}>{`${cpuJobs} CPU`}</span>
              </div>
              <div className="flex h-2.5 rounded-full overflow-hidden gap-[3px]" style={{ background: "color-mix(in srgb, var(--midnight) 70%, transparent)" }}>
                {gpuJobs > 0 && <div style={{ flex: gpuJobs, background: GPU, boxShadow: `0 0 8px ${GPU}` }} />}
                {cpuJobs > 0 && <div style={{ flex: cpuJobs, background: CPU, boxShadow: `0 0 8px ${CPU}` }} />}
              </div>
            </div>
          </div>
          <Steady className="min-w-0">
            <div className="grid gap-2 min-w-0 [grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))]">
              {jobs.map((j) => <JobChip key={`${j.ship}-${j.p.label}-${j.p.startedAt}`} ship={j.ship} p={j.p} model={j.model} os={j.os} chip={j.chip} />)}
              {jobs.length === 0 && <span className="text-[13px] font-semibold text-pewter">No native jobs</span>}
            </div>
          </Steady>
        </div>
        <div data-side="skiff" className="flex flex-col gap-4 min-w-0 p-5 sm:p-7 border-t lg:border-t-0 lg:border-l border-dashed"
          style={{ borderColor: `color-mix(in srgb, ${SKIFF} 55%, transparent)`, background: `repeating-linear-gradient(135deg, color-mix(in srgb, ${SKIFF} 5%, transparent) 0 10px, transparent 10px 20px)` }}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1" title="Skiff: the ship starts a throwaway VM for one job, with a few cores, no GPU and none of the ship's files, and deletes it when the job ends.">
            <Sailboat className="w-5 h-5 shrink-0" style={{ color: SKIFF }} strokeWidth={1.8} />
            <span className="text-[13px] font-bold uppercase tracking-[0.14em] whitespace-nowrap" style={{ color: SKIFF }}>Skiff VMs</span>
            <span className="text-[13px] text-ash">a throwaway VM for one job</span>
          </div>
          <div className="flex items-baseline gap-3">
            <span className="font-mono text-[56px] leading-[0.9] font-light" style={{ color: out.length ? SKIFF : "var(--pewter)" }}>{out.length}</span>
            <span className="text-[15px] font-semibold text-ash">{out.length === 1 ? "VM out now" : "VMs out now"}</span>
          </div>
          <div className="grid gap-2 min-w-0 [grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))]">
            {out.map((k) => <SkiffChip key={k.skiff} k={k} model={byName.get(k.machine)?.model} os={byName.get(k.machine)?.os} chip={byName.get(k.machine)?.chip} />)}
            {out.length === 0 && <span data-chip="" className="inline-flex justify-self-start items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] font-semibold text-pewter" style={{ border: `1px dashed color-mix(in srgb, ${SKIFF} 45%, transparent)` }}><Sailboat className="w-4 h-4" strokeWidth={1.8} />Nothing in a VM</span>}
          </div>
          <div className="mt-auto flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ash">
            <span><b className="font-mono font-semibold text-halo">{c.runs24h}</b> {c.runs24h === 1 ? "run" : "runs"} in 24 h</span>
            <span style={{ color: c.failed24h ? DOWN : undefined }}>{c.failed24h ? `${c.failed24h} failed` : "none failed"}</span>
            <span title="Median of the last 50 skiff runs">median <b className="font-mono font-semibold text-halo">{c.medianSeconds != null ? `${c.medianSeconds} s` : "—"}</b></span>
            <span><b className="font-mono font-semibold text-halo">{`${c.skiffReady}/${c.up}`}</b> ships skiff-ready</span>
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-4 px-5 sm:px-7 py-5 border-t border-line-1 min-w-0">
        <CoreField s={s} ordered={ordered} />
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 min-w-0">
          <p className="text-[13px] text-pewter min-w-0" data-fleet="native-vs-skiff"><b className="text-ash">Native</b> runs straight on the machine with all its cores, memory and GPU. <b style={{ color: SKIFF }}>Skiff</b> is a throwaway VM for one job: a few cores, no GPU, none of the ship's files, deleted when the job ends.</p>
          {placedN > 0 && <span data-fleet="placed" className="text-[13px] font-bold whitespace-nowrap" style={{ color: PLACED }} title="Runs Fleet placed on a machine and still has out: worker agent runs, heavy commands, batch job heads, browser checks">{`${placedN} ${placedN === 1 ? "run" : "runs"} out, placed by Fleet`}</span>}
          {quiet && <span className="text-[13px] font-semibold text-pewter whitespace-nowrap">{quiet}</span>}
        </div>
      </div>
    </Panel>
  );
}

/** The fleet map: the coordinator at the centre, every other ship around it. The icon is the big part, with the ring and the percentage around it. Each node is the machine's own picture inside its ring.
 *  The outer ring splits the ship's CPU into ship work, skiff work (striped) and other load (ISC-706); the dotted inner arc
 *  is GPU; skiffs out circle their ship as boats; a pill below the picture's lower right carries the percentage. Connectors
 *  are cut so none crosses a name or caption (ISC-735). On a phone (ISC-734) the nodes are smaller, in three columns, with no
 *  captions or connectors. */
function FleetMap({ s }: { s: Status }) {
  const narrow = useNarrow();
  const mode: MapMode = narrow ? "narrow" : "wide";
  // Each kind of drawing fills a different share of its size box, so the page measures the drawn longer axis over the box once
  // and sizes every picture to fill the same share of its hull (ART_FILL).
  const svgRef = useRef<SVGSVGElement>(null);
  const [fit, setFit] = useState<Record<string, number>>({});
  useLayoutEffect(() => {
    const svg = svgRef.current;
    const ppu = svg ? svg.getBoundingClientRect().width / svg.viewBox.baseVal.width : 0;
    if (!svg || !(ppu > 0)) return;
    const next = { ...fit };
    let changed = false;
    svg.querySelectorAll<SVGGElement>("[data-device]").forEach((g) => {
      const size = Number(g.closest("[data-art-size]")?.getAttribute("data-art-size")), kind = g.getAttribute("data-device");
      const b = g.getBoundingClientRect(), ratio = Math.round((Math.max(b.width, b.height) / ppu / size) * 100) / 100;
      if (kind && size > 0 && ratio > 0.2 && ratio < 3 && Math.abs((fit[kind] ?? 1) - ratio) > 0.02) { next[kind] = ratio; changed = true; }
    });
    if (changed) setFit(next);
  });
  const centre = s.machines.find((m) => m.self) ?? s.machines[0];
  const ring = s.machines.filter((m) => m !== centre);
  // Placement is fleetLayout.ts's: the centre first, then the ring; no two nodes overlap and every node stays inside the map (ISC-724).
  const order = centre ? [centre, ...ring] : [];
  const views = order.map((m) => {
    const r = hullRadius(m.cores, mode), w = s.work?.[m.name], md = modeOf(s, m);
    const ship = (w?.ship ?? 0) / 100, skiff = (w?.skiff ?? 0) / 100, other = (w?.other ?? 0) / 100, mem = (m.load?.memPct ?? 0) / 100;
    const out = (s.active ?? []).filter((k) => k.machine === m.name);
    const top = shipWorkOf(s, m.name)[0];
    const placedHere = placedOf(s, m.name).length;
    const caption = md === "down" ? (m.error ?? "unreachable")
      : md === "placed" ? `${placedHere} run${placedHere === 1 ? "" : "s"} out`
      : md === "skiffs" ? `${out.length || ""} skiff${out.length === 1 ? "" : "s"} out`.trim()
      // The boats on the orbit already show the skiffs, so "+ skiffs" is dropped when it would cut the job's own label.
      : md === "both" ? (`${top?.label ?? "ship work"} + skiffs`.length <= captionMax(mode) ? `${top?.label ?? "ship work"} + skiffs` : (top?.label ?? "ship work"))
      : md === "ship" ? (top?.label ?? "ship work") : md === "idle" ? "idle" : md === "failed" ? "read failed" : "reading";
    const workPct = Math.round((ship + skiff) * 100);
    const gpuLead = !!m.gpu && w?.gpu != null && w.gpu >= 20 && md !== "idle";
    return { m, r, w, md, ship, skiff, other, mem, out, top, caption, workPct, gpuLead };
  });
  const lay = useMemo(() => layoutFleet(views.map((v) => v.r), mode), [views.map((v) => v.r).join(","), mode]);
  const W = lay.W, H = lay.H;
  const segs = connectorSegments(lay, views.map((v) => ({ r: v.r, name: v.m.name, caption: v.caption })));
  return (
    <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} className="w-full h-auto block mx-auto" style={narrow ? undefined : { maxWidth: W }} role="img" aria-label="Fleet map: every ship drawn as its machine, what its CPU is doing, and the skiffs it has out">
      <defs>
        <pattern id="fleet-skiff-stripe" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="7" height="7" fill={SKIFF} fillOpacity={0.45} /><rect width="3.5" height="7" fill={SKIFF} />
        </pattern>
      </defs>
      {views.slice(1).map((v, i) => {
        const busy = v.md === "ship" || v.md === "skiffs" || v.md === "both" || v.md === "placed";
        const col = v.md === "down" ? DOWN : v.md === "skiffs" || v.md === "both" ? SKIFF : v.md === "placed" ? PLACED : SHIP;
        return (
          <g key={`lane-${v.m.name}`}>
            {(segs[i] ?? []).map(([x1, y1, x2, y2], k) => (
              <g key={k}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--line-2)" strokeWidth={1} />
                {(busy || v.md === "down") && <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={col} strokeOpacity={v.md === "down" ? 0.8 : 0.7}
                  strokeWidth={1.6} strokeDasharray={v.md === "down" ? "5 6" : "3 11"} className={busy ? "fleet-flow" : undefined} />}
              </g>
            ))}
          </g>
        );
      })}
      {views.map((v, idx) => {
        const { m, r, w, md, ship, skiff, other, mem, out, top, caption, workPct, gpuLead } = v, at = lay.nodes[idx]!;
        const capCol = md === "ship" || md === "both" ? jobColor(top) : MODE_COLOR[md];
        // Translucent like every Pulse panel (ISC-972): tints over transparent, never a solid fill that blocks the backdrop.
        const hullFill = md === "ship" ? `color-mix(in srgb, ${jobColor(top)} 22%, transparent)` : md === "skiffs" ? `color-mix(in srgb, ${SKIFF} 18%, transparent)`
          : md === "both" ? `color-mix(in srgb, ${SHIP} 18%, transparent)` : md === "placed" ? `color-mix(in srgb, ${PLACED} 18%, transparent)` : md === "down" ? "color-mix(in srgb, var(--abyss) 35%, transparent)" : "color-mix(in srgb, var(--lapis) 22%, transparent)";
        const hullStroke = md === "ship" ? jobColor(top) : md === "skiffs" || md === "both" ? SKIFF : md === "placed" ? PLACED : md === "down" ? DOWN : "var(--line-3)";
        const pic = pictureBox(r, fit[deviceKind(m.model, m.os, m.chip)] ?? 1), orbit = orbitRadius(r, mode), boat = boatRadius(mode);
        const { text: nm, fs: nameFs } = nameMetrics(m.name, mode);
        const cap = captionText(caption, mode);
        // The percentage pill sits below the picture's lower right, on the ring's edge: GPU % in purple when the GPU leads, else work CPU % in teal.
        const pillTxt = !m.reachable ? "down" : w ? `${gpuLead ? Math.round(w.gpu!) : workPct}%` : "…";
        const unit = !narrow && m.reachable && w ? (gpuLead ? "gpu" : "cpu") : "";
        const pillCol = !m.reachable ? DOWN : gpuLead ? GPU : md === "idle" || !w ? "var(--ash)" : CPU;
        const pw = pillWidth(pillTxt.length, !!unit), pc = pillCentre(r, pw, mode);
        return (
          <g key={m.name} data-node={m.name} data-busy={String(isBusy(s, m.name))} transform={`translate(${at.x.toFixed(2)} ${at.y.toFixed(2)})`}>
            {(md === "ship" || md === "both") && <circle r={r + 4} fill="none" stroke={SHIP} strokeWidth={6} strokeOpacity={0.18} className="fleet-breathe" style={{ filter: "blur(3px)" }} />}
            <circle r={orbit} fill="none" stroke="var(--slate)" strokeOpacity={m.skiff.ready ? 0.6 : 0.2} strokeDasharray="1 5" />
            <circle r={r + 17} fill="var(--abyss)" fillOpacity={0.22} />
            <circle r={r} fill={hullFill} stroke={hullStroke} strokeWidth={md === "idle" || md === "unread" ? 1.2 : 2} />
            {/* the machine itself, big inside the hull */}
            <g opacity={md === "down" ? 0.45 : 1} data-art-size={pic}><DeviceArt model={m.model} os={m.os} chip={m.chip} tone={toneOf(s, m)} size={pic} /></g>
            {/* CPU ring split by kind: teal ship work, striped skiff work, slate other load */}
            <circle r={r + 8} fill="none" stroke="var(--lead)" strokeWidth={5} />
            {ship > 0.003 && <path d={arc(0, 0, r + 8, 0, ship)} fill="none" stroke={SHIP} strokeWidth={5} strokeLinecap="round" style={{ filter: `drop-shadow(0 0 4px ${SHIP})` }} />}
            {skiff > 0.003 && <path d={arc(0, 0, r + 8, ship, ship + skiff)} fill="none" stroke="url(#fleet-skiff-stripe)" strokeWidth={5} strokeLinecap="butt" style={{ filter: `drop-shadow(0 0 4px ${SKIFF})` }} />}
            {other > 0.003 && <path d={arc(0, 0, r + 8, ship + skiff, ship + skiff + other)} fill="none" stroke={OTHER} strokeWidth={5} strokeLinecap="butt" />}
            {/* GPU arc, dotted, just inside the hull */}
            {(w?.gpu ?? 0) > 2 && <path d={arc(0, 0, r - 5, 0, (w!.gpu ?? 0) / 100)} fill="none" stroke={md === "ship" || md === "both" ? GPU : "var(--ash)"} strokeOpacity={0.95} strokeWidth={3} strokeLinecap="round" strokeDasharray="1 3.5" />}
            {/* memory ring */}
            <circle r={r + 15} fill="none" stroke="var(--lead)" strokeWidth={1.6} />
            {mem > 0.004 && <path d={arc(0, 0, r + 15, 0, mem)} fill="none" stroke={mem > 0.9 ? DOWN : "var(--ash)"} strokeWidth={1.6} strokeLinecap="round" />}
            {out.length > 0 && (
              <g className="fleet-orbit" style={{ transformOrigin: "0px 0px" }}>
                {out.map((k, i) => {
                  const a = (i / out.length) * Math.PI * 2;
                  return <circle key={k.skiff} cx={orbit * Math.cos(a)} cy={orbit * Math.sin(a)} r={boat} fill={SKIFF}
                    style={{ filter: `drop-shadow(0 0 6px ${SKIFF})` }}><title>{`${k.label ?? "unlabelled"} · ${k.status}`}</title></circle>;
                })}
              </g>
            )}
            <g transform={`translate(${pc.x.toFixed(1)} ${pc.y.toFixed(1)})`} data-pill>
              <rect x={-pw / 2} y={-PILL_H / 2} width={pw} height={PILL_H} rx={PILL_H / 2} fill="color-mix(in srgb, var(--abyss) 55%, transparent)" stroke={pillCol} strokeWidth={1.6} />
              <text textAnchor="middle" y={4.5} className="font-mono" fontSize={13} fontWeight={700} fill={pillCol} style={{ fontVariantNumeric: "tabular-nums" }}>
                {unit && <tspan fontSize={11} fontWeight={600} fill="var(--ash)">{unit} </tspan>}{pillTxt}
              </text>
            </g>
            <text y={nameY(r, mode)} textAnchor="middle" className="font-sans" fontSize={nameFs} fontWeight={700} fill="var(--halo)">{nm}</text>
            {cap && <text y={captionY(r)} textAnchor="middle" className="font-mono" fontSize={captionFs()} fontWeight={600} fill={capCol}>{cap}</text>}
            <title>{`${m.name}: ${MODE_TEXT[md]}${caption && narrow ? ` (${caption})` : ""}. Percentage: ${gpuLead ? "GPU busy" : "CPU on ship and skiff work"}. Ship work ${pct1(ship * 100)}%, skiff work ${pct1(skiff * 100)}%, other ${pct1(other * 100)}%, memory ${m.load?.memPct ?? "?"}%.`}</title>
          </g>
        );
      })}
    </svg>
  );
}

/** Two hours of one ship as stacked areas: ship work, skiff work, other load, and a GPU line (ISC-705). A stretch with
 *  no sample (before the first read, a failed read, Pulse down) is hatched, never drawn as a ramp. */
function Trail({ pts, now, hasGpu }: { pts: TrailPoint[]; now: number; hasGpu: boolean }) {
  const W = 200, H = 48, t0 = now - 2 * 3600_000, GAP = 90_000;
  const x = (t: number) => ((Math.max(t0, t) - t0) / (now - t0)) * W;
  // CPU is scaled to its own peak (at least 10%) so a light job still shows; GPU always reads 0-100.
  const peak = Math.max(10, ...pts.map((p) => p.ship + p.skiff + p.other));
  const ceil = peak <= 10 ? 10 : peak <= 25 ? 25 : peak <= 50 ? 50 : 100;
  const y = (v: number) => H - (Math.min(ceil, v) / ceil) * H;
  const yg = (v: number) => H - (Math.min(100, v) / 100) * H;
  const runs: TrailPoint[][] = [];
  for (const p of pts) { const last = runs.at(-1); if (last && p.t - last.at(-1)!.t <= GAP) last.push(p); else runs.push([p]); }
  const gaps: [number, number][] = [];
  let prev = t0;
  for (const r of runs) { if (r[0]!.t - prev > GAP) gaps.push([prev, r[0]!.t]); prev = r.at(-1)!.t; }
  if (now - prev > GAP) gaps.push([prev, now]);
  const band = (r: TrailPoint[], lo: (p: TrailPoint) => number, hi: (p: TrailPoint) => number) =>
    `M ${r.map((p) => `${x(p.t).toFixed(1)} ${y(hi(p)).toFixed(1)}`).join(" L ")} L ${[...r].reverse().map((p) => `${x(p.t).toFixed(1)} ${y(lo(p)).toFixed(1)}`).join(" L ")} Z`;
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-12 block rounded-[4px]" style={{ background: "color-mix(in srgb, var(--midnight) 45%, transparent)" }} role="img" aria-label="Two hours of ship and skiff work">
        <defs><pattern id="trail-none" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.5" height="6" fill="var(--lead)" /></pattern></defs>
        {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} stroke="var(--line-1)" vectorEffect="non-scaling-stroke" />)}
        {gaps.map(([a, b]) => x(b) - x(a) > 0.5 && <rect key={a} x={x(a)} y={0} width={x(b) - x(a)} height={H} fill="url(#trail-none)" opacity={0.6}><title>Not sampled</title></rect>)}
        <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--lead)" />
        {runs.filter((r) => r.length > 1).map((r) => (
          <g key={r[0]!.t}>
            <path d={band(r, () => 0, (p) => p.ship)} fill={SHIP} fillOpacity={0.75} />
            <path d={band(r, (p) => p.ship, (p) => p.ship + p.skiff)} fill={SKIFF} fillOpacity={0.8} />
            <path d={band(r, (p) => p.ship + p.skiff, (p) => p.ship + p.skiff + p.other)} fill={OTHER} fillOpacity={0.55} />
            <path d={`M ${r.map((p) => `${x(p.t).toFixed(1)} ${y(p.ship + p.skiff + p.other).toFixed(1)}`).join(" L ")}`} fill="none" stroke="var(--bone)" strokeOpacity={0.45} strokeWidth={1} vectorEffect="non-scaling-stroke" />
            {hasGpu && r.some((p) => p.gpu != null) && <path d={`M ${r.filter((p) => p.gpu != null).map((p) => `${x(p.t).toFixed(1)} ${yg(p.gpu!).toFixed(1)}`).join(" L ")}`} fill="none" stroke={GPU} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />}
          </g>
        ))}
      </svg>
      {/* The time ends on one line and the scale on its own, so a narrow card never runs the four captions together. */}
      <div className="flex justify-between gap-x-2 font-mono text-[11px] text-pewter">
        <span className="whitespace-nowrap">2 h ago</span>
        <span className="whitespace-nowrap">now</span>
      </div>
      <div className="flex flex-wrap gap-x-3 font-mono text-[11px] text-pewter">
        <span className="whitespace-nowrap">{`cpu max ${ceil}%`}</span>
        {hasGpu && <span className="whitespace-nowrap" style={{ color: GPU }}>gpu max 100%</span>}
      </div>
    </div>
  );
}

function SplitBar({ w }: { w: WorkView | undefined }) {
  if (!w) return <div className="h-2.5 rounded-full bg-[color:var(--midnight)] border border-line-1" />;
  const idle = Math.max(0, 100 - w.ship - w.skiff - w.other);
  return (
    <div className="flex h-2.5 w-full rounded-full overflow-hidden bg-[color:var(--midnight)] border border-line-1">
      <div style={{ width: `${w.ship}%`, background: SHIP, boxShadow: w.ship ? `0 0 8px ${SHIP}` : "none" }} />
      <div style={{ width: `${w.skiff}%`, background: `repeating-linear-gradient(45deg, ${SKIFF} 0 4px, color-mix(in srgb, ${SKIFF} 55%, transparent) 4px 8px)`, boxShadow: w.skiff ? `0 0 8px ${SKIFF}` : "none" }} />
      <div style={{ width: `${w.other}%`, background: OTHER }} />
      <div style={{ width: `${idle}%` }} />
    </div>
  );
}

function Light({ on, label, why }: { on: boolean; label: string; why?: string | null }) {
  return (
    <span title={on ? label : `${label}: ${why ?? "off"}`} className="inline-flex items-center gap-1.5 text-[13px] font-semibold whitespace-nowrap" style={{ color: on ? "var(--ash)" : "var(--pewter)" }}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: on ? "var(--ash)" : "transparent", border: on ? "none" : "1px solid var(--slate)" }} />
      {label}
    </span>
  );
}

/** One run: an icon for its kind, its label, how long it has run, and on its own line what kind of thing it is, so the
 *  native-versus-VM note ("Standing VM, not a skiff") always shows in full (ISC-737). Labels wrap; nothing is cut. */
function RunLine({ icon: Icon, color, label, kind, secs, pct, approx, cores, unit, unitWhy }: { icon: LucideIcon; color: string; label: string; kind: string; secs: number; pct?: number; approx?: boolean; cores?: number | null; unit?: "CPU" | "GPU" | "VM" | "RUN"; unitWhy?: string }) {
  const used = pct != null && cores ? (pct / 100) * cores : null;
  const usedText = used == null ? null : used >= 10 ? String(Math.round(used)) : used >= 0.1 ? used.toFixed(1) : "<0.1";
  return (
    <div className="flex items-start gap-2.5 min-w-0">
      <Icon className={`w-4 h-4 shrink-0 mt-[3px] ${color === SKIFF ? "fleet-bob" : ""}`} style={{ color }} strokeWidth={1.9} />
      {unit && <span data-chip="" title={unitWhy} className="shrink-0 mt-[2px] rounded-[4px] px-1.5 py-px font-mono text-[11px] font-bold tracking-wider" style={{ color: "var(--abyss)", background: color }}>{unit}</span>}
      <div className="min-w-0 flex-1 flex flex-col">
        {/* On a narrow card the cores and time drop under the label instead of squeezing it to a word a line (Pulse ISA F67). */}
        <div className="flex flex-wrap items-baseline gap-x-3 min-w-0">
          <span className="text-[15px] font-bold grow basis-[11rem] min-w-0 [overflow-wrap:anywhere]" style={{ color: unit ? color : "var(--halo)" }}>{label}</span>
          <span className="shrink-0 font-mono text-[13px] whitespace-nowrap" style={{ color }}>
            {used != null && <span className="text-ash" title={`${pct1(pct!)}% of the ship`}>{approx ? "≈" : ""}{usedText} cores · </span>}{fmtDur(secs)}
          </span>
        </div>
        <span className="text-[13px] text-pewter" data-fleet-note={kind === KIND_WORD.vm ? "standing-vm" : undefined}>{kind}</span>
      </div>
    </div>
  );
}

/** One run Fleet placed here (ISC-1555): blue, worded as the status line words it; under observer mode a worker is its lane and any other run its kind. */
function PlacedLine({ p, now }: { p: PlacedRun; now: number }) {
  const { observerMode } = useObserverMode();
  return <RunLine icon={PLACED_ICON[p.kind]} color={PLACED} unit="RUN" unitWhy="A run Fleet placed on this machine" label={placedWord(p, observerMode)} kind={PLACED_KIND_WORD[p.kind]} secs={Math.max(0, Math.round((now - Date.parse(p.startedAt)) / 1000))} />;
}

const unitWhyOf = (p: Proc) => (p.gpuInferred ? "GPU job: this Mac's GPU is busy and this is the job that uses it (a Mac cannot list GPU processes without root)" : p.gpu ? "GPU job: listed on the GPU by nvidia-smi" : "CPU job");

/** The deck: one row per ship with its mode, what is on it, its split, its trail and its hardware (ISC-705). */
function Deck({ s, now, ordered }: { s: Status; now: number; ordered: MachineView[] }) {
  return (
    <div className="flex flex-col gap-3" data-fleet="deck">
      {ordered.map((m) => {
        const w = s.work?.[m.name], md = modeOf(s, m);
        const shipWork = shipWorkOf(s, m.name);
        const out = (s.active ?? []).filter((k) => k.machine === m.name);
        const otherTop = (w?.procs ?? []).filter((p) => !p.work).slice(0, 2);
        const base = skiffsOf(s, m.name).some((k) => k.base);
        const accent = MODE_COLOR[md], lit = md !== "idle" && md !== "unread";
        return (
          <Panel key={m.name} variant="crystal" className="relative overflow-hidden !p-0 min-w-0">
            <span aria-hidden className="absolute left-0 top-0 bottom-0 w-1" style={{ background: accent, boxShadow: lit ? `0 0 14px ${accent}` : "none", opacity: lit ? 1 : 0.3 }} />
            <div data-ship={m.name} data-busy={String(isBusy(s, m.name))} className="grid grid-cols-1 lg:grid-cols-[minmax(200px,1.1fr)_minmax(240px,2fr)_minmax(220px,1.4fr)_minmax(150px,0.8fr)] gap-x-8 gap-y-3 pl-6 pr-5 py-4 items-center min-w-0">
              <div className="min-w-0 flex items-center gap-3.5">
                <span className="grid place-items-center w-12 h-12 rounded-xl shrink-0" style={{ background: `color-mix(in srgb, ${accent} ${lit ? 14 : 6}%, transparent)`, border: `1px solid color-mix(in srgb, ${accent} ${lit ? 45 : 22}%, transparent)` }}>
                  <DeviceIcon model={m.model} os={m.os} chip={m.chip} tone={toneOf(s, m)} size={38} />
                </span>
                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                    <span className="text-[20px] leading-tight font-bold text-halo min-w-0 [overflow-wrap:anywhere]" title={m.name}>{m.name}</span>
                    {/* A sample's ship is never "this machine": the reader's own computer is not on the sample (ISC-1340). */}
                    {m.self && !sampleOf(s) && <span className="text-[11px] font-bold uppercase tracking-[0.12em] text-pewter whitespace-nowrap">this machine</span>}
                    {m.placement && m.placement !== "normal" && PLACEMENT_WORD[m.placement] && <span data-placement={m.placement} title="How automatic placement treats this machine (fleet prefer)" className="text-[11px] font-bold uppercase tracking-[0.12em] text-pewter whitespace-nowrap">{PLACEMENT_WORD[m.placement]}</span>}
                  </div>
                  {m.trouble && m.trouble.kind in TROUBLE_WORD && <span data-ship-trouble={m.trouble.kind} title={m.trouble.detail} className="inline-flex items-center gap-1.5 text-[13px] font-bold" style={{ color: DOWN }}><TriangleAlert className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />{`${TROUBLE_WORD[m.trouble.kind]} · no new work`}</span>}
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-bold" style={{ color: accent }}>
                    {md === "skiffs" || md === "both" ? <Sailboat className="w-3.5 h-3.5" strokeWidth={2} /> : md === "ship" ? <Ship className="w-3.5 h-3.5" strokeWidth={2} /> : md === "down" ? <TriangleAlert className="w-3.5 h-3.5" strokeWidth={2} /> : null}
                    {MODE_TEXT[md]}
                  </span>
                  <span className="text-[13px] text-pewter">{m.reachable ? short(m.chip) : m.error ?? "no answer"}</span>
                  {m.reachable && <span className="text-[13px] text-pewter">{`${m.cores ?? "?"} cores · ${m.ramGb ?? "?"} GB`}</span>}
                </div>
              </div>
              <div className="flex flex-col gap-2 min-w-0">
                {shipWork.map((p) => <RunLine key={`${p.label}-${p.startedAt}`} icon={KIND_ICON[p.kind]} color={jobColor(p)} unit={p.gpu ? "GPU" : "CPU"} unitWhy={unitWhyOf(p)} label={p.label} kind={p.count && p.count > 1 ? `${KIND_WORD[p.kind]} · ${p.count} processes` : KIND_WORD[p.kind]} secs={Math.max(0, Math.round((now - Date.parse(p.startedAt)) / 1000))} pct={p.pct} approx={p.approx} cores={m.cores} />)}
                {out.map((k) => <RunLine key={k.skiff} icon={Sailboat} color={SKIFF} unit="VM" unitWhy="In a skiff: a throwaway VM" label={k.label ?? "unlabelled"} kind="Skiff" secs={Math.max(0, Math.round((now - Date.parse(k.startedAt)) / 1000))} />)}
                {placedOf(s, m.name).map((p) => <PlacedLine key={`${p.kind}-${p.label}-${p.startedAt}`} p={p} now={now} />)}
                {!shipWork.length && !out.length && (placedOf(s, m.name).length === 0 || (!w && readError(s, m.name))) && <span className="text-[13px] font-semibold text-pewter">{md === "down" ? "Unreachable" : w ? "Nothing running" : readError(s, m.name) ? <span style={{ color: "var(--warn)" }}>{`Activity read failed: ${readError(s, m.name)}`}</span> : "Reading what's running…"}</span>}
                <span className="block text-[13px] font-mono text-pewter truncate min-h-[1.5em]">{otherTop.length > 0 ? `also busy: ${otherTop.map((p) => `${p.label} ${m.cores ? ((p.pct / 100) * m.cores).toFixed(1) : pct1(p.pct)} ${m.cores ? "cores" : "%"}`).join(" · ")}` : ""}</span>
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
                  <span style={{ color: SHIP }}>native {pct1(w?.ship ?? 0)}%</span>
                  <span style={{ color: SKIFF }}>skiff VM {pct1(w?.skiff ?? 0)}%</span>
                  <span className="text-pewter">other {pct1(w?.other ?? 0)}%</span>
                </div>
                <SplitBar w={w} />
                {m.gpu && w?.gpu != null && (
                  <div className="flex items-center gap-2" title={`GPU ${w.gpu}%`}>
                    <span className="font-mono text-[11px] w-8" style={{ color: w.gpu >= 20 ? GPU : "var(--pewter)" }}>gpu</span>
                    <div className="flex-1 h-2.5 rounded-full overflow-hidden bg-[color:var(--midnight)] border border-line-1">
                      <div className="h-full" style={{ width: `${w.gpu}%`, background: GPU, boxShadow: w.gpu >= 20 ? `0 0 8px ${GPU}` : "none" }} />
                    </div>
                    <span className="font-mono text-[11px] text-ash w-9 text-right">{w.gpu}%</span>
                  </div>
                )}
                <Trail pts={s.trail?.[m.name] ?? []} now={now} hasGpu={!!m.gpu} />
              </div>
              <div className="flex flex-col gap-2 min-w-0">
                <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[13px] text-ash">
                  <span>mem {m.load?.memPct ?? "—"}%</span>
                  {m.gpu ? <span className="text-pewter">gpu {m.gpu.gb} GB</span> : <span className="text-pewter">no GPU</span>}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  <Light on={m.inference.ok} label="Inference" why={m.inference.why} />
                  <Light on={m.jobs.ok} label={m.jobs.ok ? `Jobs ×${m.jobs.slots}` : "Jobs"} why={m.jobs.why} />
                  <Light on={m.skiff.ready && base} label="Skiffs" why={m.skiff.ready ? "no base parked" : m.skiff.reason} />
                </div>
              </div>
            </div>
          </Panel>
        );
      })}
    </div>
  );
}

/** Activity on every ship's lane: ship jobs (halo) and skiffs (hand) as bars from start to end, stacked when they
 *  overlap; work still running grows to the now line (ISC-702, ISC-706). */
/** The width the activity chart keeps on a phone; the card scrolls sideways past it. */
const NARROW_TIMELINE_W = 600;

function ActivityTimeline({ s, now, win, narrow = false }: { s: Status; now: number; win: number; narrow?: boolean }) {
  // Drawn at the width it is shown at, one unit to one pixel, so its text keeps its real size on a phone (ISC-734).
  const box = useRef<HTMLDivElement>(null);
  const [px, setPx] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setPx(Math.round(el.clientWidth));
    const ro = new ResizeObserver(read);
    ro.observe(el); read();
    return () => ro.disconnect();
  }, []);
  const names = s.machines.map((m) => m.name);
  const t0 = now - win, t1 = now + win * 0.025;
  // On a phone the chart keeps a readable width and scrolls sideways inside its card, rather than shrinking its bars and
  // labels to fit 390 px (Pulse ISA F67, wave 7).
  const W = narrow ? Math.max(px, NARROW_TIMELINE_W) : px || 1000, L = narrow ? 104 : 140, R = narrow ? 10 : 14, bar = narrow ? 16 : 14, gap = 4, pad = 10;
  type Bar = { key: string; machine: string; a: number; b: number; label: string; state: "ok" | "fail" | "out" | "ship" | "shipLive"; tip: string; gpu?: boolean };
  const bars: Bar[] = [];
  for (const j of s.shipJobs ?? []) {
    const a = Date.parse(j.startedAt), seen = Date.parse(j.lastSeen), live = jobLive(j);
    const b = live ? now : seen;
    if (b < t0) continue;
    bars.push({ key: `ship-${j.machine}-${j.label}-${j.startedAt}`, machine: j.machine, a, b, label: j.label, gpu: !!j.gpu, state: live ? "shipLive" : "ship",
      tip: `${j.machine} · on the ship · ${j.label} · ${KIND_WORD[j.kind]} · ${live ? `running ${fmtDur(Math.round((now - a) / 1000))}` : `ended ${fmtClock(j.lastSeen)}`}` });
  }
  for (const r of s.runs) {
    const b = Date.parse(r.at), a = b - r.seconds * 1000;
    if (b < t0) continue;
    bars.push({ key: `${r.machine}-${r.skiff}`, machine: r.machine, a, b, label: r.label ?? "", state: r.exit === 0 ? "ok" : "fail",
      tip: `${r.machine} · skiff · ${r.label ?? "unlabelled"} · exit ${r.exit} · ${r.seconds} s · finished ${fmtClock(r.at)}` });
  }
  for (const k of s.active ?? []) {
    const a = Date.parse(k.startedAt);
    bars.push({ key: `${k.machine}-${k.skiff}`, machine: k.machine, a, b: now, label: k.label ?? "", state: "out",
      tip: `${k.machine} · skiff · ${k.label ?? "unlabelled"} · ${k.status} · out ${Math.round((now - a) / 1000)} s` });
  }
  const rowsOf = new Map<string, number[]>(), rowIx = new Map<string, number>();
  for (const b of [...bars].sort((x, y) => x.a - y.a)) {
    const ends = rowsOf.get(b.machine) ?? [];
    let i = ends.findIndex((e) => e < Math.max(b.a, t0) - win * 0.002);
    if (i < 0) { i = ends.length; ends.push(b.b); } else ends[i] = b.b;
    rowsOf.set(b.machine, ends); rowIx.set(b.key, i);
  }
  const laneH = (n: string) => pad * 2 + Math.max(1, rowsOf.get(n)?.length ?? 1) * (bar + gap) - gap;
  const top = new Map<string, number>(); let y = 0;
  for (const n of names) { top.set(n, y); y += laneH(n); }
  const H = y + 30;
  const x = (t: number) => L + ((Math.max(t0, t) - t0) / (t1 - t0)) * (W - L - R);
  const ticks = Array.from({ length: narrow ? 4 : 6 }, (_, i) => t0 + (win * i) / (narrow ? 3 : 5));
  const multiDay = win > 30 * 3600_000;
  const fillOf = { ok: "color-mix(in srgb, var(--hand) 55%, transparent)", fail: "color-mix(in srgb, var(--flare) 75%, transparent)", out: "url(#skiff-out)", ship: "color-mix(in srgb, var(--fleet-ship) 22%, transparent)", shipLive: "color-mix(in srgb, var(--fleet-ship) 58%, transparent)" } as const;
  const strokeOf = { ok: SKIFF, fail: DOWN, out: SKIFF, ship: SHIP, shipLive: SHIP } as const;
  return (
    <div ref={box} className={`w-full min-w-0${narrow ? " overflow-x-auto" : ""}`} data-fleet="timeline">
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className={narrow ? "block max-w-none" : "block max-w-full"} role="img" aria-label="Ship work and skiff work by machine over time">
      <defs>
        <pattern id="skiff-out" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="10" height="10" fill="color-mix(in srgb, var(--hand) 45%, transparent)" />
          <rect width="4" height="10" fill="var(--hand)" className="fleet-stripe" />
        </pattern>
      </defs>
      {s.machines.map((m, i) => { const n = m.name, cy = top.get(n)! + laneH(n) / 2; return (
        <g key={n}>
          {i % 2 === 0 && <rect x={L} y={top.get(n)!} width={W - L - R} height={laneH(n)} fill="var(--surface-1, transparent)" fillOpacity={0.35} />}
          {!narrow && <g transform={`translate(18 ${cy})`}><DeviceArt model={m.model} os={m.os} chip={m.chip} tone={toneOf(s, m)} size={30} /></g>}
          <text x={L - (narrow ? 8 : 12)} y={cy + 4.5} textAnchor="end" fontSize={narrow ? 12 : 13} fontWeight={600} fill="var(--bone)" className="font-sans">{n}</text>
        </g>
      ); })}
      {ticks.map((t) => <line key={`g${t}`} x1={x(t)} x2={x(t)} y1={0} y2={y} stroke="var(--slate)" strokeOpacity={0.35} strokeDasharray="1 5" />)}
      {bars.map((b) => {
        const bx = x(b.a), bw = Math.max(3, x(b.b) - bx), by = top.get(b.machine);
        if (by == null) return null;
        const yy = by + pad + (rowIx.get(b.key) ?? 0) * (bar + gap);
        const live = b.state === "out" || b.state === "shipLive";
        const glow = b.state === "out" ? SKIFF : b.state === "shipLive" ? (b.gpu ? GPU : CPU) : null;
        return (
          <g key={b.key}>
            <rect x={bx} y={yy} width={bw} height={bar} rx={4} fill={b.state === "ship" || b.state === "shipLive" ? `color-mix(in srgb, ${b.gpu ? GPU : CPU} ${b.state === "shipLive" ? 58 : 22}%, transparent)` : fillOf[b.state]} stroke={b.state === "ship" || b.state === "shipLive" ? (b.gpu ? GPU : CPU) : strokeOf[b.state]} strokeWidth={1}
              style={{ filter: glow ? `drop-shadow(0 0 2.5px ${glow})` : undefined }}><title>{b.tip}</title></rect>
            {live && <circle cx={bx + bw} cy={yy + bar / 2} r={4} fill={glow!} className="fleet-pulse" />}
            {bw > 46 && b.label && <text x={bx + 6} y={yy + bar - (narrow ? 4.5 : 3.5)} fontSize={11} fontWeight={700} fill={b.state === "ship" || b.state === "fail" ? "var(--bone)" : "var(--abyss)"} className="font-mono" pointerEvents="none">{barLabel(b.label, bw)}</text>}
          </g>
        );
      })}
      <line x1={x(now)} x2={x(now)} y1={0} y2={y} stroke="var(--hand)" strokeOpacity={0.8} strokeWidth={1.2} />
      <text x={x(now)} y={y + 24} textAnchor="middle" fontSize={11} fontWeight={700} fill="var(--hand)" className="font-mono">now</text>
      {ticks.slice(0, -1).map((t) => (
        <text key={t} x={x(t)} y={H - 6} textAnchor="middle" fontSize={11} fill="var(--pewter)" className="font-mono">
          {multiDay ? fmtDateParts(new Date(t), { month: "short", day: "numeric" }) : fmtClock(new Date(t))}
        </text>
      ))}
    </svg>
    </div>
  );
}

/** A bar's label as it fits inside the bar (about 7 px a character), cut with an ellipsis; the bar's title holds it whole. */
function barLabel(label: string, bw: number): string {
  const fit = Math.floor((bw - 12) / 7);
  return label.length <= fit ? label : label.slice(0, Math.max(1, fit - 1)).trimEnd() + "…";
}

const WINDOWS = [{ k: "15m", ms: 15 * 60_000 }, { k: "1h", ms: 3600_000 }, { k: "6h", ms: 6 * 3600_000 }, { k: "24h", ms: 86400_000 }, { k: "14d", ms: 14 * 86400_000 }] as const;

/** Jobs by label over the record: skiff runs and ship jobs side by side. */
function Jobs({ s }: { s: Status }) {
  type Row = { label: string; where: "ship" | "skiff"; gpu: boolean; n: number; running?: number; ships: number; med: number | null; failed: number; last: string };
  const rows: Row[] = [];
  const by = new Map<string, RunView[]>();
  for (const r of s.runs) { const k = r.label ?? "unlabelled"; by.set(k, [...(by.get(k) ?? []), r]); }
  for (const [label, rs] of by) {
    const secs = rs.map((r) => r.seconds).sort((a, b) => a - b);
    rows.push({ label, where: "skiff", gpu: false, n: rs.length, failed: rs.filter((r) => r.exit !== 0).length, med: secs[Math.floor(secs.length / 2)]!, ships: new Set(rs.map((r) => r.machine)).size, last: rs.at(-1)!.at });
  }
  const sj = new Map<string, ShipJob[]>();
  for (const j of s.shipJobs ?? []) { const k = j.family ?? j.label; sj.set(k, [...(sj.get(k) ?? []), j]); }
  for (const [label, js] of sj) {
    const done = js.filter((j) => !jobLive(j));
    const secs = done.map((j) => Math.round((Date.parse(j.lastSeen) - Date.parse(j.startedAt)) / 1000)).sort((a, b) => a - b);
    rows.push({ label, where: "ship", gpu: js.some((j) => j.gpu), n: js.length, running: js.length - done.length, failed: 0, med: secs.length ? secs[Math.floor(secs.length / 2)]! : null, ships: new Set(js.map((j) => j.machine)).size, last: js.map((j) => j.lastSeen).sort().at(-1)! });
  }
  rows.sort((a, b) => b.last.localeCompare(a.last));
  if (!rows.length) return <div className="text-[13px] font-semibold text-pewter py-2">No jobs in the record yet.</div>;
  const most = Math.max(1, ...rows.slice(0, 10).map((j) => j.n));
  return (
    <div className="flex flex-col min-w-0" data-fleet="jobs">
      <div className="grid grid-cols-1 xl:grid-flow-col xl:grid-rows-5 gap-x-12 min-w-0">
      {rows.slice(0, 10).map((j) => { const col = j.where === "skiff" ? SKIFF : j.gpu ? GPU : CPU, colour = j.where === "skiff" ? "skiff" : j.gpu ? "gpu" : "cpu"; return (
        <div key={`${j.where}-${j.label}`} data-gpu={j.gpu ? "true" : "false"} className="grid grid-cols-[auto_minmax(0,1fr)] sm:grid-cols-[auto_minmax(0,1fr)_minmax(90px,150px)_auto_auto] items-center gap-x-4 gap-y-1 py-2.5 border-b border-line-1 min-w-0">
          {j.where === "skiff" ? <Sailboat className="w-4 h-4" style={{ color: SKIFF }} strokeWidth={1.8} /> : <Ship className="w-4 h-4" style={{ color: col }} strokeWidth={1.8} />}
          <span className="min-w-0 flex flex-col">
            <span className="text-[15px] font-semibold text-bone [overflow-wrap:anywhere]">{j.label}</span>
            <span className="font-mono text-[11px] text-pewter" title="median time of finished runs">{`${j.where === "skiff" ? "in skiff VMs" : j.gpu ? "native GPU" : "native CPU"} · ${j.ships} ${j.ships === 1 ? "ship" : "ships"} · median ${j.med != null ? fmtDur(j.med) : "—"}`}</span>
          </span>
          <span className="hidden sm:flex items-center gap-2 min-w-0" title={`${j.n} ${j.n === 1 ? "run" : "runs"}`}>
            <span className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: "color-mix(in srgb, var(--midnight) 70%, transparent)" }}>
              <span className="block h-full rounded-full" data-bar="" data-colour={colour} style={{ width: `${(j.n / most) * 100}%`, background: j.where === "skiff" ? `repeating-linear-gradient(45deg, ${SKIFF} 0 4px, color-mix(in srgb, ${SKIFF} 55%, transparent) 4px 8px)` : col }} />
            </span>
          </span>
          {/* On a phone the run count and its state sit on their own line under the job's, so the name and its line get the
              card's whole width; from sm up they are columns again. */}
          <span className="col-start-2 flex flex-wrap items-center gap-x-3 sm:contents">
          <span className="font-mono text-[13px] text-ash whitespace-nowrap sm:text-right">{countWord(j.n, "run")}</span>
          <span className="font-mono text-[13px] whitespace-nowrap sm:text-right sm:min-w-[84px]" style={{ color: j.failed ? DOWN : j.running ? col : "var(--pewter)" }}>{j.where === "ship" ? (j.running ? `${j.running} running` : "finished") : j.failed ? `${j.failed} failed` : "all ok"}</span>
          </span>
        </div>
      ); })}
      </div>
      {rows.length > 10 && <div className="pt-2 font-mono text-[13px] text-pewter">+{rows.length - 10} more</div>}
    </div>
  );
}

/** Memory on every ship now: RAM used of each ship's total, and
 *  whether its GPU shares that memory (Apple silicon, the Spark) or has its own. */
function MemoryBars({ ordered }: { ordered: MachineView[] }) {
  return (
    <div className="flex-1 flex flex-col justify-between gap-2 min-w-0">
      {ordered.map((m) => {
        const pct = m.load?.memPct ?? null, used = m.load?.memUsedGb ?? null;
        const unified = !!m.gpu && m.ramGb != null && m.gpu.gb === m.ramGb;
        const hot = pct != null && pct > 90;
        return (
          <div key={m.name} className="grid grid-cols-[22px_auto_minmax(40px,1fr)] sm:grid-cols-[22px_104px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 min-w-0"
            title={`${m.name}: ${used ?? "?"} of ${m.ramGb ?? "?"} GB RAM in use${m.gpu ? (unified ? `; the GPU shares this memory` : `; GPU has its own ${m.gpu.gb} GB`) : "; no GPU"}`}>
            <DeviceIcon model={m.model} os={m.os} chip={m.chip} size={22} />
            <span className="text-[13px] font-bold text-halo whitespace-nowrap sm:truncate">{m.name}</span>
            <span className="h-2.5 rounded-full overflow-hidden border border-line-1" style={{ background: "color-mix(in srgb, var(--midnight) 70%, transparent)" }}>
              <span className="block h-full rounded-full" style={{ width: `${pct ?? 0}%`, background: hot ? DOWN : "linear-gradient(90deg, color-mix(in srgb, var(--ash) 55%, transparent), var(--bone))" }} />
            </span>
            <span className="col-start-2 col-span-2 sm:col-start-auto sm:col-span-1 font-mono text-[11px] text-ash whitespace-nowrap sm:text-right sm:min-w-[148px]">
              {m.reachable && used != null ? `${Math.round(used)}/${m.ramGb ?? "?"} GB` : "—"}
              <span style={{ color: m.gpu ? (unified ? "var(--pewter)" : GPU) : "var(--pewter)" }}>{m.gpu ? (unified ? " · shared GPU" : ` · GPU ${m.gpu.gb} GB`) : " · no GPU"}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The fleet's standing capacity, from Fleet's own check. */
function Capacity({ c }: { c: Status["counts"] }) {
  const items: { k: string; v: React.ReactNode; u?: string; icon: LucideIcon; why?: string }[] = [
    { k: "Ships up", v: `${c.up}/${c.machines}`, icon: Ship },
    { k: "Cores", v: c.cores, icon: Cpu },
    { k: "Memory", v: c.ramGb, u: "GB", icon: MemoryStick },
    { k: "GPU memory", v: c.gpuGb, u: "GB", icon: Server },
    { k: "Job slots", v: c.slots, icon: Workflow },
    { k: "Inference", v: `${c.inference}/${c.up}`, icon: BrainCircuit, why: "Ships up whose model server answers" },
  ];
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-px rounded-xl overflow-hidden border border-line-1" style={{ background: "var(--line-1)" }}>
      {items.map(({ k, v, u, icon: Icon, why }) => (
        <div key={k} className="flex flex-col gap-2.5 px-4 py-4 min-w-0" style={{ background: "color-mix(in srgb, var(--abyss) 30%, transparent)" }}>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.12em] text-pewter whitespace-nowrap" title={why}><Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} />{k}</span>
          <span className="flex items-baseline gap-1"><span className="font-mono text-[32px] leading-none font-light text-halo">{v}</span>{u && <span className="text-[13px] text-pewter">{u}</span>}</span>
        </div>
      ))}
    </div>
  );
}

/** The page's own header, on the ramp (32 and 15), with how fresh the reads are. */
/**
 * One notice for the whole fleet while any machine is struggling (Fleet ISA ISC-250): which machine, what it is short of
 * in Fleet's own figures, and what that changes. Nothing is drawn when every machine is fine, however busy.
 */
function Struggling({ machines, stale }: { machines: MachineView[]; stale: boolean }) {
  const sick = machines.filter((m) => m.trouble && m.trouble.kind in TROUBLE_WORD);
  if (!sick.length) return null;
  return (
    <div data-fleet="trouble" role="status" className="relative overflow-hidden min-w-0 rounded-xl pl-5 pr-4 py-3.5 flex items-start gap-3" style={{ background: `color-mix(in srgb, ${DOWN} 9%, transparent)`, border: `1px solid color-mix(in srgb, ${DOWN} 45%, transparent)` }}>
      <span aria-hidden className="absolute left-0 top-0 bottom-0 w-1" style={{ background: DOWN }} />
      <TriangleAlert className="w-5 h-5 shrink-0 mt-0.5" style={{ color: DOWN }} strokeWidth={2} />
      <div className="min-w-0 flex flex-col gap-1">
        <span className="text-[15px] font-bold text-halo">{sick.length === 1 ? "One machine is struggling" : `${sick.length} machines are struggling`}</span>
        {sick.map((m) => (
          <span key={m.name} data-trouble={m.name} className="text-[13px] text-ash min-w-0"><b className="text-halo">{m.name}</b>{` · ${String(m.trouble!.detail ?? TROUBLE_WORD[m.trouble!.kind]).replace(/^./, (c) => c.toUpperCase())}`}</span>
        ))}
        <span className="text-[13px] text-pewter">{`No new work is sent to ${sick.length === 1 ? "it" : "them"} until the next check reads ${sick.length === 1 ? "it" : "them"} clear. Work already running there finishes.${stale ? " This is from Fleet's last check, which is now stale." : ""}`}</span>
      </div>
    </div>
  );
}

function FleetHeader({ children }: { children?: React.ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 min-w-0">
      <div className="min-w-0">
        <h1 className="flex items-center gap-3 text-[32px] leading-[1.1] font-light text-halo"><Ship className="w-7 h-7 text-pewter shrink-0" strokeWidth={1.4} />Fleet</h1>
        <p className="mt-2 text-[15px] leading-snug text-ash max-w-[780px]">The ships are the machines. A ship runs work itself, natively, or launches a skiff, a throwaway VM, for one job and hauls it back in.</p>
      </div>
      {children && <div className="flex flex-col items-start sm:flex-row sm:flex-wrap sm:items-center gap-x-5 gap-y-1.5 min-w-0">{children}</div>}
    </header>
  );
}

function Fresh({ ok, title, children }: { ok: boolean; title: string; children: React.ReactNode }) {
  return (
    <span title={title} className="inline-flex items-center gap-2 text-[13px] font-semibold whitespace-nowrap" style={{ color: ok ? "var(--ash)" : DOWN }}>
      <span className={`w-1.5 h-1.5 rounded-full ${ok ? "fleet-breathe" : "fleet-pulse"}`} style={{ background: ok ? SHIP : DOWN }} />
      {children}
    </span>
  );
}

/** True below the sm breakpoint, where the charts switch to their narrow drawing. */
function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const q = window.matchMedia("(max-width: 639px)");
    const on = () => setNarrow(q.matches);
    on(); q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return narrow;
}

export default function FleetPage() {
  const [busy, setBusy] = useState(false);
  const { data, isPending, isError } = useApi<Status>("/api/fleet", { refetchInterval: busy ? 4000 : 10000 });
  const [now, setNow] = useState(() => Date.now());
  const [picked, setWinK] = useState<(typeof WINDOWS)[number]["k"] | null>(null);
  const s = data;
  const working = s ? Object.values(s.work ?? {}).some((w) => w.mode !== "idle") || (s.active?.length ?? 0) > 0 || s.machines.some((m) => placedOf(s, m.name).length > 0) : false;
  // Until a window is picked, open on the smallest window that holds the latest start, so short bursts are drawn wide.
  const latest = s ? Math.max(0, ...s.runs.map((r) => Date.parse(r.at) - r.seconds * 1000), ...(s.active ?? []).map((k) => Date.parse(k.startedAt)), ...(s.shipJobs ?? []).map((j) => Date.parse(j.startedAt))) : 0;
  // Latched once chosen, so a short new job does not snap the window on the next poll.
  const auto = useRef<(typeof WINDOWS)[number]["k"] | null>(null);
  if (!auto.current && s) auto.current = WINDOWS.find((w) => latest && now - latest < w.ms * 0.8)?.k ?? "14d";
  const winK = picked ?? auto.current ?? "1h";
  const narrow = useNarrow();
  useEffect(() => { setBusy(working); }, [working]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), busy ? 1000 : 5000); return () => clearInterval(t); }, [busy]);
  const ordered = useMemo(() => {
    if (!s) return [];
    const rank: Record<ShipMode, number> = { both: 0, skiffs: 1, ship: 2, placed: 2, idle: 3, unread: 4, failed: 5, down: 6 };
    return [...s.machines].sort((a, b) => rank[modeOf(s, a)] - rank[modeOf(s, b)] || Number(b.self) - Number(a.self) || (b.cores ?? 0) - (a.cores ?? 0));
  }, [s]);
  if (isPending) return <PageShell><div className="text-[13px] tabular-nums"><FleetHeader><Fresh ok title="Reading the fleet">Reading the fleet…</Fresh></FleetHeader></div></PageShell>;
  if (isError || !s) return <PageShell><div className="flex flex-col gap-6 text-[13px] tabular-nums"><FleetHeader /><EmptyState icon={Ship} title="Fleet unavailable" hint="The Pulse fleet module did not answer." /></div></PageShell>;
  // A roster never filled draws the shipped sample under its mark (Pulse ISA F67, ISC-1325); only a bare unset answer, or
  // a roster the reader emptied, draws the setup state.
  const sample = sampleOf(s);
  // every sampled panel says so in its own header; the setup action stands once, under the page title
  const chip = sample ? <SampleMark sample={sample} compact /> : undefined;
  if (notSetUp(s) || s.machines.length === 0) return <PageShell><div className="flex flex-col gap-6 text-[13px] tabular-nums"><FleetHeader /><EmptyState icon={Ship} title="No machines in the fleet yet" hint={s.reason ?? "List the machines you want watched and they appear here."} /></div></PageShell>;
  const checked = agoS(s.checkedAt, now);
  const readAt = Object.values(s.work ?? {}).map((w) => w.at).sort().at(-1) ?? null;
  const readAge = agoS(readAt, now);
  const blocked = s.machines.filter((m) => m.reachable && !m.skiff.ready);
  const shipJobsN = s.machines.reduce((n, m) => n + shipWorkOf(s, m.name).length, 0), skiffsN = s.active?.length ?? 0, placedN = placedCount(s);
  return (
    <PageShell>
      <div className="flex flex-col gap-7 min-w-0 text-[13px] tabular-nums" data-sampled={sample ? "" : undefined}>
        <style>{MOTION}</style>
        {/* First on the page, above the title: on a phone the title block alone fills the first screen. */}
        <Struggling machines={s.machines} stale={s.stale} />
        <FleetHeader>
          {sample && <SampleMark sample={sample} />}
          {readAge != null && <Fresh ok={readAge < 180} title="When Pulse last read what each ship is running">{`Activity read ${agoText(readAge)}`}</Fresh>}
          {s.stale
            ? <Fresh ok={false} title="Fleet's check is older than 15 minutes">{`Stale · checked ${agoText(checked)}`}</Fresh>
            : <Fresh ok title="When Fleet last checked each ship's hardware and logins">{`Hardware checked ${agoText(checked)}`}</Fresh>}
        </FleetHeader>

        <RightNow s={s} ordered={ordered} mark={chip} />

        {/* Two balanced columns: the map with the fleet's capacity under it, and what runs now with memory under it, each
            column's last panel taking up the slack so neither stands over a blank block (Pulse ISA F67, 1440 dead space). */}
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 min-w-0">
          <div className="xl:col-span-7 min-w-0 flex flex-col gap-4">
          <Panel variant="crystal" className="flex relative overflow-hidden min-w-0 flex-col gap-3">
            <Head icon={Waves} title="Fleet map" meta="each ship drawn as its kind of box" mark={chip} />
            <div className="flex flex-col min-w-0"><FleetMap s={s} /></div>
            <div className="flex flex-wrap justify-center gap-x-5 gap-y-2">
              <Swatch color={CPU} label="CPU job" />
              <Swatch color={GPU} label="GPU job and GPU use" />
              <Swatch color={SKIFF} label="Skiff VM" />
              <Swatch color={PLACED} label="Run placed by Fleet" />
              <Swatch color={OTHER} label="Other load" />
              <Swatch color={DOWN} label="Unreachable" />
            </div>
            <p className="text-center text-[13px] text-pewter">picture: the machine · ring: CPU by kind · dotted inner arc: GPU · pill: GPU % when the GPU leads, else work CPU % · boats: skiffs</p>
          </Panel>
          <Panel variant="crystal" className="flex-1 min-w-0 flex flex-col gap-4">
            <Head icon={Server} title="Capacity" meta="the whole fleet, from Fleet's own check" mark={chip} />
            <Capacity c={s.counts} />
          </Panel>
          </div>
          <div className="xl:col-span-5 min-w-0 flex flex-col gap-4">
          <Panel variant="crystal" className="min-w-0 flex flex-col gap-4">
            <Head icon={Activity} mark={chip} title="Running now" meta={`${placedN > 0 ? `${placedN} ${placedN === 1 ? "run" : "runs"} out · ` : ""}${shipJobsN} native ${shipJobsN === 1 ? "job" : "jobs"} · ${skiffsN} ${skiffsN === 1 ? "skiff" : "skiffs"} out`} />
            <Steady><div className="flex flex-col gap-4" data-fleet="running">
              {ordered.filter((m) => isBusy(s, m.name)).map((m) => {
                const w = s.work?.[m.name], md = modeOf(s, m);
                const sw = shipWorkOf(s, m.name);
                const out = (s.active ?? []).filter((k) => k.machine === m.name);
                return (
                  <div key={m.name} data-ship={m.name} data-busy="true" className="flex flex-col gap-2 min-w-0 pb-4 border-b border-line-1 last:border-b-0 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-w-0">
                      <span className="inline-flex items-center gap-2 text-[15px] font-bold text-halo min-w-0"><DeviceIcon model={m.model} os={m.os} chip={m.chip} tone={toneOf(s, m)} size={22} /><span className="min-w-0 [overflow-wrap:anywhere]" title={m.name}>{m.name}</span></span>
                      <span className="font-mono text-[13px] whitespace-nowrap" style={{ color: MODE_COLOR[md] }}>{MODE_TEXT[md]}{w?.gpu != null && w.gpu > 2 ? <span style={{ color: w.gpu >= 20 ? GPU : "var(--ash)" }}>{` · gpu ${w.gpu}%`}</span> : null}</span>
                    </div>
                    {sw.map((p) => <RunLine key={`${p.label}-${p.startedAt}`} icon={KIND_ICON[p.kind]} color={jobColor(p)} unit={p.gpu ? "GPU" : "CPU"} unitWhy={unitWhyOf(p)} label={p.label} kind={KIND_WORD[p.kind]} secs={Math.max(0, Math.round((now - Date.parse(p.startedAt)) / 1000))} pct={p.pct} approx={p.approx} cores={m.cores} />)}
                    {out.map((k) => <RunLine key={k.skiff} icon={Sailboat} color={SKIFF} unit="VM" unitWhy="In a skiff: a throwaway VM" label={k.label ?? "unlabelled"} kind="Skiff" secs={Math.max(0, Math.round((now - Date.parse(k.startedAt)) / 1000))} />)}
                    {placedOf(s, m.name).map((p) => <PlacedLine key={`${p.kind}-${p.label}-${p.startedAt}`} p={p} now={now} />)}
                  </div>
                );
              })}
              {!working && <div className="text-[15px] font-semibold text-pewter py-2">{s.loading.skiffs ? "Reading every ship…" : "Nothing running. Every ship is idle and no skiff is out."}</div>}
            </div></Steady>
          </Panel>
          <Panel variant="crystal" className="flex-1 min-w-0 flex flex-col gap-4">
            <Head icon={MemoryStick} title="Memory" meta="RAM in use on each ship now" mark={chip} />
            <MemoryBars ordered={ordered} />
          </Panel>
          </div>
        </div>

        {blocked.length > 0 && (
          <Panel className="flex items-start gap-3">
            <TriangleAlert className="w-5 h-5 text-warn shrink-0 mt-0.5" strokeWidth={1.6} />
            <div className="min-w-0">
              <div className="text-[15px] font-bold text-bone">{blocked.map((m) => m.name).join(" and ")} can't launch skiffs yet</div>
              <div className="text-[13px] text-ash">{blocked[0]!.skiff.reason}.</div>
            </div>
          </Panel>
        )}

        <Panel variant="crystal" className="min-w-0 flex flex-col gap-4">
          <Head icon={Activity} mark={chip} title="Activity" meta={s.loading.runs ? "reading the record…" : "start to end on each ship · bright is running now · red failed"}>
            <div className="flex gap-1" role="tablist" aria-label="Time window">
              {WINDOWS.map((w) => (
                <button key={w.k} data-chip="" role="tab" aria-selected={winK === w.k} onClick={() => setWinK(w.k)}
                  className="px-3 py-1 rounded-md font-mono text-[13px] font-semibold border transition-colors"
                  style={{ borderColor: winK === w.k ? "var(--hand)" : "var(--line-1)", color: winK === w.k ? "var(--abyss)" : "var(--pewter)", background: winK === w.k ? "var(--hand)" : "transparent" }}>{w.k}</button>
              ))}
            </div>
          </Head>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            <Swatch color={CPU} label="Native CPU job" />
            <Swatch color={GPU} label="Native GPU job" />
            <Swatch color={SKIFF} striped label="Skiff VM out now" />
            <Swatch color="color-mix(in srgb, var(--hand) 55%, transparent)" label="Skiff finished" />
            <Swatch color={DOWN} label="Skiff failed" />
          </div>
          <Steady>{s.runs.length || s.active?.length || s.shipJobs?.length ? <ActivityTimeline s={s} now={now} win={WINDOWS.find((w) => w.k === winK)!.ms} narrow={narrow} /> : <EmptyState icon={Sailboat} title={s.loading.runs ? "Reading runs from the record" : "No work recorded yet"} />}</Steady>
          <div className="text-[13px] text-pewter">Ship jobs go back 24 hours, sampled every 30 seconds; skiff runs come from the record and go back 14 days.</div>
        </Panel>

        <div className="flex flex-col gap-4 min-w-0">
          <Head icon={Ship} title="Ships" meta="what each ship is running · its CPU split now · the last two hours" mark={chip} />
          <Steady><Deck s={s} now={now} ordered={ordered} /></Steady>
        </div>

        <Panel variant="crystal" className="min-w-0 flex flex-col gap-3">
          <Head icon={Workflow} title="Jobs" meta="by job · how many runs · state" mark={chip} />
          <Steady><Jobs s={s} /></Steady>
        </Panel>
      </div>
    </PageShell>
  );
}
