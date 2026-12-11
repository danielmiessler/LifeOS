"use client";
// The drawn parts of /air (Pulse ISA F44, ISC-994): the air now on one AQI dial with every monitor on it, every reading
// against its healthy band, each monitor as its own card, and when each one last reported. Each view takes its data as
// props so tests/glow-air.test.tsx renders them without a server. Colours are theme variables only (HALO-13): the
// series palette for monitors, the good, warning and alarm tones for bands.
import type { ReactNode } from "react";
import { Cloud, Droplets, Home, MapPin, Sparkles, Thermometer, Trees, Wind } from "lucide-react";
import { Capsule, MiniTiles, QuietState, Region, Swatch, BAD, GOOD, QUIET, WARN, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime } from "@/lib/time";

export interface AirMonitor {
  id: number; name: string;
  pm25: number | null; co2: number | null; temp: number | null; rh: number | null; tvoc: number | null; nox: number | null;
  aqi: number | null; aqiLabel: string | null; timestamp: string; type: string | null;
}
export interface OfflineMonitor { id: number; name: string; type: string | null; lastSeen: string | null }

/** A monitor's colour: its place in the page's order, through the series palette. */
export const monitorColor = (i: number) => SERIES[(i + 1) % SERIES.length]!;

// ── AQI: the US EPA bands ──
export const AQI_BANDS = [
  { range: "0–50", name: "Good", lo: 0, hi: 50, color: GOOD },
  { range: "51–100", name: "Moderate", lo: 50, hi: 100, color: SERIES[3]! },
  { range: "101–150", name: "Unhealthy for sensitive groups", lo: 100, hi: 150, color: WARN },
  { range: "151–200", name: "Unhealthy", lo: 150, hi: 200, color: tint(BAD, 75) },
  { range: "201–300", name: "Very unhealthy", lo: 200, hi: 300, color: tint(BAD, 90) },
  { range: "300+", name: "Hazardous", lo: 300, hi: 400, color: BAD },
] as const;

/** The tone a reading takes from the AQI band it sits in. Pure. */
export function aqiTone(aqi: number | null): string {
  if (aqi === null) return QUIET;
  return (AQI_BANDS.find((b) => aqi <= b.hi) ?? AQI_BANDS[AQI_BANDS.length - 1]).color;
}

// ── Healthy bands for each reading ──
export interface Zone { to: number; words: string; tone: "good" | "fair" | "high" | "poor" }
export interface Scale { key: keyof Pick<AirMonitor, "pm25" | "co2" | "tvoc" | "nox" | "rh" | "temp">; label: string; unit: string; min: number; max: number; zones: Zone[]; digits: number; note: string }
/**
 * Where each reading counts as healthy. PM2.5 follows the EPA AQI breakpoints, CO₂ the page's own key, humidity and
 * temperature the usual indoor comfort ranges, and the two AirGradient indexes their sensor's scale, where 100 (VOC)
 * and 1 (NOx) are the room's own usual level.
 */
