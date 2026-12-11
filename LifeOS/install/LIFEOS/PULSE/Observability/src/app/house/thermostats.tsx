"use client";

import { useEffect, useRef, useState } from "react";
import { Thermometer, Droplets, Minus, Plus, Loader2, Check, X, Clock, Power, Flame, Snowflake, Repeat } from "lucide-react";
import { Panel, PanelHeader, EmptyState } from "@/components/ui/chrome";
import { apiSend } from "@/lib/api";
import { MODES, changeProven, stepTarget, stepperValue, thermostatTone, type ThMode, type ThReading } from "@/lib/thermostat-view";
import { plainCommandError } from "@/lib/vacuum-state";

const MODE_ICON = { off: Power, heat: Flame, cool: Snowflake, auto: Repeat } as const;

interface Change { mode?: ThMode; targetC?: number }
interface Sent { change: Change; label: string; stage: "sending" | "sent" | "failed"; at: number; reason?: string }

/** One thermostat: what it reads now, its mode and target, and what happened to the last change (Pulse ISA ISC-851). */
function ThermostatCard({ t, now, sent, send }: { t: ThReading; now: number; sent?: Sent; send: (change: Change, label: string) => void }) {
  const tone = thermostatTone(t);
  const value = stepperValue(t);
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const shown = draft ?? value;
  const busy = sent?.stage === "sending";
  // Taps settle for a moment before one change goes out, so five taps send one command.
  const nudge = (delta: number) => {
    if (shown === null) return;
    const next = stepTarget(shown, delta, t);
    setDraft(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { send({ targetC: next }, `Set ${next} °C`); setDraft(null); }, 1100);
  };
  const proven = sent?.stage === "sent" && changeProven(sent.change, t);
  const showStatus = !!sent && (busy || now - sent.at < 150_000);
  let status: { Icon: typeof Check; color: string; text: string } | null = null;
  if (sent && showStatus) {
    if (sent.stage === "sending") status = { Icon: Loader2, color: "var(--series-2)", text: `Sending "${sent.label}" to ${t.name}…` };
    else if (sent.stage === "failed") status = { Icon: X, color: "var(--flare)", text: `"${sent.label}" didn't reach ${t.name}: ${sent.reason}` };
    else if (proven) status = { Icon: Check, color: "var(--series-3)", text: `${t.name} confirmed: ${sent.label.replace(/^Set /, "").toLowerCase()}` };
    else if (now - sent.at > 90_000) status = { Icon: Clock, color: "var(--warn)", text: `Sent "${sent.label}", but ${t.name} hasn't shown it yet` };
    else status = { Icon: Clock, color: "var(--series-2)", text: `Sent "${sent.label}". Waiting for ${t.name} to show it…` };
  }
  return (
    <article data-thermostat={t.id} data-thermostat-mode={t.mode ?? ""} className="relative min-w-0 rounded-xl border p-5 flex flex-col gap-5 overflow-hidden"
      style={{ borderColor: `color-mix(in srgb, ${tone.color} ${tone.live ? 45 : 22}%, var(--line-1))`, background: `linear-gradient(140deg, color-mix(in srgb, ${tone.color} ${tone.live ? 12 : 5}%, transparent), transparent 70%)` }}>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0">
          <div className="text-[12px] font-semibold uppercase tracking-[0.12em] text-pewter">{t.name}</div>
          <div className="flex items-baseline gap-1 mt-1">
            <span className="text-[56px] leading-none font-light text-halo tabular-nums">{t.currentC === null ? "—" : t.currentC.toFixed(1)}</span>
            <span className="text-[18px] text-ash">°C</span>
          </div>
          <div className="flex items-center gap-3 mt-2 text-[13.5px] font-semibold flex-wrap">
            <span className="inline-flex items-center gap-1.5" style={{ color: tone.color }}>
              <span aria-hidden className={`w-2.5 h-2.5 rounded-full ${tone.live ? "animate-pulse motion-reduce:animate-none" : ""}`} style={{ background: tone.color, boxShadow: tone.live ? `0 0 8px ${tone.color}` : undefined }} />
              {tone.word}
            </span>
            {typeof t.humidity === "number" && <span className="inline-flex items-center gap-1 text-ash"><Droplets className="w-3.5 h-3.5" /> {Math.round(t.humidity)}%</span>}
          </div>
        </div>
        <div className="flex flex-col items-center gap-1.5" aria-label="Target temperature">
          <div className="text-[11.5px] font-semibold uppercase tracking-[0.12em] text-pewter">{t.mode === "auto" ? "Band middle" : "Target"}</div>
          <div className="flex items-center gap-2">
            <button type="button" aria-label="Lower the target" onClick={() => nudge(-0.5)} disabled={shown === null || busy}
              className="w-10 h-10 rounded-full border border-[color:var(--line-2)] inline-flex items-center justify-center text-bone hover:text-halo hover:border-[color:var(--line-3)] disabled:opacity-30 disabled:cursor-not-allowed">
              <Minus className="w-4 h-4" />
            </button>
            <span className="min-w-[88px] text-center text-[30px] font-semibold tabular-nums" style={{ color: shown === null ? "var(--pewter)" : tone.color }}>
              {shown === null ? "—" : `${shown.toFixed(1)}°`}
            </span>
            <button type="button" aria-label="Raise the target" onClick={() => nudge(0.5)} disabled={shown === null || busy}
              className="w-10 h-10 rounded-full border border-[color:var(--line-2)] inline-flex items-center justify-center text-bone hover:text-halo hover:border-[color:var(--line-3)] disabled:opacity-30 disabled:cursor-not-allowed">
              <Plus className="w-4 h-4" />
            </button>
          </div>
          <div className="text-[12px] text-pewter h-4">{t.mode === "off" ? "Pick a mode to set a target" : t.mode === "auto" && typeof t.heatC === "number" ? `Heats below ${t.heatC}°, cools above ${t.coolC}°` : draft !== null ? "Sending in a moment…" : ""}</div>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label="Mode">
        {MODES.map(({ mode, label }) => {
          const Icon = MODE_ICON[mode];
          const active = t.mode === mode;
          const pressing = busy && sent?.change.mode === mode;
          const c = mode === "cool" ? "var(--series-2)" : mode === "heat" ? "var(--series-4)" : mode === "auto" ? "var(--halo)" : "var(--ash)";
          return (
            <button key={mode} type="button" role="radio" aria-checked={active} data-thermostat-set-mode={mode}
              disabled={busy || t.online === false} onClick={() => !active && send({ mode }, label)}
              className={`h-11 rounded-lg border inline-flex items-center justify-center gap-2 text-[14px] font-semibold transition-colors disabled:cursor-not-allowed ${active ? "" : "text-bone hover:text-halo"}`}
              style={active ? { background: c, borderColor: c, color: "var(--ground)", boxShadow: `0 0 14px color-mix(in srgb, ${c} 35%, transparent)` } : { borderColor: "var(--line-2)", background: "color-mix(in srgb, var(--bone) 4%, transparent)" }}>
              {pressing ? <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" /> : <Icon className="w-4 h-4" />}
              {label}
            </button>
          );
        })}
      </div>
      {status && (
        <div role="status" aria-live="polite" data-thermostat-status={sent!.stage} className="flex items-center gap-2 rounded-lg px-3 py-2 text-[13px] font-semibold"
          style={{ color: status.color, background: `color-mix(in srgb, ${status.color} 10%, transparent)`, border: `1px solid color-mix(in srgb, ${status.color} 30%, transparent)` }}>
          <status.Icon className={`w-4 h-4 shrink-0 ${status.Icon === Loader2 ? "animate-spin motion-reduce:animate-none" : ""}`} />
          <span className="min-w-0">{status.text}</span>
        </div>
      )}
    </article>
  );
}

export function Thermostats({ ok, fresh, thermostats, error, now, refetch, heldSince }: {
  ok: boolean; fresh: boolean; thermostats: ThReading[]; error?: string; now: number; refetch: () => Promise<unknown>;
  /** Set when the poller is showing the last good reading because the latest read did not answer (ISC-1150). */
  heldSince?: string;
}) {
  const [sent, setSent] = useState<Record<string, Sent>>({});
  const [clock, setClock] = useState(0);
  const send = async (t: ThReading, change: Change, label: string) => {
    setSent((s) => ({ ...s, [t.id]: { change, label, stage: "sending", at: Date.now() } }));
    let failed: string | null = null;
    try {
      await apiSend("/api/house/action", "POST", { device: "thermostat", target: t.id, action: change.mode ? "mode" : "temp", value: change.mode ?? change.targetC });
    } catch (e) { failed = plainCommandError(e); }
    setSent((s) => ({ ...s, [t.id]: failed ? { change, label, stage: "failed", at: Date.now(), reason: failed } : { change, label, stage: "sent", at: Date.now() } }));
    setClock(Date.now());
    for (const wait of [4_000, 19_000, 44_000]) setTimeout(() => { void refetch().then(() => setClock(Date.now())); }, wait);
    void refetch();
  };
  const tick = Math.max(now, clock);
  const live = thermostats.filter((t) => thermostatTone(t).live).length;
  const heldMin = heldSince && Number.isFinite(Date.parse(heldSince)) ? Math.max(1, Math.round((tick - Date.parse(heldSince)) / 60_000)) : null;
  return (
    <Panel as="section">
      <PanelHeader title="Thermostats" icon={Thermometer} meta={ok && fresh ? (heldMin !== null ? `Last read ${heldMin} min ago` : live ? `${live} running` : "None running") : undefined} />
      {ok && fresh && thermostats.length ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {thermostats.map((t) => <ThermostatCard key={t.id} t={t} now={tick} sent={sent[t.id]} send={(c, l) => void send(t, c, l)} />)}
        </div>
      ) : (
        <EmptyState icon={Thermometer} title="Thermostats not connected" hint={!fresh ? "House readings are out of date. Waiting for an update." : error ?? "No thermostat readings yet."} />
      )}
    </Panel>
  );
}
