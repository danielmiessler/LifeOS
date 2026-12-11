"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiSend, invalidateApi, useApi } from "@/lib/api";
import { Waypoints, Boxes, AlertTriangle, Clock, Lightbulb, RefreshCw, Cpu, X, LayoutGrid, ShieldCheck, Flame } from "lucide-react";
import {
  PageShell,
  PageHeader,
  TabBar,
  EmptyState,
  type TabSpec,
} from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { FeedFailed, plainError } from "../today/sections";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { BlastDial, BrowseSummary, KindObserverMatrix, NarrativeMarks, StaleDial, StaleScatter, isEdgeName, sayEdge } from "./AtlasTabViews";
import { AtlasMap } from "./AtlasMap";
import { assetForKey, assetNodeKeys, type AtlasAsset, type AtlasEdgeRow, type AtlasObservation } from "./atlas-cloud";
import { ModelsTab } from "./ModelsTab";
import { fmtDateTime, fmtDate } from "@/lib/time";
import { AtlasHeaderStats, AtlasOverview, ChangesPanel, EstateStrip, ageWords, type AtlasMetrics } from "./AtlasOverview";
import { BAD, BarRow, Capsule, Expander, Pager, GOOD, Legend, QUIET, QuietState, Region, Ring, SampledCards, SegmentBar, Swatch, WARN, fmt, tint, type Part } from "./atlasMarks";
import { displayFile, fileWords, groupChanges, kindName, narrativeParts, plainName, sectionOf, summarizeEstate, SECTIONS } from "./estate";

/**
 * Atlas tab — the map of the owned estate, drawn from Census (Census is the asset management system; Census ISA F15).
 *
 * OVERVIEW — the estate drawn as marks (Pulse ISA F44): the census by section, how the sections connect, one card per
 *            section, the most connected assets and what changed. The landing tab.
 * MAP      — the whole estate as the shared 3D cloud Cortex draws (Pulse ISA F13), kinds as clusters,
 *            with a lit focus, a command line and live instrument panels. Tab id stays "graph".
 * INSIGHTS — deterministic metrics + an Inference-generated narrative across
 *            system-operation / security / interconnection, regenerated on change.
 * BROWSE   — kind → asset table with per-source observations.
 * GAPS     — auth-curation gaps + stale assets + lifecycle events.
 * MODELS   — every model in use, every consumer, current or behind, per-source coverage.
 *
 * Holds ZERO data: /api/atlas (snapshot) + /api/atlas/insights (metrics + narrative).
 *
 * Layout: the tab row comes first on every tab, in the same frame, so switching tabs never moves
 * it. Under it the Map runs edge to edge like /memory/graph; the other tabs sit in the page card.
 * `?tab=<id>` opens a tab and `&asset=<key>` an asset in Browse (or focused on the Map; an asset with no tab opens the Map).
 */

type Asset = AtlasAsset;
type Obs = AtlasObservation;
interface Payload {
  available: boolean;
  error?: string;
  /** false before the first Census sweep: a set-up state with a plain-words reason, never an error. */
  configured?: false;
  reason?: string;
  snapshot_age_ms?: number;
  assets?: Asset[];
  edges?: AtlasEdgeRow[];
  observations?: Obs[];
  lifecycle?: Array<{ asset_id: number; event: string; at: string; detail: string }>;
  unregistered?: Array<{ canonical_key: string; display_name: string; served_by: string }>;
}
interface InsightsPayload {
  available: boolean;
  metrics?: AtlasMetrics & Record<string, any>;
  narrative?: string | null;
  narrative_generated_at?: string | null;
  stale?: boolean;
  generating?: boolean;
}

type Tab = "overview" | "graph" | "insights" | "browse" | "gaps" | "models";
const TABS: TabSpec<Tab>[] = [
  { id: "overview", label: "Overview", icon: LayoutGrid },
  { id: "graph", label: "Map", icon: Waypoints },
  { id: "insights", label: "Insights", icon: Lightbulb },
  { id: "browse", label: "Browse", icon: Boxes },
  { id: "gaps", label: "Gaps", icon: AlertTriangle },
  { id: "models", label: "Models", icon: Cpu },
];