export const SCALES: Scale[] = [
  { key: "pm25", label: "PM 2.5", unit: "µg/m³", min: 0, max: 60, digits: 1, note: "fine particles", zones: [{ to: 12, words: "good", tone: "good" }, { to: 35.4, words: "moderate", tone: "fair" }, { to: 60, words: "unhealthy", tone: "poor" }] },
  { key: "co2", label: "CO₂", unit: "ppm", min: 400, max: 2400, digits: 0, note: "fresh under 800", zones: [{ to: 800, words: "fresh", tone: "good" }, { to: 1200, words: "elevated", tone: "fair" }, { to: 2000, words: "stuffy", tone: "high" }, { to: 2400, words: "poor", tone: "poor" }] },
  { key: "tvoc", label: "TVOC", unit: "index", min: 0, max: 500, digits: 0, note: "100 is the usual level", zones: [{ to: 150, words: "near usual", tone: "good" }, { to: 250, words: "above usual", tone: "fair" }, { to: 500, words: "well above usual", tone: "poor" }] },
  { key: "nox", label: "NOx", unit: "index", min: 0, max: 250, digits: 0, note: "1 is the usual level", zones: [{ to: 20, words: "usual", tone: "good" }, { to: 150, words: "raised", tone: "fair" }, { to: 250, words: "high", tone: "poor" }] },
  { key: "rh", label: "Humidity", unit: "%", min: 0, max: 100, digits: 0, note: "comfortable 30–60", zones: [{ to: 20, words: "very dry", tone: "poor" }, { to: 30, words: "dry", tone: "fair" }, { to: 60, words: "comfortable", tone: "good" }, { to: 70, words: "damp", tone: "fair" }, { to: 100, words: "very damp", tone: "poor" }] },
  { key: "temp", label: "Temperature", unit: "°C", min: 0, max: 35, digits: 1, note: "comfortable 18–24", zones: [{ to: 16, words: "cold", tone: "fair" }, { to: 18, words: "cool", tone: "fair" }, { to: 24, words: "comfortable", tone: "good" }, { to: 27, words: "warm", tone: "fair" }, { to: 35, words: "hot", tone: "poor" }] },
];
/** Healthy, worth watching, high, unhealthy: the series green, the series amber the AQI's Moderate band uses, the warning
 * orange, the alarm tone. "high" keeps a band that is worse than "fair" from reading as the same yellow (CO₂ stuffy). */
const TONE = { good: GOOD, fair: SERIES[3]!, high: WARN, poor: BAD } as const;

/** The zone a value falls in on a scale (values past either end take the end zone). Pure. */
export function zoneOf(s: Scale, v: number | null): Zone | null {
  if (v === null || !Number.isFinite(v)) return null;
  return s.zones.find((z) => v <= z.to) ?? s.zones[s.zones.length - 1]!;
}
/** A value's place along a scale, 0 to 1, clamped. Pure. */
export function placeOn(s: Scale, v: number): number {
  return Math.max(0, Math.min(1, (v - s.min) / Math.max(1e-9, s.max - s.min)));
}
/** A reading in words: its value, unit and the zone it sits in. Pure. */
export function readingWords(s: Scale, v: number | null): string {
  if (v === null) return "no reading";
  const z = zoneOf(s, v)!;
  return v.toFixed(s.digits) + " " + s.unit + " · " + z.words;
}

/** How long ago, in plain words. Pure. */
export function agoWords(ms: number): string {
  if (!Number.isFinite(ms)) return "unknown";
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 2) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.floor(m / 60);
  if (h < 48) return h + " h " + (m % 60) + " min ago";
  return Math.round(h / 24) + " days ago";
}

/** Indoor against outdoor for one reading: the mean of each side, or null when a side has none. Pure. */
export function insideOutside(ms: readonly AirMonitor[], key: Scale["key"]): { inside: number | null; outside: number | null } {
  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const val = (m: AirMonitor) => m[key];
  return {
    inside: mean(ms.filter((m) => m.type !== "outdoor").map(val).filter((v): v is number => v !== null)),
    outside: mean(ms.filter((m) => m.type === "outdoor").map(val).filter((v): v is number => v !== null)),
  };
}

/** A no-break space, so a value never parts from its unit. */
const NBSP = String.fromCharCode(160);

const iconFor = (type: string | null) => (type === "outdoor" ? Trees : type === "indoor" ? Home : MapPin);

/** Marks that would overlap (closer than a marker's width) spread side by side, each run of them centred on where its
 * readings sit, so two monitors reading the same or near values all show. Returns each mark with its sideways shift in
 * px, for a track about trackPx wide. Pure. */
