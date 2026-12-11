"use client";
// Drawn openings for Atlas's data tabs (Pulse ISA F44, ISC-859): the marks under each AI reading on Insights and the
// view of what Browse is showing, so each tab leads with a picture before its prose or its table. Props only.
import type { ReactNode } from "react";
import { BarRow, Donut, HaloDial, HeatMatrix, RadialBars, RingLegend, GOOD, Legend, Pips, QUIET, Ring, SegmentBar, Swatch, WARN, fmt, tint, type Part } from "./atlasMarks";
import { edgeWords, fileWords, kindName, plainName, sectionByKey, sectionOf, type Estate } from "./estate";
import type { AtlasAsset, AtlasObservation } from "./atlas-cloud";
import type { AtlasMetrics } from "./AtlasOverview";

/** A graph edge name in a sentence, said in words ("RUNS_ON" → "runs on"); anything else is not an edge name. */
export const isEdgeName = (s: string) => /^[A-Z]+(?:_[A-Z]+)*$/.test(s);
export const sayEdge = (s: string) => edgeWords(s);

function Caption({ children }: { children: ReactNode }) {
  return <div className="text-[12.5px] font-semibold text-pewter">{children}</div>;
}

/** The drawing under one AI reading, chosen by what its heading is about; null when no drawing fits. */
export function NarrativeMarks({ heading, estate, metrics, unregistered }: { heading: string; estate: Estate; metrics: AtlasMetrics | null; unregistered: number }) {
  const h = heading.toLowerCase();
  if (/secur|trust|exposure/.test(h)) {
    const t = estate.trust, web = estate.web;
    const curated = metrics?.curated_targets ?? web.targets;
    const pip = (n: number, lit: number, litColor: string, rest: string, what: (b: boolean) => string) =>
      Array.from({ length: n }, (_, i) => ({ key: String(i), color: i < lit ? litColor : rest, title: what(i < lit) }));
    return (
      <div data-narrative-marks="security" className="mt-auto flex flex-col gap-3 pt-2 border-t border-line-1">
        <div className="flex items-center gap-3 min-w-0">
          <Ring pct={web.domains ? (curated / web.domains) * 100 : null} color={sectionByKey("web").accent} label={curated + " curated targets for " + web.domains + " domains"} />
          <div className="text-[13px] text-ash leading-snug min-w-0">
            <span className="font-mono text-halo">{fmt(curated)}</span> curated targets for <span className="font-mono text-halo">{fmt(web.domains)}</span> domains ·{" "}
            <span className="font-mono" style={{ color: unregistered ? WARN : GOOD }}>{unregistered}</span> {unregistered === 1 ? "site" : "sites"} without a sign-in check
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <Caption>Ingest points: {t.untrusted} of {t.ingest} untrusted</Caption>
          <Pips name="narrative-ingest" label={t.untrusted + " of " + t.ingest + " ingest points untrusted"} items={pip(t.ingest, t.untrusted, WARN, GOOD, (b) => (b ? "untrusted" : "trusted"))} />
        </div>
        <div className="flex flex-col gap-1">
          <Caption>Capabilities: {t.irreversible} of {t.capabilities} cannot be undone</Caption>
          <Pips name="narrative-capabilities" label={t.irreversible + " of " + t.capabilities + " capabilities irreversible"} items={pip(t.capabilities, t.irreversible, WARN, sectionByKey("trust").accent, (b) => (b ? "cannot be undone" : "can be undone"))} />
        </div>
      </div>
    );
  }
  if (/connect|link|depend/.test(h)) {
    const ties = estate.ties.slice(0, 4);
    const max = Math.max(1, ...ties.map((x) => x.count));
    return (
      <div data-narrative-marks="connect" className="mt-auto flex flex-col gap-1.5 pt-2 border-t border-line-1">
        <Caption>Strongest ties between sections</Caption>
        {ties.map((x) => {
          const a = sectionByKey(x.from), b = sectionByKey(x.to);
          return (
            <div key={x.from + x.to} className="grid grid-cols-[minmax(0,1.3fr)_minmax(48px,1fr)_auto] items-center gap-x-3 text-[13px]">
              <span className="text-bone leading-snug">{a.label} and {b.label} <span className="text-pewter">· {edgeWords(x.kinds[0]?.kind ?? "")}</span></span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full rounded-full" style={{ width: Math.max(3, (x.count / max) * 100) + "%", background: "linear-gradient(90deg, " + a.accent + ", " + b.accent + ")" }} />
              </span>
              <span className="font-mono text-[12.5px] text-halo text-right">{fmt(x.count)}</span>
            </div>
          );
        })}
      </div>
    );
  }
  if (/run|operat|system|worker/.test(h)) {
    const w = metrics?.worker_wiring;
    const total = w?.total ?? estate.workers.live;
    const served = w?.served ?? estate.workers.serving;
    const acc = sectionByKey("workers").accent;
    const stores: Part[] = estate.data.map((d, i) => ({ key: d.kind, label: d.label, value: d.n, color: tint(sectionByKey("data").accent, [100, 72, 50, 34][i] ?? 24) }));
    return (
      <div data-narrative-marks="running" className="mt-auto flex flex-col gap-3 pt-2 border-t border-line-1">
        <div className="flex items-center gap-3 min-w-0">
          <Ring pct={total ? (served / total) * 100 : null} color={acc} label={served + " of " + total + " workers served"} />
          <div className="flex flex-col flex-1 min-w-0">
            <BarRow label="On workers.dev" value={w?.workers_dev ?? estate.workers.workersDev} max={total} color={tint(acc, 72)} />
            <BarRow label="Run on a schedule" value={w?.cron ?? estate.workers.cron} max={total} color={tint(acc, 44)} />
            {metrics?.unwired_workers != null && <BarRow label="No way in" value={metrics.unwired_workers} max={total} color={metrics.unwired_workers ? WARN : GOOD} />}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Caption>Storage</Caption>
          <SegmentBar name="narrative-stores" parts={stores} label={"Storage: " + stores.map((p) => p.label + " " + p.value).join(", ")} />
          <Legend parts={stores} />
        </div>
      </div>
    );
  }
  return null;
}

