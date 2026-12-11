"use client";

import { useMemo, useState } from "react";
import { Cpu, Eye, Archive, Layers } from "lucide-react";
import { SERIES } from "@/lib/halo-series";
import { BAD, BarRow, Capsule, Expander, HaloDial, HeatMatrix, Pager, GOOD, Legend, QuietState, Region, SegmentBar, Swatch, WARN, fmt, tint, type Part } from "./atlasMarks";
import { fileWords, plainCoverage, sectionByKey } from "./estate";

/**
 * Models — every model we run, every place it is used, and whether each use is current.
 * Reads the same Atlas snapshot as the other tabs: `model` assets, `USES` edges (their attrs
 * carry the status) and `model-source` assets (each source's coverage). Holds no data.
 */

type Status = "tracks" | "pinned" | "auto-moving" | "stale";
interface SnapAsset { id: number; kind: string; canonical_key: string; display_name: string; status: string; attrs?: string }
interface SnapEdge { kind: string; src: number; dst: number; status: string; attrs?: string | null }

const MODELS_ACCENT = sectionByKey("models").accent;
/** One status, one colour, everywhere on the tab: on a lane green, pinned in the section's accent, auto-moving amber, behind warn. */
const TONE: Record<Status, string> = { tracks: GOOD, pinned: MODELS_ACCENT, "auto-moving": SERIES[3], stale: WARN };
const WORDS: Record<Status, string> = { tracks: "on a lane", pinned: "pinned", "auto-moving": "auto-moving", stale: "behind" };
/** Models per page in the list. */
const MODEL_PAGE = 12;
const RANK: Record<Status, number> = { tracks: 0, pinned: 1, "auto-moving": 2, stale: 3 };
const COVERAGE_TONE: Record<string, string> = { scanned: GOOD, degraded: WARN, unreadable: BAD };

const parse = (s: unknown): Record<string, any> => { try { return JSON.parse(String(s ?? "{}")); } catch { return {}; } };

/** A model's consumer as a person reads it: a code or Markdown file by its name and kind of file, anything else by its name. */
/** A model's name; a "model" whose id is a Markdown file name (a collector misread) reads as that file, never as ".md". */
export const modelName = (id: string): string => (/\.mdx?$/i.test(id) ? fileWords(id) : id);

export const consumerName = (a: { kind: string; display_name: string }): string =>
  a.kind === "code" || /\.mdx?$/i.test(a.display_name) ? fileWords(a.display_name) : a.display_name;

interface Use { consumer: SnapAsset; status: Status; scope: string; current_id?: string; via: string[]; observed: string }
interface ModelRow { asset: SnapAsset; attrs: Record<string, any>; uses: Use[]; worst: Status | null }