export function spreadMarks<T extends { v: number }>(s: Scale, marks: readonly T[], trackPx = 400, markPx = 14): Array<{ m: T; shift: number }> {
  const gap = markPx + 2;
  const sorted = marks.map((m, i) => ({ m, i, at: placeOn(s, m.v) * trackPx })).sort((a, b) => a.at - b.at || a.i - b.i);
  const runs: Array<typeof sorted> = [];
  for (const x of sorted) {
    const run = runs[runs.length - 1];
    const lastPlaced = run ? run[0]!.at + (run.length - 1) * gap : -Infinity;
    if (run && x.at - lastPlaced < gap) run.push(x); else runs.push([x]);
  }
  const out: Array<{ m: T; shift: number; i: number }> = [];
  for (const run of runs) {
    const centre = run.reduce((t, x) => t + x.at, 0) / run.length;
    run.forEach((x, k) => out.push({ m: x.m, i: x.i, shift: centre + (k - (run.length - 1) / 2) * gap - x.at }));
  }
  return out.sort((a, b) => a.i - b.i).map(({ m, shift }) => ({ m, shift }));
}

/** The band track of one scale: its zones in their tones, faint, and a marker per monitor in the monitor's colour. */
function BandTrack({ s, marks, height = 12 }: { s: Scale; marks: Array<{ key: string; v: number; color: string; title: string }>; height?: number }) {
  let from = s.min;
  return (
    <div className="relative w-full" style={{ height: height + 10 }}>
      <div className="absolute left-0 right-0 flex rounded-full overflow-hidden gap-[2px]" style={{ top: 5, height }}>
        {s.zones.map((z) => {
          const w = ((Math.min(z.to, s.max) - from) / (s.max - s.min)) * 100;
          from = z.to;
          return <span key={z.to} title={z.words} style={{ width: w + "%", background: tint(TONE[z.tone], z.tone === "good" ? 34 : 24) }} />;
        })}
      </div>
      {spreadMarks(s, marks).map(({ m, shift }) => (
        <span key={m.key} title={m.title} className="absolute top-0 rounded-full"
          style={{ left: "calc(" + placeOn(s, m.v) * 100 + "% - 7px + " + shift + "px)", width: 14, height: height + 10, background: m.color, boxShadow: "0 0 0 2px var(--abyss)" }} />
      ))}
    </div>
  );
}

