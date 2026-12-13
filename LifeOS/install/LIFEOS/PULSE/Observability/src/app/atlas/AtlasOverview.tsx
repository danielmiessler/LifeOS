"use client";
// The Atlas Overview (Pulse ISA F44, ISC-859): the estate drawn as marks. The census by section, how the sections
// connect, one card per section (Code, Workers, Domains, Data, Models, Machines, Trust) plus the sources that read
// them, the most connected assets and what changed. Every view takes its data as props, so tests/glow-atlas.test.tsx
// renders them without a server; page.tsx reads /api/atlas and /api/atlas/insights and mounts them.
import { useMemo, useState, type ReactNode } from "react";
import { countWord } from "@/lib/count-words";
import {
  Boxes, Code2, Cloud, Globe, Database, Cpu, Server, ShieldCheck, Radar, Share2, Network, History, ArrowRight, Waypoints,
  type LucideIcon,
} from "lucide-react";
import { SERIES } from "@/lib/halo-series";
import {
  BAD, BarRow, Capsule, Donut, Expander, GOOD, Legend, MiniTiles, Pips, QUIET, QuietState, Region, Ring, SegmentBar, Swatch, WARN, fmt, tint, useSampledCards, type Part,
} from "./atlasMarks";
import {
  SECTIONS, edgeWords, fileWords, kindName, sectionByKey, sectionOf, type ChangeGroup, type Estate, type SectionKey, type SectionSummary,
} from "./estate";

/** The /api/atlas/insights metrics the Overview reads; every field may be missing, and then the snapshot's own count shows. */
export interface AtlasMetrics {
  worker_wiring?: { total?: number; served?: number; workers_dev?: number; cron?: number; service_binding_target?: number };
  unwired_workers?: number;
  projects_no_repo?: number;
  blast_zones?: Array<{ zone: string; owns: number }>;
  curated_targets?: number;
  auth_curation_gaps?: number;
}

/**
 * Fleet's machines, when a caller has them: read, failed, or not given (null). The Atlas page reads only /api/atlas
 * (Atlas ISA A3, ISC-491), so it passes null and the Machines card says the gap in words without Fleet's count.
 */
export type FleetView = { state: "ok"; names: string[] } | { state: "failed" } | null;

/** Which of Fleet's machines Census knows, matching a Census hostname's first label ("Desktop.local" is Fleet's "desktop"). */
export function fleetCoverage(censusNames: readonly string[], fleetNames: readonly string[]): { known: string[]; unknown: string[] } {
  const census = new Set(censusNames.map((n) => n.toLowerCase().split(".")[0]!));
  return { known: fleetNames.filter((f) => census.has(f.toLowerCase())), unknown: fleetNames.filter((f) => !census.has(f.toLowerCase())) };
}

const ICON: Record<SectionKey, LucideIcon> = {
  code: Code2, workers: Cloud, web: Globe, data: Database, models: Cpu, machines: Server, trust: ShieldCheck, other: Boxes,
};
const RING_ORDER: SectionKey[] = ["code", "models", "workers", "trust", "machines", "web", "data", "other"];
const SOURCES_ACCENT = SERIES[0];
const CHANGES_ACCENT = SERIES[0];
const DAY = 86_400_000;

const pct = (n: number, of: number) => (of > 0 ? (n / of) * 100 : null);
const plural = (n: number, one: string, many = one + "s") => fmt(n) + " " + (n === 1 ? one : many);
export const ageWords = (min: number) => (min < 1 ? "just now" : min < 60 ? min + " min ago" : min < 48 * 60 ? Math.round(min / 60) + " h ago" : Math.round(min / 1440) + " days ago");

/** A section's kinds as shades of its accent, for its segment bar. */
const kindParts = (s: SectionSummary, live = false): Part[] =>
  s.kinds.map((k) => ({ key: k.kind, label: k.label, value: live ? k.active : k.total, color: tint(s.def.accent, k.shade) }));

// ────────── Header beads ──────────

/** The estate's key numbers for the page header, each a coloured bead and a mono reading. */
export function AtlasHeaderStats({ estate, snapshotAgeMin, unregistered }: { estate: Estate; snapshotAgeMin: number; unregistered: number }) {
  // Only stale assets: expired ones are history nothing purges, so folded in here the bead only ever grows and reads
  // as work to do (public discussion 3208, @gjaworski86). The census bar shows expired on its own.
  const stale = estate.status.stale;
  const beads: Array<{ k: string; v: string; c: string; first?: boolean }> = [
    { k: "assets", v: fmt(estate.total), c: "var(--halo)" },
    { k: "kinds", v: String(estate.sections.reduce((s, x) => s + x.kinds.length, 0)), c: SERIES[1] },
    { k: "live links", v: fmt(estate.edges.live), c: SERIES[2] },
    { k: "stale", v: fmt(stale), c: stale ? WARN : GOOD },
    { k: "sites without a sign-in check", v: String(unregistered), c: unregistered ? WARN : GOOD },
    { k: "snapshot", v: ageWords(snapshotAgeMin), c: snapshotAgeMin > 180 ? WARN : SERIES[5], first: true },
  ];
  return (
    <ul data-header-stats className="flex flex-wrap gap-x-4 gap-y-1.5 text-[13px] min-w-0">
      {beads.map((b) => (
        <li key={b.k} className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full self-center" style={{ background: b.c }} />
          {b.first && <span className="text-pewter">{b.k}</span>}
          <span className="font-mono font-semibold" style={{ color: b.c }}>{b.v}</span>
          {!b.first && <span className="text-pewter">{b.k}</span>}
        </li>
      ))}
    </ul>
  );
}