/** An asset's name as a list shows it: a code file by its name and kind of file, anything else without markdown. */
export const assetWords = (a: { kind: string; display_name: string; canonical_key: string }) =>
  a.kind === "code" ? fileWords(a.display_name) : plainName(a.display_name || a.canonical_key);

/**
 * What Browse is showing, drawn before the table: the kinds in it (or the one kind's share of its section), the live,
 * stale and expired split, the most connected assets in it, and the collectors that see it.
 */
export function BrowseSummary({ rows, kind, degree, observations, onOpen, onKind }: {
  rows: readonly AtlasAsset[]; kind: string | null; degree: ReadonlyMap<number, number>; observations: ReadonlyMap<number, readonly AtlasObservation[]>;
  onOpen?: (a: AtlasAsset) => void; onKind?: (k: string) => void;
}) {
  const byKind = new Map<string, number>();
  for (const a of rows) byKind.set(a.kind, (byKind.get(a.kind) ?? 0) + 1);
  const kindParts: Part[] = [...byKind.entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => ({ key: k, label: kindName(k), value: n, color: sectionOf(k).accent }));
  const n = (s: string) => rows.filter((a) => a.status === s).length;
  const status: Part[] = [
    { key: "active", label: "live", value: n("active"), color: GOOD },
    { key: "stale", label: "stale", value: n("stale"), color: WARN },
    { key: "expired", label: "expired", value: n("expired"), color: QUIET },
  ];
  const top = [...rows].map((a) => ({ a, links: degree.get(a.id) ?? 0 })).filter((x) => x.links > 0).sort((x, y) => y.links - x.links).slice(0, 6);
  const maxLinks = Math.max(1, ...top.map((x) => x.links));
  const col = new Map<string, { fresh: number; gone: number }>();
  for (const a of rows) for (const o of observations.get(a.id) ?? []) {
    const c = col.get(o.collector) ?? { fresh: 0, gone: 0 };
    if (o.fresh) c.fresh++; else c.gone++;
    col.set(o.collector, c);
  }
  const cols = [...col.entries()].sort((x, y) => y[1].fresh + y[1].gone - (x[1].fresh + x[1].gone)).slice(0, 5);
  const maxCol = Math.max(1, ...cols.map(([, c]) => c.fresh + c.gone));
  const accent = kind ? sectionOf(kind).accent : "var(--halo)";
  const connected = (
    <div className="flex flex-col gap-1 min-w-0">
      <Caption>Most connected here, by live links</Caption>
      {top.length === 0 ? <div className="text-[13px] text-ash">None of these has a live link.</div> : top.map(({ a, links }) => (
        <BarRow key={a.id} label={assetWords(a)} value={links} max={maxLinks} color={kind ? accent : sectionOf(a.kind).accent}
          note={kind ? undefined : <span style={{ color: sectionOf(a.kind).accent }}>· {kindName(a.kind)}</span>} onClick={onOpen ? () => onOpen(a) : undefined} />
      ))}
    </div>
  );
  // Every kind: the estate as one Halo dial (a sector per kind, a tick per asset, the inner ring live, stale and expired),
  // with the state split and the most connected assets beside it.
  if (!kind) return (
    <div data-browse-summary className="grid gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] items-center min-w-0">
      <HaloDial name="browse-kinds" parts={kindParts} inner={status} centre={fmt(rows.length)} sub="assets"
        note={fmt(status[0]!.value) + " live"}
        label={"Assets by kind, one tick per asset: " + kindParts.map((p) => p.label + " " + p.value).join(", ") + "; inner ring by state: " + status.map((p) => p.label + " " + p.value).join(", ")} />
      <div className="flex flex-col gap-5 min-w-0">
        <div className="flex flex-col gap-2 min-w-0">
          <Caption>State</Caption>
          <SegmentBar name="browse-state" parts={status} label={status.map((p) => p.value + " " + p.label).join(", ")} />
          {status.map((p) => <BarRow key={p.key} label={p.label} value={p.value} max={rows.length} color={p.color} />)}
        </div>
        {connected}
      </div>
    </div>
  );
  return (
    <div data-browse-summary className="grid gap-6 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] items-start min-w-0">
      <div className="flex items-center gap-4 min-w-0">
        <Donut name="browse-kinds" parts={kind ? status : kindParts} size={128} thickness={16} centre={fmt(rows.length)}
          sub={kind ? kindName(kind).toLowerCase() : "assets"} label={(kind ? kindName(kind) + " by state: " : "Assets by kind: ") + (kind ? status : kindParts).map((p) => p.label + " " + p.value).join(", ")} />
        <div className="flex flex-col gap-1 min-w-0 flex-1">
          {(kind ? status : kindParts.slice(0, 6)).map((p) => {
            const body = (<><Swatch color={p.color} /><span className="text-bone min-w-0 break-words">{p.label}</span><span className="font-mono text-halo">{fmt(p.value)}</span></>);
            const cls = "grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] text-left w-full";
            return !kind && onKind
              ? <button key={p.key} type="button" onClick={() => onKind(p.key)} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{body}</button>
              : <div key={p.key} className={cls}>{body}</div>;
          })}
          {!kind && kindParts.length > 6 && <div className="text-[12.5px] text-pewter">and {kindParts.length - 6} more kinds</div>}
        </div>
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        <Caption>{kind ? "Seen by" : "State"}</Caption>
        {kind ? (
          cols.length === 0 ? <div className="text-[13px] text-ash">No collector sees these assets.</div> : cols.map(([c, v]) => (
            <div key={c} className="grid grid-cols-[minmax(0,1.2fr)_minmax(48px,1fr)_auto] items-center gap-x-3 text-[13px]" title={c + ": " + v.fresh + " fresh, " + v.gone + " gone"}>
              <span className="text-bone break-words">{c.replace(/-/g, " ")}</span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
                <span style={{ width: (v.fresh / maxCol) * 100 + "%", background: GOOD }} />
                <span style={{ width: (v.gone / maxCol) * 100 + "%", background: tint(WARN, 60) }} />
              </span>
              <span className="font-mono text-[12.5px] text-halo text-right">{fmt(v.fresh + v.gone)}</span>
            </div>
          ))
        ) : (
          <>
            <SegmentBar name="browse-state" parts={status} label={status.map((p) => p.value + " " + p.label).join(", ")} />
            {status.map((p) => <BarRow key={p.key} label={p.label} value={p.value} max={rows.length} color={p.color} />)}
          </>
        )}
      </div>
      <div className="min-w-0 md:col-span-2 xl:col-span-1">{connected}</div>
    </div>
  );
}