/** The air now: one AQI dial with every monitor on it, the headline, and the counts behind it. */
export function AirNow({ monitors, offline, worstAqi, worstLabel, cachedAgo }: { monitors: AirMonitor[]; offline: OfflineMonitor[]; worstAqi: number | null; worstLabel: string | null; cachedAgo: string }) {
  const tone = aqiTone(worstAqi);
  const C = 130, R = 104, W = 260, H = 150;
  const ang = (aqi: number) => Math.PI + (Math.min(aqi, 400) / 400) * Math.PI; // left (0) to right (400)
  const pt = (a: number, r: number) => [C + r * Math.cos(a), 136 + r * Math.sin(a)] as const;
  const arc = (lo: number, hi: number) => {
    const [x0, y0] = pt(ang(lo) + 0.012, R), [x1, y1] = pt(ang(hi) - 0.012, R);
    return "M" + x0.toFixed(1) + " " + y0.toFixed(1) + "A" + R + " " + R + " 0 0 1 " + x1.toFixed(1) + " " + y1.toFixed(1);
  };
  const inOut = insideOutside(monitors, "temp");
  const humid = insideOutside(monitors, "rh");
  return (
    <Region name="air-now" accent={tone} icon={<Wind size={16} />} title="The air now" meta={"cached " + cachedAgo}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)] items-center min-w-0">
        <figure data-aqi-dial className="m-0 relative mx-auto w-full max-w-[300px]" role="img"
          aria-label={"Worst AQI " + (worstAqi ?? "unknown") + (worstLabel ? ", " + worstLabel : "") + "; " + monitors.map((m) => m.name + " " + (m.aqi ?? "no reading")).join(", ")}>
          <svg viewBox={"0 0 " + W + " " + H} className="block w-full" aria-hidden>
            {AQI_BANDS.map((b) => <path key={b.range} d={arc(b.lo, b.hi)} fill="none" stroke={b.color} strokeWidth={18} strokeOpacity={worstAqi !== null && worstAqi > b.lo && worstAqi <= b.hi ? 1 : 0.55} />)}
            {monitors.map((m, i) => {
              if (m.aqi === null) return null;
              const [x, y] = pt(ang(m.aqi), R - 26 - i * 9);
              return <circle key={m.id} cx={x} cy={y} r={5.5} fill={monitorColor(i)} stroke="var(--abyss)" strokeWidth={2}><title>{m.name + ": AQI " + m.aqi}</title></circle>;
            })}
            {worstAqi !== null && (() => { const [x, y] = pt(ang(worstAqi), R + 13); const [x2, y2] = pt(ang(worstAqi), R - 13); return <line x1={x} y1={y} x2={x2} y2={y2} stroke="var(--halo)" strokeWidth={3} strokeLinecap="round" />; })()}
          </svg>
          <div className="absolute left-0 right-0 text-center pointer-events-none" style={{ bottom: "6%" }}>
            <div className="font-sans font-light text-[46px] leading-none tabular-nums" style={{ color: tone }}>{worstAqi ?? "–"}</div>
            <div className="mt-1 text-[12.5px] font-semibold text-pewter">worst AQI{worstLabel ? " · " + worstLabel : ""}</div>
          </div>
        </figure>
        <div className="flex flex-col gap-4 min-w-0">
          <p className="leading-snug text-halo font-light m-0" style={{ fontSize: "clamp(22px, 2.3vw, 30px)" }}>
            Worst AQI across <span className="font-mono">{monitors.length}</span> monitor{monitors.length === 1 ? "" : "s"}:{" "}
            <span className="font-mono tabular-nums font-normal" style={{ color: tone }}>{worstAqi ?? "—"}</span>
            {worstLabel && <span className="ml-2 font-semibold" style={{ color: tone, fontSize: "0.7em" }}>({worstLabel})</span>}
          </p>
          <p className="m-0 text-[14px] font-medium text-ash">Live from AirGradient · refreshed by the Pulse poller</p>
          <ul className="flex flex-wrap gap-x-5 gap-y-2 min-w-0">
            {monitors.map((m, i) => (
              <li key={m.id} className="inline-flex items-center gap-2 text-[13px] whitespace-nowrap">
                <Swatch color={monitorColor(i)} round /><span className="text-bone font-semibold">{m.name}</span>
                <span className="font-mono" style={{ color: aqiTone(m.aqi) }}>AQI {m.aqi ?? "—"}</span>
              </li>
            ))}
          </ul>
          {/* two across on a phone, so a temperature and its unit stay on one line; four across from sm */}
          <div className="max-sm:[&>div]:!grid-cols-2">
            <MiniTiles name="air-counts" tiles={[
              { k: "Reporting", v: String(monitors.length), c: GOOD, title: "Monitors heard from in the last hour" },
              { k: "Offline", v: String(offline.length), c: offline.length ? WARN : QUIET, title: "Monitors not heard from in the last hour" },
              { k: "Inside", v: inOut.inside !== null ? inOut.inside.toFixed(1) + NBSP + "°C" : "—", c: SERIES[4]!, title: humid.inside !== null ? "Humidity inside " + Math.round(humid.inside) + "%" : undefined },
              { k: "Outside", v: inOut.outside !== null ? inOut.outside.toFixed(1) + NBSP + "°C" : "—", c: SERIES[5]!, title: humid.outside !== null ? "Humidity outside " + Math.round(humid.outside) + "%" : undefined },
            ]} />
          </div>
        </div>
      </div>
    </Region>
  );
}