/** On the other tabs: the estate as one segment bar by section, so the census stays in view without the full band. */
export function EstateStrip({ estate }: { estate: Estate }) {
  const parts = estate.sections.map((s) => ({ key: s.def.key, label: s.def.label, value: s.total, color: s.def.accent }));
  return (
    <div data-estate-strip className="flex flex-col gap-2 min-w-0">
      <SegmentBar name="estate-strip" parts={parts} height={8} label={"The estate by section: " + parts.map((p) => p.label + " " + fmt(p.value)).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

// ────────── The estate: census by section ──────────

export function EstateCensus({ estate, snapshotAgeMin, onSection, className }: { estate: Estate; snapshotAgeMin: number; onSection?: (k: SectionKey) => void; className?: string }) {
  const parts: Part[] = estate.sections.flatMap((s) => s.kinds.map((k) => ({ key: k.kind, label: k.label, value: k.total, color: tint(s.def.accent, k.shade) })));
  const max = Math.max(1, ...estate.sections.map((s) => s.total));
  const status: Part[] = [
    { key: "active", label: "live", value: estate.status.active, color: GOOD },
    { key: "stale", label: "stale", value: estate.status.stale, color: WARN },
    { key: "expired", label: "expired", value: estate.status.expired, color: QUIET },
    ...(estate.status.other ? [{ key: "other", label: "other", value: estate.status.other, color: "var(--pewter)" }] : []),
  ];
  return (
    <Region name="estate" accent="var(--hand)" className={className} title="The estate" icon={<Boxes className="w-4 h-4" strokeWidth={1.8} />}
      meta={"snapshot " + ageWords(snapshotAgeMin)}>
      <div className="flex flex-col sm:flex-row items-center sm:items-start gap-6 min-w-0">
        <Donut name="estate" parts={parts} size={208} thickness={20} centre={fmt(estate.total)} sub={<>assets in {estate.sections.reduce((s, x) => s + x.kinds.length, 0)} kinds</>}
          label={"The estate: " + fmt(estate.total) + " assets. " + estate.sections.map((s) => s.def.label + " " + fmt(s.total)).join(", ")} />
        <ul data-sections className="flex flex-col gap-0.5 w-full min-w-0">
          {estate.sections.map((s) => {
            const Icon = ICON[s.def.key];
            const row = (
              <>
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: s.def.accent }} />
                  <span className="text-[13.5px] font-semibold text-bone">{s.def.label}</span>
                </span>
                <span aria-hidden className="h-[7px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
                  {s.kinds.map((k) => <span key={k.kind} style={{ width: (k.total / max) * 100 + "%", background: tint(s.def.accent, k.shade) }} />)}
                </span>
                <span className="font-mono text-[12.5px] text-halo text-right tabular-nums">{fmt(s.total)}</span>
              </>
            );
            const cls = "grid items-center gap-x-3 py-1 w-full text-left grid-cols-[minmax(92px,auto)_minmax(40px,1fr)_auto]";
            return (
              <li key={s.def.key} data-section-row={s.def.key} title={s.def.blurb}>
                {onSection ? <button type="button" onClick={() => onSection(s.def.key)} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{row}</button> : <div className={cls}>{row}</div>}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="flex flex-col gap-1.5 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">Every kind</div>
        <ul data-kinds className="grid grid-cols-2 sm:grid-cols-3 gap-x-5 gap-y-1 min-w-0">
          {estate.sections.flatMap((s) => s.kinds.map((k) => (
            <li key={k.kind} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[12.5px] min-w-0" title={k.label + ": " + fmt(k.active) + " live of " + fmt(k.total)}>
              <Swatch color={tint(s.def.accent, k.shade)} />
              <span className="text-ash break-words">{k.label}</span>
              <span className="font-mono text-bone">{fmt(k.total)}</span>
            </li>
          )))}
        </ul>
      </div>
      <div className="mt-auto flex flex-col gap-2 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">Seen by a collector lately</div>
        <SegmentBar name="status" parts={status} label={status.map((p) => fmt(p.value) + " " + p.label).join(", ")} />
        <Legend parts={status} />
      </div>
    </Region>
  );
}

// ────────── How it connects ──────────

const C = 200, RR = 122;
function placeNodes(estate: Estate) {
  const order = RING_ORDER.filter((k) => estate.sections.some((s) => s.def.key === k));
  const max = Math.max(1, ...estate.sections.map((s) => s.active));
  return order.map((key, i) => {
    const s = estate.sections.find((x) => x.def.key === key)!;
    const a = (i / order.length) * Math.PI * 2 - Math.PI / 2;
    return { key, s, x: C + RR * Math.cos(a), y: C + RR * Math.sin(a), r: 13 + 21 * Math.sqrt(s.active / max) };
  });
}

/** The sections as nodes round a ring, sized by live assets, joined by ribbons as thick as the live links between them. */
export function ConnectionFigure({ estate }: { estate: Estate }) {
  const nodes = placeNodes(estate);
  const at = new Map(nodes.map((n) => [n.key, n]));
  const maxTie = Math.max(1, ...estate.ties.map((t) => t.count));
  const maxWithin = Math.max(1, ...Object.values(estate.within));
  return (
    <figure data-connection-figure className="relative w-full max-w-[440px] mx-auto aspect-square m-0" role="img"
      aria-label={"How the sections connect: " + estate.ties.slice(0, 6).map((t) => sectionByKey(t.from).label + " and " + sectionByKey(t.to).label + " " + fmt(t.count)).join(", ")}>
      <svg viewBox="0 0 400 400" className="absolute inset-0 w-full h-full" aria-hidden>
        <defs>
          {estate.ties.map((t) => {
            const a = at.get(t.from), b = at.get(t.to);
            if (!a || !b) return null;
            return (
              <linearGradient key={t.from + t.to} id={"tie-" + t.from + "-" + t.to} gradientUnits="userSpaceOnUse" x1={a.x} y1={a.y} x2={b.x} y2={b.y}>
                <stop offset="0" stopColor={a.s.def.accent} />
                <stop offset="1" stopColor={b.s.def.accent} />
              </linearGradient>
            );
          })}
        </defs>
        <circle cx={C} cy={C} r={RR} fill="none" stroke="var(--line-2)" strokeDasharray="2 6" />
        {[...estate.ties].reverse().map((t) => {
          const a = at.get(t.from), b = at.get(t.to);
          if (!a || !b) return null;
          const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
          const cx = mx + (C - mx) * 0.78, cy = my + (C - my) * 0.78;
          return (
            <path key={t.from + t.to} d={"M" + a.x.toFixed(1) + " " + a.y.toFixed(1) + " Q" + cx.toFixed(1) + " " + cy.toFixed(1) + " " + b.x.toFixed(1) + " " + b.y.toFixed(1)}
              fill="none" stroke={"url(#tie-" + t.from + "-" + t.to + ")"} strokeOpacity={0.62} strokeLinecap="round" strokeWidth={1.5 + 15 * Math.sqrt(t.count / maxTie)}>
              <title>{sectionByKey(t.from).label + " and " + sectionByKey(t.to).label + ": " + fmt(t.count) + " live links"}</title>
            </path>
          );
        })}
        {nodes.map((n) => {
          const inner = estate.within[n.key] ?? 0;
          return (
            <g key={n.key}>
              {inner > 0 && <circle cx={n.x} cy={n.y} r={n.r + 5} fill="none" stroke={n.s.def.accent} strokeOpacity={0.45} strokeWidth={1.5 + 5 * Math.sqrt(inner / maxWithin)} />}
              <circle cx={n.x} cy={n.y} r={n.r} fill={tint(n.s.def.accent, 26)} stroke={n.s.def.accent} strokeWidth={2} />
              <circle cx={n.x} cy={n.y} r={3} fill={n.s.def.accent} />
            </g>
          );
        })}
      </svg>
      {nodes.map((n) => (
        <div key={n.key} data-node={n.key} className="absolute -translate-x-1/2 flex flex-col items-center pointer-events-none"
          style={{ left: (n.x / 4) + "%", top: ((n.y + n.r + 6) / 4) + "%" }}>
          <span className="rounded px-1.5 text-[12px] font-semibold leading-[17px] whitespace-nowrap"
            style={{ color: n.s.def.accent, background: tint("var(--abyss)", 94), boxShadow: "inset 0 0 0 1px " + tint(n.s.def.accent, 30) + ", 0 0 0 3px " + tint("var(--abyss)", 70) }}>
            {n.s.def.label} <span className="font-mono text-halo">{fmt(n.s.active)}</span>
          </span>
        </div>
      ))}
    </figure>
  );
}

export function EstateConnections({ estate, className }: { estate: Estate; className?: string }) {
  const [all, setAll] = useState(false);
  const maxTie = Math.max(1, ...estate.ties.map((t) => t.count));
  const ties = all ? estate.ties : estate.ties.slice(0, 7);
  const kindParts: Part[] = estate.edges.kinds.map((k, i) => ({ key: k.kind, label: edgeWords(k.kind), value: k.n, color: SERIES[[1, 2, 3, 4, 5, 7, 6][i % 7]!]! }));
  return (
    <Region name="connections" accent={SERIES[1]} className={className} title="How it connects" icon={<Share2 className="w-4 h-4" strokeWidth={1.8} />}
      meta={fmt(estate.edges.live) + " live links · " + fmt(estate.edges.stale) + " stale"}>
      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] items-center min-w-0">
        <ConnectionFigure estate={estate} />
        <div className="flex flex-col gap-1 min-w-0">
          <div className="text-[12.5px] font-semibold text-pewter mb-1">Strongest ties between sections</div>
          {ties.length === 0 ? (
            <div className="text-[13px] text-ash">No live links cross from one section to another in this snapshot.</div>
          ) : ties.map((t) => {
            const a = sectionByKey(t.from), b = sectionByKey(t.to);
            return (
              <div key={t.from + t.to} data-tie={t.from + "-" + t.to} className="flex flex-col gap-1 py-1 min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-bone"><Swatch color={a.accent} round />{a.label}</span>
                  <span className="text-pewter text-[12.5px]">and</span>
                  <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-bone"><Swatch color={b.accent} round />{b.label}</span>
                  <span className="ml-auto font-mono text-[12.5px] text-halo">{fmt(t.count)}</span>
                </div>
                <div className="flex items-center gap-3 min-w-0">
                  <span aria-hidden className="h-[6px] rounded-full flex-1 min-w-0 overflow-hidden" style={{ background: "var(--lead)" }}>
                    <span className="block h-full rounded-full" style={{ width: Math.max(3, (t.count / maxTie) * 100) + "%", background: "linear-gradient(90deg, " + a.accent + ", " + b.accent + ")" }} />
                  </span>
                  <span className="text-[12.5px] text-ash shrink-0">{t.kinds.slice(0, 2).map((k) => edgeWords(k.kind)).join(", ")}</span>
                </div>
              </div>
            );
          })}
          {estate.ties.length > 7 && <Expander name="ties" open={all} onToggle={() => setAll(!all)} more={"All " + estate.ties.length + " ties"} less="Fewer ties" />}
        </div>
      </div>
      <div className="mt-auto flex flex-col gap-2 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">Live links by kind</div>
        <SegmentBar name="edge-kinds" parts={kindParts} label={"Live links by kind: " + kindParts.map((p) => p.label + " " + fmt(p.value)).join(", ")} />
        <Legend parts={kindParts} />
      </div>
    </Region>
  );
}

// ────────── One card per section ──────────

function SectionCard({ s, headline, words, children, onBrowse, mainKind }: {
  s: SectionSummary; headline: string; words: ReactNode; children: ReactNode; onBrowse?: (kind: string) => void; mainKind?: string;
}) {
  const Icon = ICON[s.def.key];
  const parts = kindParts(s);
  return (
    // The count sits over the kinds bar rather than in the header, so every estate card keeps its title and Sample mark
    // on one line at any width (F67 wave 9: four of the eight headers wrapped their mark under the title).
    <Region name={"section-" + s.def.key} accent={s.def.accent} title={s.def.label} icon={<Icon className="w-4 h-4" strokeWidth={1.8} />}>
      <div className="min-w-0">
        <div className="font-sans font-light text-[30px] leading-tight tabular-nums text-halo">{headline}</div>
        <div className="text-[13px] text-ash leading-snug">{words}</div>
      </div>
      <div className="flex flex-col gap-3 min-w-0">{children}</div>
      <div className="mt-auto flex flex-col gap-2 pt-1 min-w-0">
        <span className="text-[12.5px] font-semibold text-pewter">{plural(s.total, "asset")} by kind</span>
        <SegmentBar name={"kinds-" + s.def.key} parts={parts} height={7} label={s.def.label + " by kind: " + parts.map((p) => p.label + " " + fmt(p.value)).join(", ")} />
        <Legend parts={parts} />
        {onBrowse && (
          <button type="button" onClick={() => onBrowse(mainKind ?? s.kinds[0]?.kind ?? "")} data-browse={s.def.key}
            className="self-start mt-1 inline-flex items-center gap-1 text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] cursor-pointer">
            Browse {s.def.label.toLowerCase()} <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.8} />
          </button>
        )}
      </div>
    </Region>
  );
}

function RingLine({ pct: p, color, label, display, children }: { pct: number | null; color: string; label: string; display?: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 min-w-0">
      <Ring pct={p} color={color} label={label} display={display} />
      <div className="text-[13px] text-ash leading-snug min-w-0">{children}</div>
    </div>
  );
}

export function SectionCards({ estate, metrics, unregistered, onBrowse, fleet = null, now = Date.now() }: {
  estate: Estate; metrics: AtlasMetrics | null; unregistered: number; onBrowse?: (kind: string) => void; fleet?: FleetView; now?: number;
}) {
  const sampled = !!useSampledCards();
  const sec = (k: SectionKey) => estate.sections.find((s) => s.def.key === k);
  const cards: ReactNode[] = [];
  const code = sec("code"), workers = sec("workers"), web = sec("web"), data = sec("data"), models = sec("models"), machines = sec("machines"), trust = sec("trust");

  if (code) {
    const c = estate.code;
    const withRepo = metrics?.projects_no_repo != null ? Math.max(0, c.projects - metrics.projects_no_repo) : c.projectsWithRepo;
    const max = Math.max(c.repos, c.files, c.workflows, c.tools, 1);
    cards.push(
      <SectionCard key="code" s={code} headline={plural(c.projects, "project")} words="live, with their repos, code files, workflows and tools" onBrowse={onBrowse} mainKind="project">
        <RingLine pct={pct(withRepo, c.projects)} color={code.def.accent} label={withRepo + " of " + c.projects + " projects have a repo"}>
          <span className="font-mono text-halo">{withRepo}</span> of {c.projects} projects have a repo linked; <span className="font-mono text-halo">{c.projects - withRepo}</span> have none
        </RingLine>
        <div className="flex flex-col">
          <BarRow label="Repos" value={c.repos} max={max} color={code.def.accent} />
          <BarRow label="Code files" value={c.files} max={max} color={tint(code.def.accent, 72)} />
          <BarRow label="Workflows" value={c.workflows} max={max} color={tint(code.def.accent, 50)} />
          <BarRow label="Tools" value={c.tools} max={max} color={tint(code.def.accent, 34)} />
        </div>
      </SectionCard>,
    );
  }

  if (workers) {
    const w = metrics?.worker_wiring;
    const total = w?.total ?? estate.workers.live;
    const served = w?.served ?? estate.workers.serving;
    const unwired = metrics?.unwired_workers;
    const paths = [
      { label: "Served on a domain or route", n: served, color: workers.def.accent },
      { label: "On workers.dev", n: w?.workers_dev ?? estate.workers.workersDev, color: tint(workers.def.accent, 72) },
      ...(w?.service_binding_target != null ? [{ label: "Called by another worker", n: w.service_binding_target, color: tint(workers.def.accent, 50) }] : []),
      { label: "Run on a schedule", n: w?.cron ?? estate.workers.cron, color: tint(workers.def.accent, 34) },
    ];
    cards.push(
      <SectionCard key="workers" s={workers} headline={plural(total, "worker")} words="live on Cloudflare, and the ways each is reached" onBrowse={onBrowse} mainKind="worker">
        <RingLine pct={pct(served, total)} color={workers.def.accent} label={served + " of " + total + " workers served"}>
          <span className="font-mono text-halo">{served}</span> of {total} are served to the web
          {unwired != null && <> · <span className="font-mono" style={{ color: unwired ? WARN : GOOD }}>{unwired}</span> have no way in at all</>}
        </RingLine>
        <div className="flex flex-col">
          {paths.map((p) => <BarRow key={p.label} label={p.label} value={p.n} max={total} color={p.color} />)}
          {unwired != null && <BarRow label="No way in" value={unwired} max={total} color={unwired ? WARN : GOOD} />}
        </div>
      </SectionCard>,
    );
  }

  if (web) {
    const d = estate.web;
    const curated = metrics?.curated_targets ?? d.targets;
    const zones = (metrics?.blast_zones ?? []).slice(0, 4);
    const maxZone = Math.max(1, ...zones.map((z) => z.owns));
    cards.push(
      <SectionCard key="web" s={web} headline={plural(d.domains, "domain")} words={<>live, {fmt(d.zones)} of them zones, with {fmt(d.dns)} DNS records</>} onBrowse={onBrowse} mainKind="domain">
        <RingLine pct={pct(curated, d.domains)} color={web.def.accent} label={curated + " curated targets for " + d.domains + " domains"}>
          <span className="font-mono text-halo">{fmt(curated)}</span> {curated === 1 ? "site has its" : "sites have their"} sign-in checked ·{" "}
          <span className="font-mono" style={{ color: unregistered ? WARN : GOOD }}>{unregistered}</span> without a sign-in check
        </RingLine>
        {zones.length > 0 && (
          <div className="flex flex-col">
            <div className="text-[12.5px] font-semibold text-pewter">Biggest blast radius: records a zone owns</div>
            {zones.map((z, i) => <BarRow key={z.zone} label={z.zone} value={z.owns} max={maxZone} color={tint(web.def.accent, [100, 72, 50, 34][i]!)} />)}
          </div>
        )}
      </SectionCard>,
    );
  }

  if (data) {
    const parts = estate.data.map((k, i) => ({ key: k.kind, label: k.label, value: k.n, color: tint(data.def.accent, [100, 72, 50, 34][i] ?? 24) }));
    const total = parts.reduce((s, p) => s + p.value, 0);
    cards.push(
      <SectionCard key="data" s={data} headline={plural(total, "data store")} words="live: databases, key-value stores, buckets and vector indexes" onBrowse={onBrowse} mainKind="d1_database">
        <div className="flex items-center gap-4 min-w-0">
          <Donut name="data" parts={parts} size={112} centre={fmt(total)} sub="stores" label={"Data stores: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
          <div className="flex flex-col flex-1 min-w-0">
            {parts.map((p) => (
              <div key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 py-0.5 text-[13px]">
                <Swatch color={p.color} />
                <span className="text-bone min-w-0">{p.label}</span>
                <span className="font-mono text-halo">{p.value}</span>
              </div>
            ))}
          </div>
        </div>
      </SectionCard>,
    );
  }

  if (models) {
    const m = estate.models;
    const useParts: Part[] = [
      { key: "tracks", label: "on a lane", value: m.uses.tracks, color: GOOD },
      { key: "pinned", label: "pinned", value: m.uses.pinned, color: models.def.accent },
      { key: "auto-moving", label: "auto-moving", value: m.uses["auto-moving"], color: SERIES[3] },
      { key: "stale", label: "behind", value: m.uses.stale, color: WARN },
    ];
    const covColor = (c: string) => (c === "scanned" ? GOOD : c === "degraded" ? WARN : BAD);
    const unread = m.sources.filter((s) => s.coverage !== "scanned").length;
    cards.push(
      <SectionCard key="models" s={models} headline={plural(m.inUse, "model")} words="with a live use, and whether each use keeps up with the registry" onBrowse={onBrowse} mainKind="model">
        <div className="flex flex-col gap-2 min-w-0">
          <div className="text-[12.5px] font-semibold text-pewter">{fmt(useParts.reduce((s, p) => s + p.value, 0))} live uses</div>
          <SegmentBar name="model-uses" parts={useParts} label={"Model uses: " + useParts.map((p) => p.label + " " + p.value).join(", ")} />
          <Legend parts={useParts} />
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
          <Pips name="model-sources" label={m.sources.length + " sources, " + unread + " not fully read"}
            items={m.sources.map((s) => ({ key: s.name, color: covColor(s.coverage), title: s.name + ": " + s.coverage }))} />
          <span className="text-[13px] text-ash">{countWord(m.sources.length, "source")} read{unread ? <>, <span style={{ color: WARN }}>{unread} not fully</span></> : ", all in full"}</span>
          {m.behindCopies > 0 && <Capsule color={WARN}>{m.behindCopies} old registry copies</Capsule>}
        </div>
      </SectionCard>,
    );
  }

  if (machines) {
    const kc = (k: string) => machines.kinds.find((x) => x.kind === k);
    const maxW = Math.max(1, ...estate.machines.map((m) => m.workloads));
    cards.push(
      <SectionCard key="machines" s={machines} headline={plural(kc("machine")?.active ?? 0, "machine")}
        words={<>live in Census, carrying {fmt(estate.machines.reduce((s, m) => s + m.workloads, 0))} workloads</>} onBrowse={onBrowse} mainKind="machine">
        <FleetGap fleet={fleet} census={estate.machines.filter((m) => m.status === "active").map((m) => m.name)} accent={machines.def.accent} />
        <MiniTiles name="machines" tiles={[
          { k: "services", v: fmt(kc("service")?.active ?? 0), c: machines.def.accent, title: fmt(kc("service")?.total ?? 0) + " seen in all" },
          { k: "systems", v: fmt(kc("system")?.active ?? 0), c: SERIES[5] },
          { k: "gear", v: fmt(kc("device")?.active ?? 0), c: SERIES[3], title: fmt(kc("device")?.total ?? 0) + " seen in all" },
        ]} />
        <div className="flex flex-col">
          <div className="text-[12.5px] font-semibold text-pewter">What runs on each machine</div>
          {estate.machines.length === 0 ? <div className="text-[13px] text-ash">No machine in this snapshot.</div> : estate.machines.map((m) => (
            <BarRow key={m.name} label={m.name} note={m.status === "active" ? undefined : "· " + m.status} value={m.workloads} max={maxW}
              color={m.status === "active" ? machines.def.accent : QUIET} />
          ))}
        </div>
      </SectionCard>,
    );
  }

  if (trust) {
    const t = estate.trust;
    const pip = (n: number, bad: number, badColor: string, okColor: string, what: (bad: boolean) => string) =>
      Array.from({ length: n }, (_, i) => ({ key: String(i), color: i < bad ? badColor : okColor, title: what(i < bad) }));
    cards.push(
      <SectionCard key="trust" s={trust} headline={plural(t.credentials, "credential")} words={<>live, {fmt(t.held)} of them held by a worker or service</>} onBrowse={onBrowse} mainKind="credential">
        <div className="flex flex-col gap-2.5 min-w-0">
          <TrustRow label="Capabilities" note={t.irreversible + " cannot be undone"}>
            <Pips name="capabilities" label={t.capabilities + " capabilities, " + t.irreversible + " irreversible"} items={pip(t.capabilities, t.irreversible, WARN, trust.def.accent, (b) => (b ? "cannot be undone" : "can be undone"))} />
          </TrustRow>
          <TrustRow label="Ingest points" note={t.untrusted + " untrusted · " + t.persistent + " persist"}>
            <Pips name="ingest" label={t.ingest + " ingest points, " + t.untrusted + " untrusted"} items={pip(t.ingest, t.untrusted, WARN, GOOD, (b) => (b ? "untrusted input" : "trusted input"))} />
          </TrustRow>
          <TrustRow label="Controls" note={t.blocking + " block · " + t.advisory + " advise"}>
            <Pips name="controls" label={t.controls + " controls, " + t.blocking + " blocking"} items={pip(t.controls, t.blocking, GOOD, QUIET, (b) => (b ? "blocks" : "advises or other"))} />
          </TrustRow>
        </div>
      </SectionCard>,
    );
  }

  cards.push(<SourcesCard key="sources" estate={estate} now={now} />);

  return (
    <section data-region="sections" className="min-w-0">
      {/* A sampled estate's cards size to their own content, so a short card ends where its content does instead of padding to the tallest (F67 wave 7). */}
      <div className={"grid gap-5 sm:grid-cols-2 xl:grid-cols-4 " + (sampled ? "items-start" : "items-stretch")}>{cards}</div>
    </section>
  );
}

/**
 * Census learns of a machine only from collectors running on it, so it can know fewer machines than Fleet runs. The card
 * says so in plain words, with one pip per Fleet machine lit when Census knows it; it never pads the count.
 */
function FleetGap({ fleet, census, accent }: { fleet: FleetView; census: string[]; accent: string }) {
  // An invented estate has no Fleet to check against: the gap note is about the reader's own machines (Pulse ISA F67).
  const sampled = useSampledCards();
  if (sampled) return null;
  if (!fleet) {
    return (
      <div data-fleet-gap className="flex flex-col gap-1 rounded-md px-3 py-2.5 min-w-0"
        style={{ background: "linear-gradient(90deg, " + tint(WARN, 10) + ", " + tint(WARN, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(WARN, 24) }}>
        <div className="text-[13.5px] font-semibold text-bone leading-snug">Only the machines that report in</div>
        <div className="text-[13px] text-ash leading-snug">
          Census learns of a machine only from collectors running on it, so a Fleet machine appears here once a collector runs on it.{" "}
          <a href="/fleet" className="font-semibold text-ash hover:text-halo underline decoration-[color:var(--line-2)] underline-offset-4">Fleet</a> lists them all.
        </div>
      </div>
    );
  }
  if (fleet.state === "failed") {
    return <QuietState title="Fleet could not be read" body="So this count is not checked against the machines Fleet runs." />;
  }
  const { known, unknown } = fleetCoverage(census, fleet.names);
  if (unknown.length === 0) return null;
  return (
    <div data-fleet-gap className="flex flex-col gap-2 rounded-md px-3 py-2.5 min-w-0"
      style={{ background: "linear-gradient(90deg, " + tint(WARN, 10) + ", " + tint(WARN, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(WARN, 24) }}>
      <div className="text-[13.5px] font-semibold text-bone leading-snug">Census sees {known.length} of the {fleet.names.length} machines Fleet runs</div>
      <Pips name="fleet" label={known.length + " of " + fleet.names.length + " Fleet machines are in Census"}
        items={fleet.names.map((f) => ({ key: f, color: known.includes(f) ? accent : QUIET, title: f + (known.includes(f) ? ": in Census" : ": not in Census") }))} />
      <div className="text-[13px] text-ash leading-snug">
        Census learns of a machine only from collectors running on it.{" "}
        <a href="/fleet" className="font-semibold text-ash hover:text-halo underline decoration-[color:var(--line-2)] underline-offset-4">Fleet</a> has all {fleet.names.length}.
      </div>
    </div>
  );
}

function TrustRow({ label, note, children }: { label: string; note: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <div className="text-[13px] leading-snug">
        <div className="font-semibold text-bone">{label}</div>
        <div className="text-pewter">{note}</div>
      </div>
      {children}
    </div>
  );
}

/** The collectors that read the estate: how many assets each sees, fresh against gone. */
export function SourcesCard({ estate, now = Date.now() }: { estate: Estate; now?: number }) {
  const [all, setAll] = useState(false);
  const rows = all ? estate.collectors : estate.collectors.slice(0, 6);
  const max = Math.max(1, ...estate.collectors.map((c) => c.assets));
  const fresh = estate.collectors.reduce((s, c) => s + c.fresh, 0), gone = estate.collectors.reduce((s, c) => s + c.gone, 0);
  const latest = estate.collectors.reduce<string | null>((m, c) => (c.lastSeen && (!m || c.lastSeen > m) ? c.lastSeen : m), null);
  const latestMin = latest ? Math.max(0, Math.round((now - Date.parse(latest)) / 60000)) : null;
  return (
    <Region name="section-sources" accent={SOURCES_ACCENT} title="Sources" icon={<Radar className="w-4 h-4" strokeWidth={1.8} />}>
      <div className="min-w-0">
        <div className="font-sans font-light text-[30px] leading-tight tabular-nums text-halo">{fmt(fresh)} readings</div>
        <div className="text-[13px] text-ash leading-snug">fresh, {fmt(gone)} gone, from {plural(estate.collectors.length, "collector")}{latestMin !== null && <> · last read {ageWords(latestMin)}</>}</div>
      </div>
      {estate.collectors.length === 0 ? (
        <div className="text-[13px] text-ash">No collector has reported into this snapshot.</div>
      ) : (
        <div className="flex flex-col gap-1 min-w-0">
          {rows.map((c) => (
            <div key={c.collector} data-collector={c.collector} className="grid grid-cols-[minmax(0,1.2fr)_minmax(48px,1fr)_auto] items-center gap-x-3 py-0.5 min-w-0"
              title={c.collector + ": " + c.fresh + " fresh, " + c.gone + " gone"}>
              <span className="text-[13px] text-bone break-words">{c.collector.replace(/-/g, " ")}</span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
                <span style={{ width: (c.fresh / max) * 100 + "%", background: GOOD }} />
                <span style={{ width: (c.gone / max) * 100 + "%", background: tint(WARN, 60) }} />
              </span>
              <span className="font-mono text-[12.5px] text-halo text-right">{fmt(c.assets)}</span>
            </div>
          ))}
          {estate.collectors.length > 6 && <Expander name="sources" open={all} onToggle={() => setAll(!all)} more={"All " + estate.collectors.length + " sources"} less="Fewer sources" />}
        </div>
      )}
      <div className="mt-auto pt-1">
        <Legend parts={[{ key: "fresh", label: "fresh", value: fresh, color: GOOD }, { key: "gone", label: "gone", value: gone, color: tint(WARN, 60) }]} />
      </div>
    </Region>
  );
}

// ────────── Hubs and changes ──────────

export function HubsPanel({ estate, onOpen, className }: { estate: Estate; onOpen?: (id: number) => void; className?: string }) {
  const max = Math.max(1, ...estate.hubs.map((h) => h.links));
  return (
    <Region name="hubs" accent={SERIES[5]} className={className} title="Most connected" icon={<Network className="w-4 h-4" strokeWidth={1.8} />} meta="by live links">
      {estate.hubs.length === 0 ? (
        <div className="text-[13px] text-ash">No asset has a live link in this snapshot.</div>
      ) : (
        <ol className="flex flex-col gap-0.5 min-w-0">
          {estate.hubs.map((h, i) => {
            const s = sectionByKey(h.section);
            const row = (
              <>
                <span className="font-mono text-[12.5px] text-pewter text-right">{i + 1}</span>
                <span className="min-w-0 block leading-snug">
                  <span className="block text-[13.5px] font-semibold text-bone break-words">{h.kind === "code" ? fileWords(h.name) : h.name}</span>
                  <span className="block text-[12px] font-semibold" style={{ color: s.accent }}>{kindName(h.kind)}</span>
                </span>
                <span aria-hidden className="h-[7px] rounded-full overflow-hidden self-center" style={{ background: "var(--lead)" }}>
                  <span className="block h-full rounded-full" style={{ width: Math.max(3, (h.links / max) * 100) + "%", background: s.accent }} />
                </span>
                <span className="font-mono text-[12.5px] text-halo text-right">{fmt(h.links)}</span>
              </>
            );
            const cls = "grid grid-cols-[22px_minmax(0,1.6fr)_minmax(48px,1fr)_auto] items-center gap-x-3 py-1 w-full text-left";
            return (
              <li key={h.id} data-hub={h.name}>
                {onOpen ? <button type="button" onClick={() => onOpen(h.id)} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{row}</button> : <div className={cls}>{row}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </Region>
  );
}

const TONE: Record<ChangeGroup["tone"], string> = { new: SERIES[1], stale: WARN, expired: QUIET, back: GOOD, other: "var(--pewter)" };

/** When each asset was last seen, in four spans: today, this week, this month, longer. */
export function freshnessSpans(lastSeen: readonly string[], now: number): Part[] {
  const n = [0, 0, 0, 0];
  for (const s of lastSeen) {
    const t = Date.parse(s);
    const d = Number.isNaN(t) ? Infinity : (now - t) / DAY;
    n[d < 1 ? 0 : d < 7 ? 1 : d < 30 ? 2 : 3]!++;
  }
  return [
    { key: "today", label: "today", value: n[0]!, color: GOOD },
    { key: "week", label: "this week", value: n[1]!, color: SERIES[5] },
    { key: "month", label: "this month", value: n[2]!, color: WARN },
    { key: "older", label: "longer ago", value: n[3]!, color: QUIET },
  ];
}

export function ChangesPanel({ changes, lastSeen, now = Date.now(), className, first = 8 }: { changes: ChangeGroup[]; lastSeen: readonly string[]; now?: number; className?: string; first?: number }) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const spans = useMemo(() => freshnessSpans(lastSeen, now), [lastSeen, now]);
  // the last fourteen days, one column each, the day's events stacked by what happened
  const days = Array.from({ length: 14 }, (_, i) => new Date(now - (13 - i) * DAY).toISOString().slice(0, 10));
  const perDay = days.map((d) => changes.filter((c) => c.day === d));
  const maxDay = Math.max(1, ...perDay.map((g) => g.reduce((s, c) => s + c.names.length, 0)));
  const shown = all ? changes : changes.slice(0, first);
  const events = changes.reduce((s, c) => s + c.names.length, 0);
  return (
    <Region name="changes" accent={CHANGES_ACCENT} className={className} title="What changed" icon={<History className="w-4 h-4" strokeWidth={1.8} />} meta={plural(events, "change")}>
      <div className="flex flex-col gap-2 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">When each asset was last seen</div>
        <SegmentBar name="freshness" parts={spans} label={"Last seen: " + spans.map((p) => p.label + " " + p.value).join(", ")} />
        <Legend parts={spans} />
      </div>
      <div className="flex flex-col gap-1.5 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">Changes, last 14 days</div>
        <div data-day-strip role="img" aria-label={"Changes per day over 14 days: " + perDay.map((g, i) => days[i] + " " + g.reduce((s, c) => s + c.names.length, 0)).join(", ")}
          className="grid grid-cols-[repeat(14,minmax(0,1fr))] gap-[3px] items-end h-[44px]">
          {perDay.map((g, i) => {
            const n = g.reduce((s, c) => s + c.names.length, 0);
            return (
              <span key={days[i]} title={days[i] + ": " + n + " changes"} className="flex flex-col-reverse rounded-[2px] overflow-hidden" style={{ height: n ? Math.max(4, (n / maxDay) * 44) : 3, background: n ? undefined : "var(--lead)" }}>
                {g.map((c) => <span key={c.words + c.kind} style={{ height: (c.names.length / n) * 100 + "%", background: TONE[c.tone] }} />)}
              </span>
            );
          })}
        </div>
      </div>
      {changes.length === 0 ? (
        <div className="text-[13px] text-ash">Nothing has gone stale, expired or come back lately.</div>
      ) : (
        <ul className="flex flex-col gap-1 min-w-0">
          {shown.map((c) => {
            const key = c.day + c.words + c.kind;
            const isOpen = open === key;
            const what = c.names.length === 1 ? c.names[0]! : fmt(c.names.length) + " " + (c.kind === "code" ? "code files" : kindName(c.kind).toLowerCase());
            return (
              <li key={key} data-change={c.tone} className="flex flex-col gap-1 min-w-0">
                {/* one line per group: what, what happened, and its own Show, wrapping as text does */}
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 min-w-0">
                  <p className="m-0 min-w-0 text-[13.5px] text-bone leading-relaxed break-words">
                    {c.names.length === 1 && c.kind === "code" ? fileWords(what) : what}{" "}
                    <Capsule color={TONE[c.tone]}>{c.words}</Capsule>
                    {c.names.length > 1 && (
                      <>
                        <span className="text-pewter"> · </span>
                        <button type="button" data-expander={"change-" + key} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : key)}
                          className="whitespace-nowrap text-[13px] font-semibold text-ash hover:text-halo underline decoration-[color:var(--line-2)] underline-offset-4 cursor-pointer">
                          {isOpen ? "Hide" : "Show"}
                        </button>
                      </>
                    )}
                  </p>
                  <span className="font-mono text-[12px] text-pewter">{c.day.slice(5)}</span>
                </div>
                {c.names.length > 1 && isOpen && (
                  <ul className="flex flex-col gap-0.5 pl-3 border-l border-[color:var(--line-2)]">
                    {c.names.map((n, i) => <li key={i} className="text-[12.5px] text-ash break-words">{c.kind === "code" ? fileWords(n) : n}</li>)}
                  </ul>
                )}
              </li>
            );
          })}
          {changes.length > first && <Expander name="changes" open={all} onToggle={() => setAll(!all)} more={"All " + changes.length + " changes"} less="Fewer changes" />}
        </ul>
      )}
    </Region>
  );
}

/** The whole Overview: the census and its connections, a card per section, the hubs and the changes. */
export function AtlasOverview({ estate, metrics, unregistered, changes, lastSeen, snapshotAgeMin, onBrowse, onOpenAsset, onShowMap, fleet = null, now }: {
  estate: Estate; metrics: AtlasMetrics | null; unregistered: number; changes: ChangeGroup[]; lastSeen: readonly string[]; snapshotAgeMin: number; fleet?: FleetView;
  onBrowse?: (kind: string) => void; onOpenAsset?: (id: number) => void; onShowMap?: () => void; now?: number;
}) {
  const first = (k: SectionKey) => estate.sections.find((s) => s.def.key === k)?.kinds[0]?.kind;
  const sampled = !!useSampledCards();
  return (
    <div data-atlas-overview className="flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 xl:grid-cols-12 items-stretch">
        <EstateCensus className="xl:col-span-5" estate={estate} snapshotAgeMin={snapshotAgeMin} onSection={onBrowse ? (k) => { const kind = first(k); if (kind) onBrowse(kind); } : undefined} />
        <EstateConnections className="xl:col-span-7" estate={estate} />
      </div>
      <SectionCards estate={estate} metrics={metrics} unregistered={unregistered} onBrowse={onBrowse} fleet={fleet} now={now} />
      <div className={"grid gap-6 xl:grid-cols-12 " + (sampled ? "items-start" : "items-stretch")}>
        <HubsPanel className="xl:col-span-7" estate={estate} onOpen={onOpenAsset} />
        <ChangesPanel className="xl:col-span-5" changes={changes} lastSeen={lastSeen} now={now} />
      </div>
      {onShowMap && (
        <button type="button" onClick={onShowMap} data-show-map
          className="self-start inline-flex items-center gap-2 text-[13.5px] font-semibold text-ash hover:text-halo cursor-pointer">
          <Waypoints className="w-4 h-4" strokeWidth={1.8} /> Open the 3D map of every asset and link
        </button>
      )}
    </div>
  );
}