/** The AI narrative's sections, each in its own accent: running the system, security, how things interconnect. */
const NARRATIVE_ACCENT = [SECTIONS[1]!.accent, SECTIONS[6]!.accent, SERIES[1], SERIES[3]];

/** One run of narrative text, its code ticks drawn as quiet mono chips. */
function Prose({ text }: { text: string }) {
  return (
    <>
      {narrativeParts(text).map((p, i) =>
        p.code && isEdgeName(p.text)
          ? <span key={i} data-edge-words className="font-semibold text-halo">{sayEdge(p.text)}</span>
          : p.code
            ? <span key={i} className="font-mono text-[13.5px] text-halo rounded px-1 py-px" style={{ background: "var(--surface-1)" }}>{p.text}</span>
            : <span key={i}>{p.text}</span>,
      )}
    </>
  );
}

// Minimal, dependency-free markdown → elements for the ## sections the narrative uses.
function Narrative({ md, marks }: { md: string; marks?: (heading: string) => ReactNode }) {
  const blocks = md.split(/\n(?=## )/).map((b) => {
    const m = b.match(/^##\s+(.+)/);
    return { heading: m?.[1] ?? null, body: (m ? b.replace(/^##\s+.+\n?/, "") : b).trim() };
  }).filter((b) => b.heading || b.body);
  return (
    <div className="grid gap-5 lg:grid-cols-3 items-stretch">
      {blocks.map((b, i) => (
        <Region key={i} name={"narrative-" + i} accent={NARRATIVE_ACCENT[i % NARRATIVE_ACCENT.length]!} title={b.heading ?? "Reading"}>
          {b.body.split(/\n{2,}/).map((para, j) => (
            <p key={j} className="text-[15px] text-bone leading-relaxed whitespace-pre-wrap"><Prose text={para} /></p>
          ))}
          {b.heading && marks?.(b.heading)}
        </Region>
      ))}
    </div>
  );
}

/** A metric from the insights pass: its words, its number in a colour, what it counts. */
function InsightTile({ label, value, sub, color }: { label: string; value: string; sub: string; color: string }) {
  return (
    <div className="rounded-lg px-4 py-3 min-w-0" style={{ background: "linear-gradient(140deg, " + tint(color, 14) + ", " + tint(color, 2) + " 75%)", boxShadow: "inset 0 0 0 1px " + tint(color, 26) }}>
      <div className="text-[12.5px] font-semibold text-pewter">{label}</div>
      <div className="font-sans font-light text-[30px] leading-tight tabular-nums" style={{ color }}>{value}</div>
      <div className="text-[12.5px] text-ash leading-snug">{sub}</div>
    </div>
  );
}

/** Stale rows per page on Gaps: two columns of six. */
const STALE_PAGE = 12;
/** Browse rows per page. */
const BROWSE_PAGE = 20;

const STATUS_COLOR: Record<string, string> = { active: GOOD, stale: WARN, expired: QUIET };
const statusColor = (s: string) => STATUS_COLOR[s] ?? "var(--pewter)";

export default function AtlasPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("overview");
  const [tableKind, setTableKind] = useState<string | null>(null);
  // the asset open in Browse, and focused on the Map when it opens: a map node id (its canonical key)
  const [assetKey, setAssetKey] = useState<string | null>(null);
  const [browsePage, setBrowsePage] = useState(0);
  const [stalePage, setStalePage] = useState(0);
  const [staleListOpen, setStaleListOpen] = useState(false);

  // `?tab=models` (any tab id) opens that tab, so a tab can be linked to directly; `&asset=` names an asset,
  // and an asset with no tab opens the Map focused on it, as links from /risk expect.
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const want = qs.get("tab");
    const a = qs.get("asset");
    if (want && TABS.some((t) => t.id === want)) setTab(want as Tab);
    else if (a) setTab("graph");
    if (a) setAssetKey(a);
  }, []);

  // The address follows the tab and the open asset, so a reload or a shared link lands in the same place.
  const show = (next: Tab, key: string | null = assetKey) => {
    setTab(next);
    const qs = new URLSearchParams(window.location.search);
    if (next === "overview") qs.delete("tab"); else qs.set("tab", next);
    if (key) qs.set("asset", key); else qs.delete("asset");
    const q = qs.toString();
    window.history.replaceState(window.history.state, "", window.location.pathname + (q ? `?${q}` : ""));
  };

  const atlas = useApi<Payload>("/api/atlas", { refetchInterval: 60_000 });
  const data: Payload | null = atlas.data ?? (atlas.isError ? { available: false, error: "fetch failed" } : null);

  // Poll insights while its tab is open, since a generation may be running; the Overview reads its metrics once a minute.
  const insightsQ = useApi<InsightsPayload>(tab === "insights" || tab === "overview" ? "/api/atlas/insights" : null, { refetchInterval: tab === "insights" ? 8000 : 60_000 });
  // An estate never swept arrives as the shipped sample (Pulse ISA F67). Its reading is drawn only beside its own kind of
  // map: a sampled reading never sits on the reader's own map, and the reader's own reading never on a sampled one, so no
  // metric is counted across the two.
  const atlasSample = sampleOf(data);
  const insights = insightsQ.data && !!sampleOf(insightsQ.data) === !!atlasSample ? insightsQ.data : null;

  const regenerate = () => {
    apiSend("/api/atlas/insights/regenerate", "POST")
      .catch(() => {})
      .then(() => setTimeout(() => { invalidateApi(queryClient, "/api/atlas/insights"); }, 1500));
  };

  const assets = data?.assets ?? [];
  const edges = data?.edges ?? [];
  const observations = data?.observations ?? [];
  const lifecycle = data?.lifecycle ?? [];
  const kinds = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of assets) m.set(a.kind, (m.get(a.kind) ?? 0) + 1);
    return [...m.entries()].sort((x, y) => y[1] - x[1]);
  }, [assets]);
  const obsByAsset = useMemo(() => {
    const m = new Map<number, Obs[]>();
    for (const o of observations) (m.get(o.asset_id) ?? m.set(o.asset_id, []).get(o.asset_id)!).push(o);
    return m;
  }, [observations]);
  const staleAssets = useMemo(() => assets.filter((a) => a.status !== "active"), [assets]);
  const assetById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const nodeKeys = useMemo(() => assetNodeKeys(assets), [assets]);
  const assetKeyOf = (a: AtlasAsset) => nodeKeys.get(a.id) ?? a.canonical_key;
  const picked = useMemo(() => assetForKey(assets, assetKey), [assets, assetKey]);
  const estate = useMemo(() => summarizeEstate(assets, edges, observations), [assets, edges, observations]);
  // what changed: lifecycle events, and assets first seen in the last fourteen days
  const changes = useMemo(() => groupChanges(lifecycle, assets, new Date(Date.now() - 14 * 86_400_000).toISOString()), [lifecycle, assets]);
  const lastSeen = useMemo(() => assets.map((a) => a.last_observed_at), [assets]);
  // the Browse kind follows the open asset
  useEffect(() => { if (picked) setTableKind(picked.kind); }, [picked]);
  const pickedLinks = useMemo(() => {
    if (!picked) return [];
    return edges.filter((e) => e.src === picked.id || e.dst === picked.id).map((e) => {
      const out = e.src === picked.id;
      return { kind: e.kind, out, status: e.status, other: assetById.get(out ? e.dst : e.src) ?? null };
    }).sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active") || a.kind.localeCompare(b.kind));
  }, [picked, edges, assetById]);
  // the open asset leads its kind's table on page one; the table pages through every asset of the filter
  const browseRows = useMemo(() => {
    const rows = assets.filter((a) => !tableKind || a.kind === tableKind);
    const lead = picked && rows.includes(picked) ? [picked] : [];
    return [...lead, ...rows.filter((a) => a !== picked)];
  }, [assets, tableKind, picked]);
  useEffect(() => setBrowsePage(0), [tableKind, picked]);
  // every asset of the Browse filter (the table itself shows 200), and each asset's live links, for the drawn summary
  const browseAllRows = useMemo(() => assets.filter((a) => !tableKind || a.kind === tableKind), [assets, tableKind]);
  const liveDegree = useMemo(() => {
    const m = new Map<number, number>();
    for (const e of edges) if (e.status === "active") { m.set(e.src, (m.get(e.src) ?? 0) + 1); m.set(e.dst, (m.get(e.dst) ?? 0) + 1); }
    return m;
  }, [edges]);
  const staleSorted = useMemo(() => [...staleAssets].sort((x, y) => y.last_observed_at.localeCompare(x.last_observed_at)), [staleAssets]);
  const staleByKind = useMemo(() => {
    const m = new Map<string, { stale: number; expired: number }>();
    for (const a of staleAssets) {
      const r = m.get(a.kind) ?? { stale: 0, expired: 0 };
      if (a.status === "stale") r.stale++; else r.expired++;
      m.set(a.kind, r);
    }
    return [...m.entries()].map(([kind, r]) => ({ kind, ...r, n: r.stale + r.expired })).sort((x, y) => y.n - x.n);
  }, [staleAssets]);
  const openInBrowse = (key: string) => { setAssetKey(key); show("browse", key); window.scrollTo({ top: 0 }); };
  const closeAsset = () => { setAssetKey(null); show(tab, null); };
  const browseKind = (kind: string) => { setTableKind(kind); setAssetKey(null); show("browse", null); window.scrollTo({ top: 0 }); };

  if (!data) return <PageShell><EmptyState icon={Waypoints} title="Loading Atlas…" /></PageShell>;
  if (!data.available) {
    return (
      <PageShell>
        <PageHeader title="Atlas" icon={Waypoints} subtitle="The map of your estate: what you run, where it lives and how it connects" />
        {data.configured === false ? (
          <EmptyStateGuide
            section="Atlas"
            description={data.reason ?? "Atlas draws a map of what you run once its first Census sweep has written a snapshot."}
            hideInterview
            daPromptExample="help me run the first Atlas sweep"
          />
        ) : <FeedFailed feed="The Census snapshot"
          still="Nothing else on this page has its own copy, so the map, the sections and the tabs fill in when the next snapshot is written."
          detail={plainError(data.error) || "No snapshot has been written yet."} />}
      </PageShell>
    );
  }

  const ageMin = Math.round((data.snapshot_age_ms ?? 0) / 60000);
  const unregisteredN = data.unregistered?.length ?? 0;

  const tabRow = (
    <div data-atlas-tabs className="max-w-[1680px] mx-auto w-full px-3 sm:px-6 pt-3">
      {/* The mark sits above the tab row, so every tab, the Map included, carries it (ISC-1325). */}
      {atlasSample && <div className="pb-2"><SampleMark sample={atlasSample} /></div>}
      <TabBar tabs={TABS} active={tab} onChange={(t) => show(t)} />
    </div>
  );

  if (tab === "graph") {
    return (
      <>
        {tabRow}
        {/* the map carries its own title, these figures and the snapshot age in its HUD header */}
        <div className="pt-3">
          <AtlasMap assets={assets} edges={edges} observations={observations} snapshotAgeMin={ageMin} unregistered={data.unregistered?.length ?? 0}
            initialFocus={picked ? assetKey : null} onOpenAsset={openInBrowse} />
        </div>
      </>
    );
  }

  const pickedSection = picked ? sectionOf(picked.kind) : null;
  const pickedObs = picked ? obsByAsset.get(picked.id) ?? [] : [];
  const blast = (insights?.metrics?.blast_zones ?? []) as Array<{ zone: string; owns: number }>;
  const m = insights?.metrics;

  return (
    <>
    {tabRow}
    <PageShell>
      {/* A sampled estate (Pulse ISA F67): every card marks itself in its header and draws in the calm-sample scope. */}
      <SampledCards sample={atlasSample}>
      <div className="contents" {...sampledScope(atlasSample)}>
      <PageHeader title="Atlas" icon={Waypoints} subtitle="The map of the estate: what we run, where it lives and how it connects, from Census, the inventory of every asset we own"
        actions={<AtlasHeaderStats estate={estate} snapshotAgeMin={ageMin} unregistered={unregisteredN} />} />

      {tab === "overview" && (
        <AtlasOverview estate={estate} metrics={m ?? null} unregistered={unregisteredN} changes={changes} lastSeen={lastSeen} snapshotAgeMin={ageMin}
          onBrowse={browseKind} onOpenAsset={(id) => { const a = assetById.get(id); if (a) openInBrowse(assetKeyOf(a)); }} onShowMap={() => show("graph", null)} />
      )}

      {tab !== "overview" && <EstateStrip estate={estate} />}

      {tab === "insights" && (
        <div className="flex flex-col gap-6">
          {m && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <InsightTile label="Workers served" color={SECTIONS[1]!.accent}
                value={`${m.worker_wiring?.served ?? "—"}/${m.worker_wiring?.total ?? "—"}`} sub="on a domain, workers.dev or a route" />
              <InsightTile label="Unwired workers" color={m.unwired_workers ? WARN : GOOD} value={String(m.unwired_workers ?? "—")} sub="no invocation path at all" />
              <InsightTile label="Curated targets" color={SECTIONS[2]!.accent} value={String(m.curated_targets ?? "—")} sub="scanned for auth boundaries" />
              <InsightTile label="Data stores" color={SECTIONS[3]!.accent} value={String(((m.data_stores ?? []) as Array<{ n: number }>).reduce((s, d) => s + d.n, 0))} sub="D1, R2 and KV" />
            </div>
          )}
          <div className="flex flex-col gap-4 min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
              <h2 className="text-[17px] font-bold text-halo">AI insights</h2>
              <span className="font-mono text-[12px] text-pewter">
                {insights?.generating
                  ? "writing a fresh reading…"
                  : insights?.narrative_generated_at
                    ? `generated ${fmtDateTime(insights.narrative_generated_at)}`
                    : "not written yet"}
              </span>
              {insights?.stale && !insights.generating && <Capsule color={WARN}>the map changed since</Capsule>}
              <button
                type="button"
                onClick={regenerate}
                disabled={insights?.generating}
                className="ml-auto flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${insights?.generating ? "animate-spin" : ""}`} /> Regenerate
              </button>
            </div>
            {insights?.narrative ? (
              <Narrative md={insights.narrative} marks={(h) => <NarrativeMarks heading={h} estate={estate} metrics={m ?? null} unregistered={unregisteredN} />} />
            ) : (
              <QuietState icon={<Lightbulb className="w-4 h-4" />}
                title={insights?.generating ? "Writing a reading of the map…" : "No reading yet"}
                body={insights?.generating ? "A model is reading the current map; this takes about a minute." : "Regenerate asks a model to read the current map and write what it sees."} />
            )}
          </div>
          {blast.length > 0 && (
            <Region name="blast" accent={SECTIONS[2]!.accent} title="Blast-radius zones" icon={<Flame className="w-4 h-4" strokeWidth={1.8} />}
              meta="deleting these orphans the most — owned-record count">
              <div className="flex flex-col md:flex-row items-center gap-6 min-w-0">
                <BlastDial zones={blast} accent={SECTIONS[2]!.accent} />
                <div className="grid gap-x-10 lg:grid-cols-2 w-full min-w-0">
                  {blast.map((z, i) => (
                    <BarRow key={z.zone} label={z.zone} value={z.owns} max={blast[0]!.owns} note="owned"
                      color={tint(SECTIONS[2]!.accent, [100, 82, 66, 52, 40, 30, 26, 22][i] ?? 22)} />
                  ))}
                </div>
              </div>
            </Region>
          )}
        </div>
      )}

      {tab === "browse" && picked && pickedSection && (
        <div data-atlas-asset={picked.canonical_key}>
        <Region name="asset" accent={pickedSection.accent} title={picked.kind === "code" ? fileWords(picked.display_name || picked.canonical_key) : plainName(picked.display_name || picked.canonical_key)}
          meta={kindName(picked.kind)}
          actions={
            <div className="flex items-center gap-3 text-[13px] font-semibold">
              <button type="button" onClick={() => show("graph")} className="flex items-center gap-1.5 text-ash hover:text-halo cursor-pointer">
                <Waypoints className="w-3.5 h-3.5" /> Show on map
              </button>
              <button type="button" onClick={closeAsset} aria-label="Close asset" className="flex items-center gap-1 text-pewter hover:text-halo cursor-pointer">
                <X className="w-3.5 h-3.5" /> Close
              </button>
            </div>
          }
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
            <Capsule color={statusColor(picked.status)}>{picked.status}</Capsule>
            <span className="text-[13px] text-ash">first seen <span className="font-mono text-bone">{fmtDateTime(picked.first_observed_at)}</span></span>
            <span className="text-[13px] text-ash">last seen <span className="font-mono text-bone">{fmtDateTime(picked.last_observed_at)}</span></span>
          </div>
          <div className="font-mono text-[12.5px] text-pewter break-all" title={picked.canonical_key}>{picked.kind === "code" ? "in " + (displayFile(picked.display_name).folder || "the repo root") : picked.canonical_key}</div>
          <div className="grid gap-x-10 gap-y-6 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] text-[14px]">
            <div className="min-w-0">
              <div className="text-pewter text-[12.5px] font-semibold mb-1.5">Observed by · {pickedObs.length}</div>
              {pickedObs.length === 0 ? <div className="text-ash text-[13px]">No collector has seen it.</div> : (
                <ul className="flex flex-col gap-1">
                  {pickedObs.map((o) => (
                    <li key={o.collector} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 py-1 border-b border-line-1">
                      <span className="inline-flex items-center gap-2"><Swatch color={o.fresh ? GOOD : QUIET} round /><span className={o.fresh ? "text-bone" : "text-ash"}>{o.collector}</span></span>
                      <span className="text-pewter text-[12.5px]">{o.fresh ? "" : "gone · "}last seen {fmtDateTime(o.last_seen)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="min-w-0">
              <div className="text-pewter text-[12.5px] font-semibold mb-1.5">Links · {pickedLinks.length}</div>
              {pickedLinks.length === 0 ? <div className="text-ash text-[13px]">No links to other assets.</div> : (
                <ul className="max-h-[360px] overflow-y-auto pr-1 flex flex-col">
                  {pickedLinks.map((l, i) => {
                    const os = l.other ? sectionOf(l.other.kind) : null;
                    return (
                      <li key={i} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-line-1 py-1">
                        {l.other ? (
                          <button type="button" onClick={() => openInBrowse(assetKeyOf(l.other!))} className="inline-flex items-baseline gap-2 text-left text-bone hover:underline cursor-pointer min-w-0 break-words">
                            <Swatch color={os!.accent} round /> {l.other.kind === "code" ? fileWords(l.other.display_name) : plainName(l.other.display_name || l.other.canonical_key)} <span className="text-[12.5px]" style={{ color: os!.accent }}>{kindName(l.other.kind)}</span>
                          </button>
                        ) : <span className="text-ash">an asset not in the snapshot</span>}
                        <Capsule color={l.status === "active" ? SERIES[1] : QUIET}>{l.out ? "→" : "←"} {l.kind.toLowerCase().replace(/_/g, " ")}{l.status === "active" ? "" : " · stale"}</Capsule>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </Region>
        </div>
      )}

      {tab === "browse" && (
        <Region name="browse" accent={tableKind ? sectionOf(tableKind).accent : "var(--halo)"} title="Assets by kind" icon={<Boxes className="w-4 h-4" strokeWidth={1.8} />}
          meta="every asset carries per-source observations — no single writer of truth">
          <div className="flex flex-wrap gap-2">
            {kinds.map(([k, n]) => {
              const on = tableKind === k;
              const c = sectionOf(k).accent;
              return (
                <button key={k} type="button" aria-pressed={on} onClick={() => { setTableKind(on ? null : k); }}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[12.5px] font-semibold cursor-pointer"
                  style={{ color: on ? c : "var(--ash)", background: on ? tint(c, 16) : "transparent", boxShadow: "inset 0 0 0 1px " + (on ? tint(c, 40) : "var(--line-1)") }}>
                  <Swatch color={c} round /> {kindName(k)} <span className="font-mono text-pewter">{n}</span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-2 min-w-0">
            <BrowseSummary rows={browseAllRows} kind={tableKind} degree={liveDegree} observations={obsByAsset}
              onOpen={(a) => openInBrowse(assetKeyOf(a))} onKind={(k) => setTableKind(k)} />
            <KindObserverMatrix rows={browseAllRows} observations={obsByAsset} />
          </div>
          <div className="flex flex-col min-w-0" data-browse-table>
            <div className="hidden md:grid grid-cols-[minmax(0,1.1fr)_minmax(0,1.4fr)_90px_minmax(0,1fr)] gap-x-4 text-left text-pewter text-[12.5px] font-semibold border-b border-line-1 pb-1.5">
              <span>Asset</span><span>Key</span><span>Status</span><span>Observed by</span>
            </div>
            {browseRows.slice(browsePage * BROWSE_PAGE, (browsePage + 1) * BROWSE_PAGE).map((a) => (
              <div key={a.id} data-selected={a.id === picked?.id ? "1" : undefined}
                className="grid grid-cols-1 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.4fr)_90px_minmax(0,1fr)] gap-x-4 gap-y-0.5 items-baseline border-b border-line-1 py-1.5 pl-2"
                style={a.id === picked?.id ? { background: "var(--surface-1)", boxShadow: "inset 2px 0 0 var(--hand)" } : { boxShadow: "inset 2px 0 0 " + tint(sectionOf(a.kind).accent, 50) }}>
                <button type="button" onClick={() => openInBrowse(assetKeyOf(a))} title={a.kind === "code" ? a.display_name : undefined} className="text-left font-semibold text-bone hover:underline cursor-pointer break-words text-[14px]">{a.kind === "code" ? fileWords(a.display_name) : plainName(a.display_name)}</button>
                <span className="text-pewter font-mono text-[12px] break-all" title={a.kind === "code" ? a.canonical_key : undefined}>{a.kind === "code" ? "in " + (displayFile(a.display_name).folder || "the repo root") : a.canonical_key}</span>
                <span><Capsule color={statusColor(a.status)}>{a.status}</Capsule></span>
                <span className="text-[12.5px] font-semibold text-ash break-words">{(obsByAsset.get(a.id) ?? []).map((o) => `${o.collector}${o.fresh ? "" : " (gone)"}`).join(", ")}</span>
              </div>
            ))}
            <Pager name="browse" page={browsePage} size={BROWSE_PAGE} total={browseRows.length} onPage={setBrowsePage} />
          </div>
        </Region>
      )}

      {tab === "models" && <ModelsTab assets={assets} edges={edges} />}

      {tab === "gaps" && (
        <div className="grid gap-6 xl:grid-cols-12 items-start">
          <div className="xl:col-span-5 flex flex-col gap-6 min-w-0 xl:sticky xl:top-4">
            <Region name="auth-coverage" accent={unregisteredN ? WARN : GOOD} title={`No curated auth-boundary coverage — ${unregisteredN}`}
              icon={<ShieldCheck className="w-4 h-4" strokeWidth={1.8} />}>
              {unregisteredN === 0 ? (
                <div className="flex items-center gap-4 min-w-0">
                  <Ring pct={100} color={GOOD} size={72} label="Every served domain has a curated target" display="all" />
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-bone">Full coverage</div>
                    <div className="text-[13px] text-ash leading-snug">Every served domain has a curated target checking its auth boundary.</div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col">
                  {data.unregistered!.map((u) => (
                    <div key={u.canonical_key} className="flex flex-wrap justify-between gap-x-3 border-b border-line-1 py-1.5 text-[14px]">
                      <span className="inline-flex items-center gap-2 text-bone break-words"><Swatch color={WARN} round />{u.display_name}</span>
                      <span className="text-pewter text-[12.5px]">served by {u.served_by}</span>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-[13px] text-ash leading-snug">These domains only lack a curated target asserting their auth boundary. That is right for a static site and a real gap for an app with sign-in.</p>
            </Region>
            <ChangesPanel changes={changes} lastSeen={lastSeen} first={4} />
          </div>
          <Region className="xl:col-span-7" name="stale" accent={WARN} title={`Stale assets — ${staleAssets.length}`} icon={<Clock className="w-4 h-4" strokeWidth={1.8} />}
            meta="observed before, not seen by any collector lately">
            {staleAssets.length === 0 ? (
              <QuietState tone="good" title="Nothing stale" body="Every asset was seen by a collector in its last sweep." />
            ) : (
              <>
                <StaleDial lastSeen={staleAssets.map((a) => a.last_observed_at)}
                  kinds={staleByKind.map((k) => ({ key: k.kind, label: kindName(k.kind), value: k.n, color: sectionOf(k.kind).accent }))} />
                <div className="flex flex-col gap-2 min-w-0">
                  <SegmentBar name="stale-split" parts={[
                    { key: "stale", label: "stale", value: staleAssets.filter((a) => a.status === "stale").length, color: WARN },
                    { key: "expired", label: "expired", value: staleAssets.filter((a) => a.status !== "stale").length, color: QUIET },
                  ]} label="Stale against expired" />
                  <Legend parts={[
                    { key: "stale", label: "stale, recently missed", value: staleAssets.filter((a) => a.status === "stale").length, color: WARN },
                    { key: "expired", label: "expired, gone a while", value: staleAssets.filter((a) => a.status !== "stale").length, color: QUIET },
                  ]} />
                </div>
                <div className="grid gap-x-8 md:grid-cols-2">
                  {staleByKind.map((k) => (
                    <BarRow key={k.kind} label={kindName(k.kind)} note={k.stale ? "· " + k.stale + " stale" : undefined} value={k.n} max={staleByKind[0]!.n}
                      color={sectionOf(k.kind).accent} onClick={() => browseKind(k.kind)} title={"Browse " + kindName(k.kind)} />
                  ))}
                </div>
                <StaleScatter assets={staleAssets} />
                <Expander name="stale-list" open={staleListOpen} onToggle={() => setStaleListOpen(!staleListOpen)}
                  more={"List all " + fmt(staleAssets.length) + ", most recently seen first"} less="Hide the list" />
                {staleListOpen && (
                <div className="flex flex-col min-w-0">
                  <div className="text-[12.5px] font-semibold text-pewter pb-1">Most recently seen first</div>
                  <div className="grid md:grid-cols-2 gap-x-8">
                  {staleSorted.slice(stalePage * STALE_PAGE, stalePage * STALE_PAGE + STALE_PAGE).map((a) => (
                    <div key={a.id} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-baseline gap-x-3 border-b border-line-1 py-1.5 text-[14px]">
                      <Swatch color={statusColor(a.status)} round />
                      <span className="block min-w-0 text-bone break-words leading-snug" title={plainName(a.display_name)}>
                        {a.kind === "code" ? fileWords(a.display_name) : plainName(a.display_name)}
                        <span className="block text-[12.5px]" style={{ color: sectionOf(a.kind).accent }}>{kindName(a.kind)}</span>
                      </span>
                      <span className="text-pewter text-[12.5px] whitespace-nowrap">last seen {fmtDate(a.last_observed_at)}</span>
                    </div>
                  ))}
                  </div>
                  {staleAssets.length > STALE_PAGE && (
                    <div data-pager="stale" className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3 text-[13px]">
                      <span className="font-mono text-pewter">{fmt(stalePage * STALE_PAGE + 1)}–{fmt(Math.min(staleAssets.length, (stalePage + 1) * STALE_PAGE))} of {fmt(staleAssets.length)}</span>
                      <button type="button" disabled={stalePage === 0} onClick={() => setStalePage(stalePage - 1)}
                        className="font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer disabled:opacity-40 disabled:cursor-default">Newer</button>
                      <button type="button" disabled={(stalePage + 1) * STALE_PAGE >= staleAssets.length} onClick={() => setStalePage(stalePage + 1)}
                        className="font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer disabled:opacity-40 disabled:cursor-default">Older</button>
                    </div>
                  )}
                </div>
                )}
              </>
            )}
          </Region>
        </div>
      )}
      </div>
      </SampledCards>
    </PageShell>
    </>
  );
}