/** Every reading against its healthy band, every monitor a marker on it. */
export function HealthyBands({ monitors }: { monitors: AirMonitor[] }) {
  return (
    <Region name="air-bands" accent={SERIES[2]!} icon={<Sparkles size={16} />} title="Against healthy bands" meta={monitors.length + " monitors on each band"}>
      <div className="flex flex-col gap-3.5 min-w-0">
        {SCALES.map((s) => {
          const marks = monitors.map((m, i) => ({ m, i, v: m[s.key] })).filter((x): x is { m: AirMonitor; i: number; v: number } => x.v !== null)
            .map(({ m, i, v }) => ({ key: String(m.id), v, color: monitorColor(i), title: m.name + ": " + readingWords(s, v) }));
          return (
            <div key={s.key} data-band={s.key} className="grid grid-cols-1 sm:grid-cols-[132px_minmax(0,1fr)] gap-x-4 gap-y-1 items-center min-w-0">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-bone">{s.label}</div>
                <div className="text-[12px] text-pewter leading-tight">{s.unit} · {s.note}</div>
              </div>
              <div className="min-w-0">
                {marks.length ? <BandTrack s={s} marks={marks} /> : <span className="text-[13px] text-pewter">No monitor reports this</span>}
                <div className="flex justify-between text-[12px] font-mono text-pewter mt-0.5"><span>{s.min}</span><span>{s.max}+</span></div>
              </div>
            </div>
          );
        })}
        <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] min-w-0 pt-1 border-t border-[color:var(--line-1)]">
          {(["good", "fair", "high", "poor"] as const).map((t) => <li key={t} className="inline-flex items-center gap-1.5"><Swatch color={tint(TONE[t], 60)} /><span className="text-ash">{t === "good" ? "healthy" : t === "fair" ? "watch" : t === "high" ? "high" : "unhealthy"}</span></li>)}
          {monitors.map((m, i) => <li key={m.id} className="inline-flex items-center gap-1.5"><Swatch color={monitorColor(i)} round /><span className="text-ash">{m.name}</span></li>)}
        </ul>
      </div>
    </Region>
  );
}

/** When each monitor last reported, live ones against the hour that keeps them counted, offline ones with their last reading. */
export function Reporting({ monitors, offline, now }: { monitors: AirMonitor[]; offline: OfflineMonitor[]; now: number }) {
  const HOUR = 3_600_000;
  return (
    <Region name="air-reporting" accent={offline.length ? WARN : GOOD} icon={<MapPin size={16} />} title="Reporting" meta={monitors.length + " live" + (offline.length ? " · " + offline.length + " offline" : "")}>
      <ul className="flex flex-col gap-2.5 min-w-0">
        {monitors.map((m, i) => {
          const age = now - Date.parse(m.timestamp);
          const share = Math.max(0, Math.min(1, age / HOUR));
          return (
            <li key={m.id} data-reporting={m.id} className="grid grid-cols-[minmax(0,1fr)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0" title={m.name + " last reported " + fmtDateTime(m.timestamp) + "; a monitor counts while it reports within the hour"}>
              <span className="inline-flex items-center gap-2 min-w-0 text-[13px] text-bone"><Swatch color={monitorColor(i)} round /><span className="break-words min-w-0">{m.name}</span></span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(3, share * 100) + "%", background: GOOD }} /></span>
              <span className="font-mono text-[12.5px] text-halo whitespace-nowrap">{agoWords(age)}</span>
            </li>
          );
        })}
        {offline.map((o) => (
          <li key={o.id} data-offline={o.id} className="flex flex-col gap-1 rounded-md px-3 py-2 min-w-0" style={{ background: tint(WARN, 8), boxShadow: "inset 0 0 0 1px " + tint(WARN, 22) }}>
            <span className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="text-[13.5px] font-semibold text-bone">{o.name || "Monitor " + o.id}</span>
              <Capsule color={WARN}>offline</Capsule>
              {o.type && <span className="text-[12px] text-pewter">{o.type}</span>}
            </span>
            <span className="font-mono text-[12px] text-ash">last reading {fmtDateTime(o.lastSeen)}{o.lastSeen ? " · " + agoWords(now - Date.parse(o.lastSeen)) : ""}</span>
          </li>
        ))}
        {monitors.length === 0 && offline.length === 0 && <QuietState title="No monitor has reported" body="Monitors appear here once AirGradient hears from them." />}
      </ul>
    </Region>
  );
}

