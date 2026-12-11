"use client";

import { useCallback, useEffect, useState } from "react";
import { Home, Lightbulb, RefreshCw, Power, Thermometer, Camera, BedDouble, Bot, Zap } from "lucide-react";
import { PageShell, PageHeader, Panel, PanelHeader, Pill, EmptyState, TickRule, TabBar } from "@/components/ui/chrome";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { CameraTable, CameraWall } from "./camera-wall";
import { LightsRing } from "./lights-ring";
import { Vacuums, type VacuumRobot } from "./vacuums";
import { HouseGlance } from "./HouseViews";
import { Thermostats } from "./thermostats";
import { EfficiencyPanel } from "./efficiency";
import { BedPanel, type Bed } from "./bed";
import { bedSideView } from "@/lib/bed-state";
import type { ThReading } from "@/lib/thermostat-view";
import { houseTabFromHash, statusChips, type HouseTab } from "@/lib/house-status";
import { apiSend, useApi } from "@/lib/api";
import { sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";

// ── shapes (mirror LIFEOS/MEMORY/_HOUSE/latest.json) ──
interface Light { id: string; name: string; on: boolean; bri: number | null; reachable: boolean }
interface Room { id: string; name: string; type: string; anyOn: boolean; allOn: boolean; bri: number | null; lights: Light[] }
type Vacuum = VacuumRobot; // phase, battery, bin, phaseSince, lastSeen and last (Pulse ISA ISC-844)
interface House {
  fetchedAt: string;
  lights: { ok: boolean; configured?: boolean; reason?: string; roomCount?: number; lightCount?: number; anyOn?: boolean; rooms?: Room[]; error?: string };
  vacuums: { ok: boolean; configured?: boolean; reason?: string; count?: number; robots?: Vacuum[]; error?: string };
  bed?: Bed;
  climate?: { ok: boolean; configured?: boolean; reason?: string; error?: string; held?: boolean; readAt?: string; thermostats: (ThReading & { targetC: number | null })[] };
  cameras?: { ok: boolean; configured?: boolean; reason?: string; error?: string; devices: { id: string; name: string; connection: string; present: boolean }[] };
}

function freshness(iso: string | null): string {
  if (!iso) return "unknown";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

export default function HousePage() {
  const { data: house = null, isPending: loading, refetch } = useApi<House>("/api/house", { refetchInterval: 15000 });
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState<string | null>(null);
  // The open tab lives in the hash, so /house#vacuums opens on it and /home-security's #cameras still lands (ISC-848).
  const [tab, setTab] = useState<HouseTab>("cameras");
  useEffect(() => {
    const apply = () => setTab(houseTabFromHash(window.location.hash));
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, []);
  const changeTab = useCallback((next: HouseTab) => {
    setTab(next);
    window.history.replaceState(null, "", `#${next}`);
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000); // not-data: clock tick for relative ages
    return () => clearInterval(t);
  }, []);

  // Act, then refetch so the UI reconfirms from the device's own reported state.
  const act = useCallback(
    async (device: string, target: string, action: string, value?: number) => {
      const key = `${device}:${target}:${action}`;
      setPending(key);
      try {
        try {
          await apiSend("/api/house/action", "POST", { device, target, action, value });
        } catch {
          /* as before: a failed action still refetches the device's reported state */
        }
        await refetch();
      } finally {
        setPending(null);
      }
    },
    [refetch],
  );

  if (loading && !house) {
    return (
      <PageShell>
        <PageHeader title="House" icon={Home} subtitle="Loading home devices…" />
      </PageShell>
    );
  }

  // Fresh install: /api/house answers { ok: false, configured: false } until the house poller has primed the cache.
  if (!house?.lights || !house?.vacuums) {
    return (
      <PageShell>
        <PageHeader title="House" icon={Home} subtitle="No home devices configured yet" />
        <EmptyStateGuide
          section="House"
          description="Lights, vacuums, thermostats, cameras and the bed appear here once a home integration that names your bridges and devices is set up and the house poller has read them."
          hideInterview
          daPromptExample="help me set up my home devices"
        />
      </PageShell>
    );
  }

  const rooms = house?.lights.rooms ?? [];
  const vacuums = house?.vacuums.robots ?? [];
  const lightsOn = rooms.reduce((n, r) => n + r.lights.filter((l) => l.on).length, 0);
  const cleaning = vacuums.filter((v) => v.cleaning && !v.stale).length;
  const awayVacuums = vacuums.filter((v) => !v.reachable).length;
  const vacuumHint = [cleaning ? `${cleaning} cleaning` : null, awayVacuums ? `${awayVacuums} away` : null].filter(Boolean).join(" · ");
  const bed = house?.bed?.ok ? house.bed : null;
  const bedSides = bed?.sides ?? [];
  const bedLead = bedSides.find((s) => s.on) ?? bedSides[0];
  // No home device ever read: the page draws the shipped sample house under its mark (Pulse ISA F67, ISC-1325). The
  // sample is drawn against one anchor per page load, so its readings never expire: there is no device to go quiet.
  const sample = sampleOf(house);
  const readingsFresh = !!house && (!!sample || (Number.isFinite(Date.parse(house.fetchedAt)) && now - Date.parse(house.fetchedAt) < 180000));

  return (
    <PageShell>
      <PageHeader
        title="House"
        icon={Home}
        subtitle={`${lightsOn} lights on · ${vacuums.length} vacuum${vacuums.length === 1 ? "" : "s"}${cleaning ? ` · ${cleaning} cleaning` : ""}${awayVacuums ? ` · ${awayVacuums} out of reach` : ""}`}
        actions={
          <>
          {sample && <SampleMark sample={sample} />}
          <button
            onClick={() => void refetch()}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md border border-[color:var(--line-2)] text-[13px] font-semibold text-bone hover:text-halo hover:border-[color:var(--line-3)] transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" /> <span className="font-mono text-[12.5px]">{house ? `cached ${freshness(house.fetchedAt)}` : "refresh"}</span>
          </button>
          </>
        }
      />

      {/* ── At a glance: one drawn card per system, above the tabs; a card opens its tab (ISC-849, ISC-1090) ── */}
      <HouseGlance house={house} chips={statusChips(house ?? {}, now, readingsFresh)} now={now} fresh={readingsFresh} active={tab} onPick={changeTab} />

      {/* ── Tabs: Cameras first and default; the hash names the tab (ISC-848) ── */}
      <TabBar
        tabs={[
          { id: "cameras", label: "Cameras", icon: Camera },
          { id: "thermostats", label: "Thermostats", icon: Thermometer, hint: house?.climate?.ok && readingsFresh ? `${house.climate.thermostats.length}` : "not connected" },
          ...(house?.bed?.configured === false ? [] : [{ id: "bed" as const, label: "Bed", icon: BedDouble, hint: house?.bed?.ok ? (bedLead ? bedSideView(bedLead, house.bed, now).word.toLowerCase() : "off") : "not connected" }]),
          { id: "vacuums", label: "Vacuums", icon: Bot, hint: vacuumHint || undefined },
          { id: "lights", label: "Lights", icon: Lightbulb, hint: house?.lights.ok ? `${lightsOn} on` : undefined },
          { id: "efficiency", label: "Efficiency", icon: Zap },
        ]}
        active={tab}
        onChange={changeTab}
      />

      {tab === "cameras" && (
        <>
          {/* ── Cameras: one grid, the feed, then the detections gallery (ISC-699, ISC-708, ISC-709) ── */}
          <CameraWall />

          <details className="group" data-camera-details>
            <summary className="text-[13px] font-semibold text-ash hover:text-halo cursor-pointer">Camera details: models, recording rates and network presence</summary>
            <section className="mt-4 flex flex-col gap-8" aria-label="Camera details">
              <div>
                <PanelHeader title="Recorder view" icon={Camera} />
                <CameraTable />
              </div>
              <div>
                <PanelHeader title="Network inventory" icon={Camera} />
                <p className="text-[13px] text-pewter mb-3">Router names and network presence, separate from the recorder's view above.</p>
                {!house?.cameras?.ok && <p role="status" className={`text-[13px] mb-3 ${house?.cameras?.configured === false ? "text-pewter" : "text-warn"}`}>{house?.cameras?.configured === false ? house.cameras.reason ?? "Network camera presence is not set up." : house?.cameras?.error ?? "Waiting for camera discovery"}</p>}
                <div className="grid gap-x-10" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
                  {(house?.cameras?.devices ?? []).map(c => (
                    <div key={c.id} className="py-2.5 border-b border-[color:var(--line-1)] flex flex-col gap-1 min-w-0">
                      <div className="text-[14.5px] font-semibold text-bone break-words">{c.name}</div>
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-mono text-[12px] text-pewter capitalize">{c.connection}</span>
                        <Pill dim={!house?.cameras?.ok || !readingsFresh ? "neutral" : c.present ? "blue" : "warn"}>{!readingsFresh ? "Reading expired" : !house?.cameras?.ok ? "Status unavailable" : c.present ? "On network" : "Not on network"}</Pill>
                      </div>
                    </div>
                  ))}
                </div>
                {house?.cameras?.ok && !house.cameras.devices.length && <EmptyState icon={Camera} title="No cameras discovered" hint="No camera or doorbell names were reported by the router." />}
              </div>
            </section>
          </details>
        </>
      )}

      {tab === "vacuums" && (
        <>
          {/* ── Vacuums: what each robot is doing now, its own tab (ISC-845) ── */}
          <Vacuums ok={!!house?.vacuums.ok} robots={vacuums} error={house?.vacuums.error} reason={house?.vacuums.configured === false ? house.vacuums.reason ?? "No vacuum is set up." : undefined} now={now} refetch={refetch} />
        </>
      )}

      {tab === "lights" && (
        <>
          {/* ── Lights: the ring is the page's answer ── */}
          <Panel as="section">
            <PanelHeader
              title="Lights"
              icon={Lightbulb}
              meta={house?.lights.ok ? `${lightsOn} on across ${rooms.length} rooms` : undefined}
            />
            {house?.lights.ok ? (
              <div className="grid gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,620px)_minmax(0,1fr)] items-start">
                <div className="min-w-0 mx-auto w-full max-w-[620px] xl:sticky xl:top-6">
                  <div className="hidden sm:block"><LightsRing rooms={rooms} labels /></div>
                  <div className="sm:hidden mx-auto max-w-[360px]"><LightsRing rooms={rooms} labels={false} /></div>
                </div>
                <div className="min-w-0">
                  <TickRule
                    total={rooms.length}
                    lit={rooms.filter((r) => r.anyOn).length}
                    label={`${rooms.filter((r) => r.anyOn).length} of ${rooms.length} rooms lit`}
                  />
                  <ul className="grid gap-x-10 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                    {rooms.map((room) => {
                      const on = room.lights.filter((l) => l.on).length;
                      const busy = pending?.startsWith(`light:${room.name}`);
                      return (
                        <li key={room.id} className="py-2 border-b border-[color:var(--line-1)] min-w-0">
                          <div className="grid items-center gap-x-2.5 min-w-0" style={{ gridTemplateColumns: "10px 64px minmax(0,1fr) auto" }}>
                            <span aria-hidden className="block w-[3px] rounded-[1px]" style={room.anyOn ? { height: 14, background: "var(--halo)", boxShadow: "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" } : { height: 7, background: "var(--slate)" }} />
                            <span className={`font-mono text-[12px] ${room.anyOn ? "text-halo" : "text-ash"}`}>{on}/{room.lights.length} on</span>
                            <span className={`truncate ${room.anyOn ? "text-[15px] font-bold text-halo" : "text-[14px] font-medium text-ash"}`}>
                              {room.name}
                            </span>
                            <button
                              onClick={() => act("light", room.name, room.anyOn ? "off" : "on")}
                              disabled={busy || room.lights.length === 0}
                              className={`shrink-0 w-8 h-8 rounded-md inline-flex items-center justify-center border transition-colors disabled:opacity-40 ${room.anyOn ? "text-halo border-[color:var(--line-3)] hover:border-[color:var(--halo)]" : "text-pewter border-[color:var(--line-1)] hover:text-halo hover:border-[color:var(--line-3)]"}`}
                              title={room.anyOn ? "Turn off" : "Turn on"}
                            >
                              <Power className="w-4 h-4" />
                            </button>
                          </div>
                          {room.anyOn && (
                            <input
                              type="range"
                              min={0}
                              max={100}
                              defaultValue={room.bri !== null ? Math.round((room.bri / 254) * 100) : 100}
                              disabled={busy}
                              onMouseUp={(e) => act("light", room.name, "bri", Number((e.target as HTMLInputElement).value))}
                              onTouchEnd={(e) => act("light", room.name, "bri", Number((e.target as HTMLInputElement).value))}
                              className="mt-1.5 w-full h-1 accent-[color:var(--halo)]"
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            ) : (
              house?.lights.configured === false
                ? <EmptyState icon={Lightbulb} title="No lights set up" hint={house.lights.reason} />
                : <EmptyState icon={Lightbulb} title="Lights unreachable" hint={house?.lights.error} />
            )}
          </Panel>
        </>
      )}

      {tab === "thermostats" && (
        <Thermostats ok={!!house?.climate?.ok} fresh={readingsFresh} thermostats={(house?.climate?.thermostats ?? []) as ThReading[]} error={house?.climate?.error ?? house?.climate?.reason} now={now} refetch={refetch} heldSince={house?.climate?.held ? house.climate.readAt : undefined} />
      )}

      {tab === "efficiency" && <EfficiencyPanel />}

      {tab === "bed" && <BedPanel bed={house?.bed} pending={pending} act={act} freshness={freshness} />}
    </PageShell>
  );
}