export function ModelsTab({ assets, edges }: { assets: SnapAsset[]; edges: SnapEdge[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [only, setOnly] = useState<Status | null>(null);
  const [modelPage, setModelPage] = useState(0);
  const [allCopies, setAllCopies] = useState(false);

  const { rows, sources, counts, snapshots } = useMemo(() => {
    const byId = new Map(assets.map((a) => [a.id, a]));
    const uses = new Map<number, Use[]>();
    const counts: Record<Status, number> = { tracks: 0, pinned: 0, "auto-moving": 0, stale: 0 };
    for (const e of edges) {
      if (e.kind !== "USES") continue;
      const consumer = byId.get(e.src);
      const model = byId.get(e.dst);
      if (!consumer || !model || model.kind !== "model") continue;
      const a = parse(e.attrs);
      const status = (a.status ?? "pinned") as Status;
      const scope = String(parse(consumer.attrs).scope ?? { worker: "deployed", workflow: "workflow", tool: "tool" }[consumer.kind] ?? "other");
      if (e.status === "active") counts[status]++;
      (uses.get(model.id) ?? uses.set(model.id, []).get(model.id)!).push({ consumer, status, scope, current_id: a.current_id, via: a.via ?? [], observed: e.status });
    }
    const rows: ModelRow[] = assets
      .filter((a) => a.kind === "model")
      .map((a) => {
        const u = (uses.get(a.id) ?? []).sort((x, y) => RANK[y.status] - RANK[x.status] || x.consumer.display_name.localeCompare(y.consumer.display_name));
        const worst = u.length ? u.reduce<Status>((w, x) => (RANK[x.status] > RANK[w] ? x.status : w), "tracks") : null;
        return { asset: a, attrs: parse(a.attrs), uses: u, worst };
      })
      .filter((r) => r.uses.length > 0 || r.attrs.registry === "current")
      .sort((x, y) => RANK[y.worst ?? "tracks"] - RANK[x.worst ?? "tracks"] || y.uses.length - x.uses.length);
    const sources = assets.filter((a) => a.kind === "model-source").map((a) => {
      const s = parse(a.attrs);
      return { name: a.display_name, coverage: String(s.coverage ?? "unreadable"), detail: String(s.detail ?? ""), uses: Number(s.uses) || 0, consumers: Number(s.consumers) || 0 };
    });
    const snapshots = assets
      .filter((a) => a.kind === "registry-snapshot" && a.status === "active")
      .map((a) => parse(a.attrs) as { worker: string; deployed: string | null; behind: Array<{ lane: string }> })
      .filter((s) => (s.behind ?? []).length > 0)
      .sort((a, b) => b.behind.length - a.behind.length || a.worker.localeCompare(b.worker));
    return { rows, sources, counts, snapshots };
  }, [assets, edges]);

  if (sources.length === 0) {
    return <QuietState icon={<Cpu className="w-4 h-4" />} title="No model sources read yet" body="Census has not read where models are used. This tab fills in after its next model sweep." />;
  }

  const shown = only ? rows.filter((r) => r.uses.some((u) => u.status === only)) : rows;
  const unreadable = sources.filter((s) => s.coverage !== "scanned").length;
  const inUse = rows.filter((r) => r.uses.length).length;
  const useParts: Part[] = (["tracks", "pinned", "auto-moving", "stale"] as Status[]).map((s) => ({ key: s, label: WORDS[s], value: counts[s], color: TONE[s] }));
  const tiles = [
    { label: "Models", value: String(inUse), sub: "in use somewhere", color: MODELS_ACCENT },
    { label: "On a lane", value: String(counts.tracks), sub: "move with the registry", color: GOOD },
    { label: "Behind", value: String(counts.stale), sub: "registry has moved past", color: counts.stale ? WARN : GOOD },
    { label: "Read gaps", value: `${unreadable}/${sources.length}`, sub: "sources not fully read", color: unreadable ? WARN : GOOD },
  ];
  const visible = shown.slice(modelPage * MODEL_PAGE, (modelPage + 1) * MODEL_PAGE);
  // the drawn summary: models in use by vendor, every listed model by registry state, and the most used models
  const used = rows.filter((r) => r.uses.length);
  const vendorCount = new Map<string, number>();
  for (const r of used) { const v = String(r.attrs.vendor ?? "unknown"); vendorCount.set(v, (vendorCount.get(v) ?? 0) + 1); }
  const VENDOR_SERIES = [SERIES[4], SERIES[1], SERIES[2], SERIES[3], SERIES[5], SERIES[7], SERIES[6]];
  const vendors: Part[] = [...vendorCount.entries()].sort((x, y) => y[1] - x[1]).map(([v, n], i) => ({ key: v, label: v, value: n, color: i < VENDOR_SERIES.length ? VENDOR_SERIES[i]! : "var(--slate)" }));
  const regCount = new Map<string, number>();
  for (const r of rows) { const g = String(r.attrs.registry ?? "unknown"); regCount.set(g, (regCount.get(g) ?? 0) + 1); }
  const REG_TONE: Record<string, string> = { current: GOOD, superseded: WARN, unregistered: SERIES[1] };
  const registry = [...regCount.entries()].sort((x, y) => y[1] - x[1]);
  const liveUses = (r: ModelRow) => r.uses.filter((u) => u.observed === "active").length;
  const topUsed = [...used].sort((x, y) => liveUses(y) - liveUses(x)).slice(0, 8);
  const maxUse = Math.max(1, ...topUsed.map(liveUses));
  // vendors against registry state, over every listed model: the tab's signature mark
  const vendorState = new Map<string, number>();
  const listedByVendor = new Map<string, number>();
  for (const r of rows) {
    const v = String(r.attrs.vendor ?? "unknown"), g = String(r.attrs.registry ?? "unknown");
    vendorState.set(v + "|" + g, (vendorState.get(v + "|" + g) ?? 0) + 1);
    listedByVendor.set(v, (listedByVendor.get(v) ?? 0) + 1);
  }
  const matrixVendors = [...listedByVendor.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([v]) => v);

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-lg px-4 py-3 min-w-0" style={{ background: "linear-gradient(140deg, " + tint(t.color, 14) + ", " + tint(t.color, 2) + " 75%)", boxShadow: "inset 0 0 0 1px " + tint(t.color, 26) }}>
            <div className="text-[12.5px] font-semibold text-pewter">{t.label}</div>
            <div className="font-sans font-light text-[30px] leading-tight tabular-nums" style={{ color: t.color }}>{t.value}</div>
            <div className="text-[12.5px] text-ash leading-snug">{t.sub}</div>
          </div>
        ))}
      </div>

      <Region name="models-glance" accent={MODELS_ACCENT} title="At a glance" icon={<Cpu className="w-4 h-4" strokeWidth={1.8} />} meta={inUse + " models in use · " + rows.length + " listed"}>
        <div className="grid gap-6 lg:grid-cols-2 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1fr)] items-start min-w-0">
          <HaloDial name="model-vendors" parts={vendors} centre={String(inUse)} sub="models in use"
            inner={registry.map(([g, n]) => ({ key: g, label: g, value: n, color: REG_TONE[g] ?? "var(--pewter)" }))}
            note={(regCount.get("current") ?? 0) + " current"}
            label={"Models in use by vendor, one tick per model: " + vendors.map((v) => v.label + " " + v.value).join(", ") + "; inner ring, listed models by registry state: " + registry.map(([g, n]) => g + " " + n).join(", ")} />
          <div className="flex flex-col gap-5 min-w-0">
          <div className="flex flex-col gap-1 min-w-0">
            <div className="text-[12.5px] font-semibold text-pewter">By vendor</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-x-6 gap-y-1">
              {vendors.slice(0, 8).map((v) => (
                <div key={v.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px]">
                  <Swatch color={v.color} /><span className="text-bone break-words">{v.label}</span><span className="font-mono text-halo">{v.value}</span>
                </div>
              ))}
            </div>
            {vendors.length > 8 && <div className="text-[12.5px] text-pewter">and {vendors.length - 8} more</div>}
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <div className="text-[12.5px] font-semibold text-pewter">By registry state</div>
            <SegmentBar name="model-registry" parts={registry.map(([g, n]) => ({ key: g, label: g, value: n, color: REG_TONE[g] ?? "var(--pewter)" }))}
              label={"Listed models by registry state: " + registry.map(([g, n]) => g + " " + n).join(", ")} />
            {registry.map(([g, n]) => <BarRow key={g} label={g} value={n} max={rows.length} color={REG_TONE[g] ?? "var(--pewter)"} />)}
          </div>
          </div>
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="text-[12.5px] font-semibold text-pewter">Most used, by live uses</div>
            {topUsed.map((r) => (
              <BarRow key={r.asset.id} label={<span className="font-mono text-[12.5px]">{modelName(String(r.attrs.id ?? r.asset.display_name))}</span>} value={liveUses(r)} max={maxUse}
                color={r.worst ? TONE[r.worst] : MODELS_ACCENT} title={"Open " + (r.attrs.id ?? r.asset.display_name) + " in the list"}
                onClick={() => { setOnly(null); setOpen(r.asset.id); setModelPage(Math.floor(Math.max(0, rows.indexOf(r)) / MODEL_PAGE)); }} />
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-2 min-w-0">
          <div className="text-[12.5px] font-semibold text-pewter">Vendors against registry state: how many of each vendor's models are current, superseded or unregistered</div>
          <HeatMatrix name="vendor-registry" label="Listed models, vendors against registry state" phoneCols={3}
            rows={matrixVendors} cols={registry.map(([g]) => g)} value={(v, g) => vendorState.get(v + "|" + g) ?? 0}
            colColor={(g) => REG_TONE[g] ?? "var(--pewter)"} rowLabel={(v) => v} colLabel={(g) => g}
            rowNote={(v) => fmt(listedByVendor.get(v) ?? 0) + " listed"} />
        </div>
      </Region>

      <div className="grid gap-6 xl:grid-cols-2 items-stretch">
        <Region name="coverage" accent={unreadable ? WARN : GOOD} title="Coverage" icon={<Eye className="w-4 h-4" strokeWidth={1.8} />} meta="unread sources keep their last edges">
          <div className="flex flex-col">
            {sources.map((s) => (
              <div key={s.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line-1 py-1.5">
                <Capsule color={COVERAGE_TONE[s.coverage] ?? "var(--pewter)"}>{s.coverage}</Capsule>
                <span className="text-halo font-mono text-[12.5px]">{s.name}</span>
                <span className="text-ash text-[12.5px] break-words min-w-0 flex-1">{plainCoverage(s.detail)}</span>
              </div>
            ))}
          </div>
          <div className="flex flex-col min-w-0">
            <div className="text-[12.5px] font-semibold text-pewter pb-1">Model uses each source found</div>
            {[...sources].sort((a, b) => b.uses - a.uses).map((s) => (
              <BarRow key={s.name} label={s.name.replace(/^models-/, "").replace(/-/g, " ")} note={"· " + s.consumers + (s.consumers === 1 ? " user" : " users")}
                value={s.uses} max={Math.max(1, ...sources.map((x) => x.uses))} color={COVERAGE_TONE[s.coverage] ?? "var(--pewter)"} />
            ))}
          </div>
        </Region>
        <Region name="registry-copies" accent={snapshots.length ? WARN : GOOD} title={`Old registry copies — ${snapshots.length}`} icon={<Archive className="w-4 h-4" strokeWidth={1.8} />}
          meta="a redeploy refreshes the copy">
          {snapshots.length === 0 ? (
            <QuietState tone="good" title="Every worker's registry copy is current" />
          ) : (
            <div className="flex flex-col">
              {(allCopies ? snapshots : snapshots.slice(0, 6)).map((s) => (
                <div key={s.worker} className="flex flex-col gap-1 border-b border-line-1 py-2 min-w-0">
                  <div className="text-[12.5px] leading-snug">
                    <span className="text-halo font-mono break-all">{s.worker}</span>
                    <span className="text-pewter font-semibold"> · deployed {(s.deployed ?? "?").slice(0, 10)}</span>
                  </div>
                  <div className="text-[12.5px] text-ash leading-snug break-words">
                    <span className="font-semibold" style={{ color: WARN }}>{s.behind.length} {s.behind.length === 1 ? "lane" : "lanes"} behind:</span> {s.behind.map((b) => b.lane).join(", ")}
                  </div>
                </div>
              ))}
              {snapshots.length > 6 && <div className="pt-3"><Expander name="copies" open={allCopies} onToggle={() => setAllCopies(!allCopies)} more={"All " + snapshots.length + " copies"} less="Show 6" /></div>}
            </div>
          )}
        </Region>
      </div>

      <Region name="models" accent={MODELS_ACCENT} title="Models" icon={<Layers className="w-4 h-4" strokeWidth={1.8} />} meta="click one to see where it runs">
        <div className="flex flex-col gap-2 min-w-0">
          <SegmentBar name="uses" parts={useParts} label={"Live uses: " + useParts.map((p) => p.label + " " + p.value).join(", ")} />
          <Legend parts={useParts} />
        </div>
        <div className="flex flex-wrap gap-2">
          {(["stale", "auto-moving", "pinned", "tracks"] as Status[]).map((s) => {
            const on = only === s;
            return (
              <button key={s} type="button" aria-pressed={on} onClick={() => { setOnly(on ? null : s); setModelPage(0); }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[12.5px] font-semibold cursor-pointer"
                style={{ color: on || !only ? TONE[s] : "var(--ash)", background: on ? tint(TONE[s], 16) : "transparent", boxShadow: "inset 0 0 0 1px " + (on ? tint(TONE[s], 40) : "var(--line-1)") }}>
                <Swatch color={TONE[s]} round /> {s} · {fmt(counts[s])}
              </button>
            );
          })}
        </div>
        <div className="text-[14px] flex flex-col min-w-0">
          {visible.map((r) => {
            const by = (s: Status) => r.uses.filter((u) => u.status === s && u.observed === "active").length;
            const isOpen = open === r.asset.id;
            return (
              <div key={r.asset.id} className="border-b border-line-1" style={{ boxShadow: "inset 2px 0 0 " + (r.worst ? TONE[r.worst] : "var(--line-1)") }}>
                <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.asset.id)} className="w-full text-left py-1.5 pl-3 cursor-pointer flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-halo font-mono text-[12.5px] break-all">{modelName(String(r.attrs.id ?? r.asset.display_name))}</span>
                  <span className="text-pewter text-[12.5px] font-semibold">{r.attrs.vendor}{r.attrs.lanes?.length ? ` · ${r.attrs.lanes.join(", ")}` : ""} · {r.attrs.registry}</span>
                  <span className="flex flex-wrap gap-1 ml-auto">
                    {(["stale", "auto-moving", "pinned", "tracks"] as Status[]).map((s) => by(s) > 0 && <Capsule key={s} color={TONE[s]}>{by(s)} {s}</Capsule>)}
                  </span>
                </button>
                {isOpen && (
                  <div className="pb-2 pl-6">
                    {r.uses.length === 0 && <div className="text-pewter text-[12.5px] font-semibold py-1">in the registry, used nowhere we can see</div>}
                    {r.uses.map((u) => (
                      <div key={u.consumer.id} className="flex flex-wrap items-baseline gap-x-2 py-0.5 text-[12.5px]">
                        <Capsule color={TONE[u.status]}>{u.status}</Capsule>
                        <span className="text-ash w-16 shrink-0">{u.scope}</span>
                        <span className="text-bone font-mono break-all min-w-0" title={u.consumer.display_name}>{consumerName(u.consumer)}</span>
                        {u.current_id && <span className="text-ash">→ {u.current_id}</span>}
                        {u.observed !== "active" && <span className="text-ash">(not seen last run)</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <Pager name="models" page={modelPage} size={MODEL_PAGE} total={shown.length} onPage={setModelPage} />
      </Region>
    </div>
  );
}