function MetricCell({ s, v, icon }: { s: Scale; v: number | null; icon: ReactNode }) {
  const z = zoneOf(s, v);
  const c = z ? TONE[z.tone] : QUIET;
  return (
    <div data-metric={s.key} className="flex flex-col gap-1 min-w-0" title={s.label + ": " + readingWords(s, v)}>
      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ash">{icon}{s.label}</div>
      <div className="font-mono text-[20px] tabular-nums leading-tight text-halo">
        {v !== null ? v.toFixed(s.digits) : "—"}
        {v !== null && <span className="font-mono text-[12px] ml-1 text-pewter">{s.unit === "index" ? "idx" : s.unit}</span>}
      </div>
      <span aria-hidden className="relative block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
        {v !== null && <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: Math.max(3, placeOn(s, v) * 100) + "%", background: c }} />}
      </span>
      <span className="text-[12px] font-semibold" style={{ color: z ? c : "var(--pewter)" }}>{z ? z.words : "no reading"}</span>
    </div>
  );
}

const ICONS: Record<Scale["key"], ReactNode> = {
  pm25: <Cloud className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
  co2: <Wind className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
  temp: <Thermometer className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
  rh: <Droplets className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
  tvoc: <Sparkles className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
  nox: <Sparkles className="w-3.5 h-3.5 text-pewter" strokeWidth={1.6} />,
};
const CARD_ORDER: Scale["key"][] = ["pm25", "co2", "temp", "rh", "tvoc", "nox"];

/** One monitor: its AQI and kind, its six readings each with its band and zone, its id and how fresh it is. */
export function MonitorCard({ m, i, now }: { m: AirMonitor; i: number; now: number }) {
  const Icon = iconFor(m.type);
  return (
    <Region name={"air-monitor-" + m.id} accent={monitorColor(i)} icon={<Icon size={16} />} title={m.name}
      actions={
        <span className="flex items-center gap-2 flex-wrap">
          {m.type && <Capsule color={monitorColor(i)}>{m.type}</Capsule>}
          <Capsule color={aqiTone(m.aqi)}>AQI <span className="font-mono">{m.aqi ?? "—"}</span>{m.aqiLabel ? " · " + m.aqiLabel : ""}</Capsule>
        </span>
      }>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-5 gap-y-4 min-w-0">
        {CARD_ORDER.map((k) => {
          const s = SCALES.find((x) => x.key === k)!;
          return <MetricCell key={k} s={s} v={m[k]} icon={ICONS[k]} />;
        })}
      </div>
      <div className="mt-auto pt-2.5 flex items-center justify-between gap-3 font-mono text-[12px] text-pewter border-t border-[color:var(--line-1)]">
        <span>id {m.id}{m.type ? " · " + m.type : ""}</span>
        <span>{agoWords(now - Date.parse(m.timestamp))}</span>
      </div>
    </Region>
  );
}

/** The AQI scale and the CO₂ key, each band in its tone. */
export function AirKey() {
  return (
    <Region name="air-key" accent={SERIES[6]!} title="US AQI (PM2.5) scale">
      <div className="flex rounded-full overflow-hidden gap-[2px] h-[10px]" aria-hidden>
        {AQI_BANDS.map((b) => <span key={b.range} className="flex-1" style={{ background: b.color }} />)}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-2 gap-x-6 gap-y-2 min-w-0">
        {AQI_BANDS.map((b) => (
          <div key={b.range} className="flex items-start gap-2 min-w-0">
            <Swatch color={b.color} />
            <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{b.range}</span>
            <span className="text-[13px] font-semibold text-bone leading-snug min-w-0">{b.name}</span>
          </div>
        ))}
      </div>
      <div className="pt-2.5 text-[12.5px] font-semibold text-pewter border-t border-[color:var(--line-1)] flex flex-wrap gap-x-3 gap-y-1">
        <span>CO₂</span>
        {SCALES[1]!.zones.map((z, i, a) => (
          <span key={z.to} className="inline-flex items-center gap-1.5"><Swatch color={TONE[z.tone]} round /><span className="font-mono font-normal text-ash">{i === 0 ? "< " + z.to : i === a.length - 1 ? "> " + a[i - 1]!.to : a[i - 1]!.to + "–" + z.to}</span> {z.words}</span>
        ))}
      </div>
    </Region>
  );
}