const DAY = 86_400_000;

/** How long each not-live asset has gone unseen, in five age bands, newest first. Pure. */
export function staleBands(lastSeen: readonly string[], now: number): Part[] {
  const n = [0, 0, 0, 0, 0];
  for (const s of lastSeen) {
    const t = Date.parse(s);
    const d = Number.isNaN(t) ? Infinity : (now - t) / DAY;
    n[d < 1 ? 0 : d < 7 ? 1 : d < 30 ? 2 : d < 90 ? 3 : 4]!++;
  }
  const words = ["under a day", "1 to 7 days", "7 to 30 days", "30 to 90 days", "over 90 days"];
  const tones = [WARN, tint(WARN, 72), tint(WARN, 48), "var(--pewter)", QUIET];
  return words.map((w, i) => ({ key: "band-" + i, label: w, value: n[i]!, color: tones[i]! }));
}

/**
 * Gaps' signature mark: the stale and expired assets as one Halo dial, a sector per kind in its section colour with a
 * tick per asset, the inner ring how long they have gone unseen in age bands; the bands' words beside it.
 */
export function StaleDial({ lastSeen, kinds, now = Date.now() }: { lastSeen: readonly string[]; kinds: Part[]; now?: number }) {
  const bands = staleBands(lastSeen, now);
  return (
    <div data-stale-dial className="grid gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] items-center min-w-0">
      <HaloDial name="stale" parts={kinds} inner={bands} centre={fmt(lastSeen.length)} sub="unseen"
        label={"Unseen assets by kind, one tick per asset: " + kinds.map((k) => k.label + " " + k.value).join(", ") + "; inner ring, how long unseen: " + bands.map((b) => b.label + " " + b.value).join(", ")} />
      <div className="flex flex-col gap-2 min-w-0 w-full">
        <Caption>Unseen for, the inner ring</Caption>
        <RingLegend items={bands} />
      </div>
    </div>
  );
}

