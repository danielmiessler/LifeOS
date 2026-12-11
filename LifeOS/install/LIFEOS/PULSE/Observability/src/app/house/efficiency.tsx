"use client";
// The House Efficiency tab (Pulse ISA F56): what the house draws now and from where, its always-on floor, and what the
// lights measured at each brightness and scene. Every number comes from /api/house/efficiency, which reads the home
// battery gateway and the energy skill's own test results; nothing here is estimated.
import { Gauge as GaugeIcon, Lightbulb, Zap, Cpu } from "lucide-react";
import { Panel, PanelHeader, StatTile, EmptyState } from "@/components/ui/chrome";
import { useApi } from "@/lib/api";
import { notSetUp, sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { SERIES } from "@/lib/halo-series";
import { kw, lightBars, liveSources, unmeasured, type Efficiency } from "@/lib/efficiency-view";

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "unknown";
}

export function EfficiencyPanel() {
  const { data, isPending } = useApi<Efficiency>("/api/house/efficiency", { refetchInterval: 30000 });
  if (isPending && !data) return <Panel><p className="text-[13px] text-pewter">Reading the house…</p></Panel>;
  if (!data || notSetUp(data)) return <EmptyState icon={Zap} title="Energy readings are not set up" hint={data?.reason ?? "The home battery gateway and the energy skill appear here once they are set up."} />;

  const live = data.live;
  const src = live ? liveSources(live) : null;
  const bars = data.lights ? lightBars(data.lights) : [];
  const brightest = bars[0];
  const missing = data.lights ? unmeasured(data.lights) : [];
  const parts = src ? [
    { key: "solar", label: "Solar", w: src.solarW, color: SERIES[2]! },
    { key: "battery", label: "Battery", w: src.batteryW, color: SERIES[4]! },
    { key: "grid", label: "Grid", w: src.gridW, color: SERIES[1]! },
  ] : [];
  const total = Math.max(1, parts.reduce((n, p) => n + p.w, 0));

  // Never set up: the shipped sample's readings draw under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(data);
  return (
    <div className="flex flex-col gap-6 min-w-0" data-efficiency>
      {sample && <div className="flex justify-end min-w-0"><SampleMark sample={sample} /></div>}
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3 min-w-0">
        <StatTile label="House drawing now" icon={Zap} value={live ? kw(live.loadW) : "–"} unit="kW" sub={live ? `Read ${when(live.at)}` : data.liveError ?? "No reading"} />
        <StatTile label="Always-on floor" icon={GaugeIcon} value={data.floorKw !== null ? data.floorKw.toFixed(2) : "–"} unit="kW" sub={data.floorMonth ? `Lowest steady draw, ${new Date(data.floorMonth + "-15").toLocaleString([], { month: "long", year: "numeric" })}` : "No month on record yet"} />
        <StatTile label="Every light at full white" icon={Lightbulb} value={brightest ? kw(brightest.watts) : "–"} unit="kW" sub={data.lights?.lightsMeasured ? `${data.lights.lightsMeasured} lights measured` : data.lights ? "Measured" : "Not measured yet"} />
      </div>

      {src && (
        <Panel as="section">
          <PanelHeader title="Where the power is coming from" icon={Zap} meta={live?.chargePct != null ? `Battery ${Math.round(live.chargePct)}%` : undefined} />
          <div className="flex h-3 rounded-full overflow-hidden min-w-0" role="img" aria-label={parts.map((p) => `${p.label} ${kw(p.w)} kW`).join(", ")}>
            {parts.filter((p) => p.w > 0).map((p) => <span key={p.key} style={{ width: (p.w / total) * 100 + "%", background: p.color }} />)}
          </div>
          <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 font-mono text-[13px] text-bone">
            {parts.map((p) => <span key={p.key} className="inline-flex items-center gap-2"><span aria-hidden className="w-2.5 h-2.5 rounded-sm" style={{ background: p.color }} />{p.label} {kw(p.w)} kW</span>)}
            {src.exportingW > 0 && <span className="text-pewter">Sending {kw(src.exportingW)} kW to the grid</span>}
            {src.chargingW > 0 && <span className="text-pewter">Charging the battery {kw(src.chargingW)} kW</span>}
          </div>
        </Panel>
      )}

      <Panel as="section">
        <PanelHeader title="What the lights draw" icon={Lightbulb} meta={data.lights ? `Measured ${when(data.lights.at)}` : undefined} />
        {data.lights && bars.length ? (
          <div className="flex flex-col gap-4 min-w-0">
            <ul className="flex flex-col gap-3 min-w-0">
              {bars.map((b, i) => (
                <li key={b.key} className="grid items-center gap-x-4 gap-y-1 min-w-0" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }} data-light-bar={b.key}>
                  <span className="text-[14px] font-semibold text-bone min-w-0 break-words">{b.label}</span>
                  <span className="font-mono text-[14px] text-halo tabular-nums">{b.belowNoise ? "≈ 0 W" : `${Math.round(b.watts)} W`}</span>
                  <span className="col-span-2 relative block h-[10px] rounded-full" style={{ background: "var(--lead)" }}>
                    <span className="absolute left-0 top-0 bottom-0 rounded-full" style={{ width: Math.max(1.5, b.pct) + "%", background: SERIES[i % SERIES.length]! }} />
                  </span>
                  <span className="col-span-2 font-mono text-[12px] text-pewter">
                    {i === 0 ? "The brightest state" : b.belowNoise ? "Too small to separate from the house's other loads" : `Saves ${Math.round(b.savedW)} W against full white, ${Math.round(100 - b.pct)}% less`}
                    {` · ${b.runs.length} clean run${b.runs.length === 1 ? "" : "s"}`}
                    {b.dropped > 0 && `, ${b.dropped} dropped because another load switched during it`}
                    {b.unsure && " · runs disagreed"}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-[13px] text-ash leading-snug">
              {data.lights.lightsMeasured !== null && data.lights.lightsTotal !== null ? `${data.lights.lightsMeasured} of ${data.lights.lightsTotal} lights answered and were measured. ` : ""}Each state is the house's whole draw with it on, minus the draw with every light off just before and after. A run is dropped when something else in the house switched during it.{missing.length > 0 && ` Not measured cleanly yet: ${missing.join(", ")}.`}
            </p>
          </div>
        ) : <EmptyState icon={Lightbulb} title="No lighting test yet" hint="Ask for a lighting load test and the measured draw of each brightness and scene shows here." />}
      </Panel>

      <Panel as="section">
        <PanelHeader title="Computers" icon={Cpu} />
        <p className="text-[13px] text-ash leading-snug">Computers are not metered one by one yet. The whole-house reading includes them; each one shows here once it is on a metering plug.</p>
      </Panel>
    </div>
  );
}
