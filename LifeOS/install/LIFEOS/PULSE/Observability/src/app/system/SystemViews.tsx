"use client";
// System health on /system (Pulse ISA F44, ISC-1066): the Pulse service and its components, the scheduled jobs and how
// long since each last ran (its drift), the doctor's integrity checks with the tool versions they found, and the
// documentation kinds in colour. It reads the existing /api/pulse/health and /api/doctor routes and adds none. Paths
// the health payload carries are never drawn (ISC-830). Each view takes its data as props so tests/glow-system.test.tsx
// renders them without a server. Colours are theme variables only (HALO-13).
import { useState } from "react";
import { observerHidden } from "@/lib/api";
import Link from "next/link";
import { Activity, ArrowRight, ClipboardCopy, Clock, Cpu, Server, Stethoscope } from "lucide-react";
import { Capsule, Donut, Legend, MiniTiles, QuietState, Region, Ring, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { OBSERVER_MASK } from "../../../../samples/overlay";
import { capFace, capParts, scrubHome, type DoctorData, type Capability } from "@/app/hooks/HooksViews";

/** `name` is withheld while observer mode is on (Pulse ISA F73, the /api/pulse/health policy). */
export interface CronJob { name?: string; lastRun: string | null; agoMs: number | null; result: string; failures: number }
export interface PulseHealth {
  status: string; reasons?: string[]; service?: string; port?: number; startedAt?: string; uptime?: number;
  memory?: { rssMb?: number; heapUsedMb?: number; heapCapacityMb?: number };
  subsystems?: Record<string, Record<string, unknown> & { status?: string }>;
}

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** The line Recent changes shows when a kind's tile filters it down to nothing, in plain words. Pure. */
export function emptyRecentLine(kind: string | null): string {
  return kind ? "No recent " + kind + " changes. Click the tile again to show every kind." : "No recent changes.";
}

/** A duration in plain words. Pure. */
export function spanWords(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "never";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return m + " min";
  const h = Math.round(m / 60);
  if (h < 48) return h + " h";
  return Math.round(h / 24) + " days";
}

/** A subsystem's state as a word and a tone, from its status or, without one, from whether it is enabled. Pure. */
export function subsystemFace(s: Record<string, unknown> & { status?: string }): { word: string; color: string } {
  const st = typeof s.status === "string" ? s.status : null;
  if (st) {
    if (/^(ok|healthy|up|live)$/i.test(st)) return { word: st === "healthy" ? "healthy" : "ok", color: GOOD };
    if (/warn|degraded|stale/i.test(st)) return { word: st, color: WARN };
    return { word: st, color: BAD };
  }
  if (s.enabled === false) return { word: "off", color: QUIET };
  if (s.muted === true) return { word: "muted", color: SERIES[4]! };
  if (s.enabled === true || s.initialized === true) return { word: "on", color: GOOD };
  return { word: "unknown", color: QUIET };
}

const SUB_WORDS: Record<string, string> = { cron: "Scheduler", hooks: "Hook guard", voice: "Voice", observability: "Observability", performance: "Performance", assistant: "Assistant", syslog: "Network log", dashboard: "Dashboard" };
export const subsystemLabel = (k: string) => SUB_WORDS[k] ?? k.charAt(0).toUpperCase() + k.slice(1).replace(/[-_]/g, " ");

/** A job's drift: how long since it last ran, its tone green under a day, a warning under a week, alarm past it or on an error. Pure. */
export function jobTone(j: CronJob): string {
  if (j.result !== "ok") return BAD;
  if (j.agoMs == null) return QUIET;
  return j.agoMs < DAY ? GOOD : j.agoMs < 7 * DAY ? WARN : BAD;
}
/** A job's name in words; a name observer mode withholds draws the mask (Pulse ISA F73). */
const jobWords = (n: string | undefined) => (n ? n.replace(/[-_]+/g, " ") : OBSERVER_MASK);

/** The tool versions the doctor's checks found ("rg runs (ripgrep 15.2.0)" gives ripgrep 15.2.0). Pure. */
export function versionsFrom(caps: readonly Capability[]): Array<{ id: string; tool: string; version: string; note: string | null }> {
  const out: Array<{ id: string; tool: string; version: string; note: string | null }> = [];
  for (const c of caps) {
    const d = c.detail ?? "";
    const m = /\(([^()]*?)\bv?(\d+(?:\.\d+)+(?:-[\w.]+)?)/.exec(d) ?? /\bv?(\d+\.\d+(?:\.\d+)+)/.exec(d);
    if (!m) continue;
    const version = (m[2] ?? m[1])!;
    const age = /(\d+d old)/.exec(d);
    out.push({ id: c.id ?? c.title, tool: c.title, version, note: age ? age[1]!.replace("d old", " days old") : null });
  }
  return out;
}

/**
 * A first step in plain words, for a part of the system that has nothing to show yet (Pulse ISA F67): what it will
 * hold, and one action that starts it, either a page to open or a prompt to copy into the assistant. A raw command is
 * never the action.
 */
export function FirstStep({ name, title, body, href, linkLabel, prompt, promptLabel }: {
  name: string; title: string; body: string; href?: string; linkLabel?: string; prompt?: string; promptLabel?: string;
}) {
  const [copied, setCopied] = useState<"idle" | "copied" | "manual">("idle");
  // Observer mode withholds what this part would show, so its emptiness is not the reader's: no setup step (Pulse ISA ISC-1447).
  const { observerMode } = useObserverMode();
  const copy = async () => {
    try {
      if (!navigator.clipboard || !prompt) throw new Error("no clipboard");
      await navigator.clipboard.writeText(prompt);
      setCopied("copied");
    } catch {
      setCopied("manual");
    }
  };
  return (
    <div data-first-step={name} className="flex flex-col gap-2.5 rounded-md px-4 py-3.5 min-w-0" style={{ background: tint(SERIES[1]!, 8), boxShadow: "inset 0 0 0 1px " + tint(SERIES[1]!, 22) }}>
      <div className="text-[14.5px] font-bold text-halo leading-snug">{title}</div>
      <p className="m-0 text-[13px] text-ash leading-snug">{body}</p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {href && linkLabel && (
          <Link href={href} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-bone border-b border-[color:var(--line-2)] hover:text-halo hover:border-[color:var(--halo)]">
            {linkLabel}<ArrowRight className="w-3.5 h-3.5" strokeWidth={1.7} aria-hidden />
          </Link>
        )}
        {prompt && !observerMode && (
          <button type="button" onClick={copy} title={prompt} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-bone border-b border-[color:var(--line-2)] hover:text-halo hover:border-[color:var(--halo)] cursor-pointer">
            <ClipboardCopy className="w-3.5 h-3.5" strokeWidth={1.6} aria-hidden />{promptLabel ?? "Copy the prompt"}
          </button>
        )}
        {copied === "copied" && <span role="status" className="text-[12px] text-pewter">Copied. Paste it into your assistant.</span>}
      </div>
      {copied === "manual" && prompt && <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{prompt}</code>}
    </div>
  );
}

/** The Pulse service: its state, how long it has run, and its memory against what it holds. */
export function ServiceRegion({ h }: { h: PulseHealth }) {
  const ok = /^ok$/i.test(h.status);
  const used = h.memory?.heapUsedMb ?? null, cap = h.memory?.heapCapacityMb ?? null;
  const pct = used !== null && cap ? (used / cap) * 100 : null;
  return (
    <Region name="system-service" accent={ok ? GOOD : BAD} icon={<Server size={16} />} title="Pulse service" actions={<Capsule color={ok ? GOOD : BAD}>{h.status}</Capsule>}>
      <div className="flex items-center gap-4 min-w-0">
        <Ring pct={pct} color={pct !== null && pct > 90 ? WARN : SERIES[1]!} size={92} label={pct === null ? "memory not reported" : "heap " + Math.round(pct) + "% of what it holds"} display={pct === null ? "–" : Math.round(pct) + "%"} />
        <div className="min-w-0 flex flex-col gap-1">
          <div className="text-[14.5px] font-bold text-halo">Up {spanWords((h.uptime ?? 0) * 1000)}</div>
          <div className="text-[12.5px] text-ash">heap {used ?? "—"} of {cap ?? "—"} MB · resident {h.memory?.rssMb ?? "—"} MB</div>
          {h.port && <div className="text-[12.5px] text-pewter">listening on port {h.port}</div>}
        </div>
      </div>
      <MiniTiles name="system-service-tiles" tiles={[
        { k: "Up since", v: h.startedAt ? new Date(h.startedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "—", c: GOOD, title: h.startedAt ?? undefined },
        { k: "Resident", v: (h.memory?.rssMb ?? "—") + " MB", c: SERIES[5]! },
        { k: "Problems", v: String(h.reasons?.length ?? 0), c: (h.reasons?.length ?? 0) ? WARN : GOOD },
      ]} />
      {(h.reasons?.length ?? 0) > 0 && <ul className="flex flex-col gap-1">{h.reasons!.map((r) => <li key={r} className="text-[13px]" style={{ color: WARN }}>{scrubHome(r)}</li>)}</ul>}
    </Region>
  );
}

/** Each component Pulse runs, as a tile in its state's tone. */
export function ComponentsRegion({ subsystems, hidden = false }: { subsystems: NonNullable<PulseHealth["subsystems"]>; hidden?: boolean }) {
  // `hidden`: observer mode withheld the components' states (Pulse ISA F73), so the card says so instead of "unknown".
  if (hidden) return (
    <Region name="system-components" accent={SERIES[2]!} icon={<Cpu size={16} />} title="Components" meta="hidden">
      <p className="text-[13.5px] text-pewter" data-observer-hidden="">Component states hidden while observer mode is on.</p>
    </Region>
  );
  const entries = Object.entries(subsystems);
  const faces = entries.map(([k, v]) => ({ k, ...subsystemFace(v) }));
  const parts: Part[] = [
    { key: "good", label: "running", value: faces.filter((f) => f.color === GOOD).length, color: GOOD },
    { key: "muted", label: "muted", value: faces.filter((f) => f.color === SERIES[4]).length, color: SERIES[4]! },
    { key: "warn", label: "warning", value: faces.filter((f) => f.color === WARN).length, color: WARN },
    { key: "bad", label: "failing", value: faces.filter((f) => f.color === BAD).length, color: BAD },
    { key: "off", label: "off or unknown", value: faces.filter((f) => f.color === QUIET).length, color: QUIET },
  ].filter((p) => p.value > 0);
  return (
    <Region name="system-components" accent={SERIES[2]!} icon={<Cpu size={16} />} title="Components" meta={entries.length + " parts"}>
      <Legend parts={parts} />
      <ul className="grid grid-cols-2 gap-2 min-w-0">
        {faces.map((f) => (
          <li key={f.k} data-component={f.k} className="flex items-center gap-2 rounded-md px-3 py-2 min-w-0" style={{ background: "linear-gradient(120deg, " + tint(f.color, 13) + ", " + tint(f.color, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(f.color, 24) }}>
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: f.color }} />
            <span className="min-w-0"><span className="block text-[13px] font-semibold text-bone leading-tight">{subsystemLabel(f.k)}</span><span className="block text-[12px]" style={{ color: f.color === QUIET ? "var(--pewter)" : f.color }}>{f.word}</span></span>
          </li>
        ))}
      </ul>
    </Region>
  );
}

/** The scheduled jobs: how long since each last ran on a log scale from a minute to a year, in its tone, and its failures. */
export function JobsRegion({ jobs }: { jobs: CronJob[] }) {
  const sorted = [...jobs].sort((a, b) => (b.agoMs ?? Infinity) - (a.agoMs ?? Infinity));
  const pos = (ms: number | null) => (ms == null ? 1 : Math.max(0.02, Math.min(1, Math.log10(Math.max(60_000, ms) / 60_000) / Math.log10(365 * DAY / 60_000))));
  const stale = jobs.filter((j) => jobTone(j) !== GOOD).length;
  return (
    <Region name="system-jobs" accent={stale ? WARN : GOOD} icon={<Clock size={16} />} title="Scheduled jobs" meta={jobs.length ? jobs.length + " jobs · " + stale + " behind or failing" : "none yet"}>
      {jobs.length === 0 ? (
        <FirstStep name="jobs" title="Nothing is scheduled yet"
          body="Pulse can run work on a clock, like a nightly memory review or a Friday digest. Each job you schedule shows here with how long since it last ran."
          href="/workflows" linkLabel="Schedule your first job" />
      ) : (
        <>
          <ul className="flex flex-col gap-1.5 min-w-0">
            {sorted.map((j, i) => {
              const tone = jobTone(j);
              return (
                <li key={j.name ?? i} data-job={j.name} className="grid grid-cols-[minmax(0,1fr)_minmax(70px,1.4fr)_auto] items-center gap-x-3 min-w-0" title={(j.name ?? "A job") + ": last ran " + (j.lastRun ?? "never") + ", " + j.result + (j.failures ? ", " + j.failures + " failures" : "")}>
                  <span className="min-w-0 text-[13px] text-bone break-words">{jobWords(j.name)}{j.failures ? <span style={{ color: BAD }}> · {j.failures} failed</span> : null}</span>
                  <span aria-hidden className="relative h-[8px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="absolute inset-y-0 left-0 rounded-full" style={{ width: pos(j.agoMs) * 100 + "%", background: tone }} /></span>
                  <span className="font-mono text-[12.5px] whitespace-nowrap text-right" style={{ color: tone === GOOD ? "var(--halo)" : tone }}>{j.result !== "ok" ? j.result + " · " : ""}{spanWords(j.agoMs)}</span>
                </li>
              );
            })}
          </ul>
          <div className="flex justify-between text-[12px] text-pewter"><span>ran a minute ago</span><span>a day</span><span>a week</span><span>a year</span></div>
        </>
      )}
    </Region>
  );
}

/** The doctor's integrity checks: a donut of their states, the heartbeat, the tool versions found. */
export function IntegrityRegion({ doctor }: { doctor: DoctorData }) {
  const caps: Capability[] = doctor.manifest.present ? doctor.manifest.capabilities : [];
  const parts = capParts(caps).filter((p) => p.value > 0);
  const hb = doctor.heartbeat;
  const dead = hb.present && hb.stale7d;
  const versions = versionsFrom(caps);
  const broken = caps.filter((c) => capFace(c).key === "broken");
  return (
    <Region name="system-integrity" accent={dead || broken.length ? BAD : GOOD} icon={<Stethoscope size={16} />} title="Integrity checks"
      meta={hb.present ? "last run " + spanWords(hb.ageMs) + " ago" : "not run yet"} actions={dead ? <Capsule color={BAD}>checker may be dead</Capsule> : undefined}>
      {caps.length === 0 ? (hb.present ? <QuietState title="No checks run yet" body="The doctor ran but probed nothing." /> : (
        <FirstStep name="integrity" title="The first check has not run yet"
          body="The doctor checks that every tool, hook and setting LifeOS needs is in place, and lists the versions it finds. Ask your assistant to run it once; it then runs on its own."
          prompt="Run the LifeOS doctor (bun LIFEOS/TOOLS/Doctor.ts) so Pulse's System page shows my integrity checks, then tell me in plain words what it found." promptLabel="Run the first check" />
      )) : (
        <div className="flex flex-col sm:flex-row gap-5 min-w-0">
          <div className="flex flex-col items-center gap-2 shrink-0">
            <Donut parts={parts} size={124} centre={fmt(caps.length)} sub="checks" name="system-checks" label={caps.length + " integrity checks: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
            <Legend parts={parts} className="justify-center max-w-[180px]" />
          </div>
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            {broken.map((c) => <div key={c.id ?? c.title} className="flex items-center gap-2 text-[13px]"><Swatch color={BAD} round /><span className="font-semibold text-bone">{c.title}</span><Capsule color={BAD}>broken</Capsule></div>)}
            <div className="text-[12.5px] font-semibold text-pewter">Versions the checks found</div>
            {versions.length === 0 ? <span className="text-[13px] text-pewter">No versions reported</span> : (
              <ul className="flex flex-col gap-1 min-w-0">
                {versions.map((v) => (
                  <li key={v.id} data-version={v.id} className="grid grid-cols-[minmax(90px,1fr)_auto] items-baseline gap-x-3 min-w-0 text-[13px]">
                    <span className="text-bone min-w-0 break-words">{v.tool}</span>
                    <span className="font-mono text-[12.5px] text-right" style={{ color: v.note ? WARN : SERIES[1] }}>{v.version}{v.note ? " · " + v.note : ""}</span>
                  </li>
                ))}
              </ul>
            )}
            {/* Observer mode withholds the reconciliation (Pulse ISA F73): both tiles draw the mask. */}
            <MiniTiles name="system-reconcile" tiles={doctor.reconcile ? [
              { k: "Unregistered hooks", v: String(doctor.reconcile.unwired.length), c: doctor.reconcile.unwired.length ? WARN : GOOD },
              { k: "Missing hooks", v: String(doctor.reconcile.missing.length), c: doctor.reconcile.missing.length ? BAD : GOOD },
            ] : [
              { k: "Unregistered hooks", v: OBSERVER_MASK, c: QUIET },
              { k: "Missing hooks", v: OBSERVER_MASK, c: QUIET },
            ]} />
          </div>
        </div>
      )}
    </Region>
  );
}

/** The health band: service, components, jobs and integrity in one row of sections, each with its own failed state. */
export function SystemHealthBand({ health, healthError, doctor, doctorError }: { health: PulseHealth | null; healthError?: boolean; doctor: DoctorData | null; doctorError?: boolean }) {
  const jobs = (health?.subsystems?.cron?.jobs as CronJob[] | undefined) ?? [];
  return (
    <section data-part="system-health" aria-label="System health" className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1"><h2 className="text-[20px] leading-[26px] font-bold text-halo inline-flex items-center gap-2"><Activity size={18} className="text-pewter" />System health</h2><span className="text-[13px] text-ash">the service, its parts, its scheduled jobs and the doctor's checks</span></div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] min-w-0">
        {health ? <ServiceRegion h={health} /> : <QuietState tone={healthError ? "warn" : "quiet"} title={healthError ? "The service health could not be read just now" : "Reading the service health…"} />}
        {health?.subsystems ? <ComponentsRegion subsystems={health.subsystems} hidden={observerHidden(health, "subsystems.cron.status")} /> : <span />}
        {health ? <JobsRegion jobs={jobs} /> : <span />}
        {doctor ? <IntegrityRegion doctor={doctor} /> : <QuietState tone={doctorError ? "warn" : "quiet"} title={doctorError ? "The doctor's checks could not be read just now" : "Reading the doctor's checks…"} />}
      </div>
    </section>
  );
}