const LOG_END = Math.log1p(365);
/** Where a number of days unseen sits on a log axis from today to a year and beyond, 0 to 1. Pure. */
export function unseenPos(days: number): number {
  return Math.max(0, Math.min(1, Math.log1p(Math.max(0, days)) / LOG_END));
}

/**
 * The stale assets drawn instead of listed: a lane per kind (the largest few, the rest together), each asset a dot at how
 * long it has gone unseen on a log axis, stale in warning and expired in the quiet tone.
 */
export function StaleScatter({ assets, now = Date.now(), lanes = 6 }: { assets: readonly AtlasAsset[]; now?: number; lanes?: number }) {
  const byKind = new Map<string, AtlasAsset[]>();
  for (const a of assets) (byKind.get(a.kind) ?? byKind.set(a.kind, []).get(a.kind)!).push(a);
  const sorted = [...byKind.entries()].sort((x, y) => y[1].length - x[1].length);
  const rows: Array<{ key: string; label: string; color: string; items: AtlasAsset[] }> = sorted.slice(0, lanes).map(([k, items]) => ({ key: k, label: kindName(k), color: sectionOf(k).accent, items }));
  const rest = sorted.slice(lanes).flatMap(([, items]) => items);
  if (rest.length) rows.push({ key: "_rest", label: "Other kinds", color: "var(--pewter)", items: rest });
  const days = (a: AtlasAsset) => { const t = Date.parse(a.last_observed_at); return Number.isNaN(t) ? 365 : (now - t) / 86_400_000; };
  const grid = { gridTemplateColumns: "minmax(90px, 150px) minmax(0,1fr) 40px" };
  const ticks: Array<[number, string]> = [[0, "today"], [7, "1 w"], [30, "1 mo"], [90, "3 mo"], [365, "1 y+"]];
  return (
    <div data-stale-scatter={assets.length} className="flex flex-col gap-1.5 min-w-0">
      <Caption>How long each one has gone unseen, by kind</Caption>
      {rows.map((r) => (
        <div key={r.key} className="grid items-center gap-3 min-w-0" style={grid}>
          <span className="text-[12.5px] font-semibold text-bone leading-snug min-w-0 break-words">{r.label}</span>
          <div role="img" aria-label={r.label + ": " + r.items.length + " unseen"} title={r.label + ": " + r.items.length + " unseen"}
            className="relative h-[20px] rounded-full" style={{ background: tint(r.color, 6), boxShadow: "inset 0 0 0 1px " + tint(r.color, 16) }}>
            {r.items.map((a) => (
              <span key={a.id} aria-hidden className="absolute top-1/2 w-[7px] h-[7px] -mt-[3.5px] -ml-[3.5px] rounded-full"
                style={{ left: (unseenPos(days(a)) * 100).toFixed(2) + "%", background: a.status === "stale" ? WARN : r.color, opacity: a.status === "stale" ? 0.95 : 0.55 }} />
            ))}
          </div>
          <span className="font-mono text-[12px] text-ash text-right tabular-nums">{fmt(r.items.length)}</span>
        </div>
      ))}
      <div className="grid gap-3 min-w-0" style={grid}>
        <span />
        <div className="relative h-[16px] min-w-0" aria-hidden>
          {ticks.map(([d, w], i) => (
            <span key={w} className="absolute font-mono text-[12px] text-pewter whitespace-nowrap" style={{ left: (unseenPos(d) * 100) + "%", transform: i === 0 ? "none" : i === ticks.length - 1 ? "translateX(-100%)" : "translateX(-50%)" }}>{w}</span>
          ))}
        </div>
        <span />
      </div>
    </div>
  );
}

/** Insights' blast zones as a dial: each zone a ring as long as the records it owns. */
export function BlastDial({ zones, accent }: { zones: Array<{ zone: string; owns: number }>; accent: string }) {
  const items: Part[] = zones.slice(0, 6).map((z, i) => ({ key: z.zone, label: z.zone, value: z.owns, color: tint(accent, [100, 82, 66, 52, 40, 30][i] ?? 26) }));
  return (
    <RadialBars name="blast" items={items} size={210} centre={fmt(zones.reduce((s, z) => s + z.owns, 0))} sub="owned records"
      label={"Blast radius by zone: " + items.map((p) => p.label + " " + p.value).join(", ")} />
  );
}

/**
 * Browse's signature mark: kinds against who observes them. Each row a kind with its live, stale and expired split
 * as a thin bar; each column a collector; each cell how many of that kind it sees, in the kind's section colour.
 */
export function KindObserverMatrix({ rows, observations, maxRows = 10, maxCols = 7 }: {
  rows: readonly AtlasAsset[]; observations: ReadonlyMap<number, readonly AtlasObservation[]>; maxRows?: number; maxCols?: number;
}) {
  const byKind = new Map<string, AtlasAsset[]>();
  for (const a of rows) (byKind.get(a.kind) ?? byKind.set(a.kind, []).get(a.kind)!).push(a);
  const kinds = [...byKind.entries()].sort((x, y) => y[1].length - x[1].length).slice(0, maxRows).map(([k]) => k);
  const cell = new Map<string, number>();
  const colTotal = new Map<string, number>();
  for (const k of kinds) for (const a of byKind.get(k)!) for (const o of observations.get(a.id) ?? []) {
    cell.set(k + "|" + o.collector, (cell.get(k + "|" + o.collector) ?? 0) + 1);
    colTotal.set(o.collector, (colTotal.get(o.collector) ?? 0) + 1);
  }
  const cols = [...colTotal.entries()].sort((x, y) => y[1] - x[1]).slice(0, maxCols).map(([c]) => c);
  if (kinds.length === 0 || cols.length === 0) return <div className="text-[13px] text-ash">No collector sees these assets.</div>;
  const state = (k: string) => {
    const xs = byKind.get(k)!;
    const n = (s: string) => xs.filter((a) => a.status === s).length;
    return [{ key: "a", label: "live", value: n("active"), color: GOOD }, { key: "s", label: "stale", value: n("stale"), color: WARN }, { key: "e", label: "expired", value: n("expired"), color: QUIET }];
  };
  return (
    <div data-kind-observer className="flex flex-col gap-2 min-w-0">
      <Caption>Who sees what: kinds against the collectors that observe them</Caption>
      <HeatMatrix name="kind-observer" label="Kinds against collectors" rows={kinds} cols={cols}
        value={(r, c) => cell.get(r + "|" + c) ?? 0} rowColor={(r) => sectionOf(r).accent}
        rowLabel={(r) => kindName(r)} colLabel={(c) => c.replace(/^models-/, "models ").replace(/-/g, " ")}
        rowNote={(r) => (
          <span className="flex items-center gap-2 mt-0.5">
            <span className="flex-1"><SegmentBar name={"kind-state-" + r} parts={state(r)} height={5} label={kindName(r) + ": " + state(r).map((p) => p.value + " " + p.label).join(", ")} /></span>
            <span className="font-mono">{fmt(byKind.get(r)!.length)}</span>
          </span>
        )} />
    </div>
  );
}
