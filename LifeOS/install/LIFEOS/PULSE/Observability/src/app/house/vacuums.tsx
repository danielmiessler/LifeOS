"use client";

import { useState } from "react";
import { Bot, BatteryCharging, Trash2, Play, Pause, Square, House, BellRing, Loader2, Check, X, Clock, type LucideIcon } from "lucide-react";
import { Panel, PanelHeader, EmptyState } from "@/components/ui/chrome";
import { apiSend } from "@/lib/api";
import { TONE_COLOR, commandProof, commandsFor, plainCommandError, vacuumView, type VacAction, type VacCommand, type VacuumReading, type VacuumView } from "@/lib/vacuum-state";

export interface VacuumRobot extends VacuumReading {
  slug: string;
  name: string;
  floor: string;
  cleaning?: boolean;
}

const RAIL = ["Docked", "Cleaning", "Heading home"] as const;

/** The robot seen from above inside its battery ring; a sweep circles it while it moves (Pulse ISA ISC-845). */
function RobotDial({ view }: { view: VacuumView }) {
  const c = TONE_COLOR[view.tone];
  const lowBattery = view.battery !== null && view.battery < 25;
  // The ring is battery, so it is drawn in the battery's own colour, never the state's (it must not read as progress).
  const ring = lowBattery ? "var(--flare)" : "var(--bone)";
  const R = 44;
  const circ = 2 * Math.PI * R;
  const out = view.battery === null;
  return (
    <svg viewBox="0 0 112 112" className="w-[104px] h-[104px] shrink-0" role="img" aria-label={out ? view.word : `${view.word}, battery ${view.battery}%`}>
      <circle cx="56" cy="56" r={R} fill="none" stroke="var(--line-1)" strokeWidth="5" strokeDasharray={out ? "3 6" : undefined} />
      {!out && (
        <circle
          cx="56" cy="56" r={R} fill="none" stroke={ring} strokeWidth="5" strokeLinecap="round"
          strokeDasharray={`${(Math.max(0, Math.min(100, view.battery!)) / 100) * circ} ${circ}`}
          transform="rotate(-90 56 56)"
          style={{ filter: `drop-shadow(0 0 4px color-mix(in srgb, ${ring} 45%, transparent))` }}
        />
      )}
      {view.moving && (
        <g className="animate-spin motion-reduce:animate-none" style={{ transformBox: "view-box", transformOrigin: "56px 56px", animationDuration: "2.6s" }}>
          <path d="M56 4 A52 52 0 0 1 101 30" fill="none" stroke={c} strokeWidth="2.5" strokeLinecap="round" opacity="0.9" />
          <circle cx="101" cy="30" r="3" fill={c} />
        </g>
      )}
      <circle cx="56" cy="56" r="30" fill={`color-mix(in srgb, ${c} ${out ? 6 : 14}%, transparent)`} stroke={c} strokeOpacity={out ? 0.45 : 0.9} strokeWidth="1.5" />
      <path d="M35 44 A26 26 0 0 1 77 44" fill="none" stroke={c} strokeOpacity={out ? 0.35 : 0.7} strokeWidth="3" strokeLinecap="round" />
      <circle cx="56" cy="60" r="8" fill="none" stroke={c} strokeOpacity={out ? 0.45 : 0.85} strokeWidth="1.5" />
      <circle cx="56" cy="60" r="2.5" fill={c} fillOpacity={out ? 0.45 : 1} />
    </svg>
  );
}

function PhaseRail({ view }: { view: VacuumView }) {
  const c = TONE_COLOR[view.tone];
  return (
    <ol className="grid grid-cols-3 gap-0 w-full" aria-label="Where it is in its run">
      {RAIL.map((label, i) => {
        const here = view.step === i;
        return (
          <li key={label} className="relative flex flex-col items-center gap-1.5 min-w-0" aria-current={here ? "step" : undefined}>
            {i > 0 && <span aria-hidden className="absolute top-[5px] right-1/2 w-full h-[2px]" style={{ background: "var(--line-1)" }} />}
            <span
              aria-hidden
              className="relative block w-3 h-3 rounded-full"
              style={here
                ? { background: c, boxShadow: `0 0 0 3px color-mix(in srgb, ${c} 22%, transparent), 0 0 10px color-mix(in srgb, ${c} 55%, transparent)` }
                : { background: "var(--surface-1)", border: "2px solid var(--line-2)" }}
            />
            <span className={`text-[12px] leading-tight text-center ${here ? "font-bold" : "font-medium text-pewter"}`} style={here ? { color: c } : undefined}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

const ICON: Record<VacAction, LucideIcon> = { clean: Play, resume: Play, pause: Pause, stop: Square, dock: House, locate: BellRing };

/** One command on its way to a robot and what came of it (Pulse ISA ISC-847). */
interface SentCommand { command: VacCommand; stage: "sending" | "sent" | "failed"; at: number; reason?: string; before: string | null }

/** How long a command's line stays on the card: long enough for the robot's own report to arrive. */
const STATUS_MS = 150_000;

function CommandButton({ command, tone, busy, locked, onClick, title }: { command: VacCommand; tone: string; busy: boolean; locked: boolean; onClick: () => void; title?: string }) {
  const Icon = busy ? Loader2 : ICON[command.action];
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={locked}
      title={title}
      data-vacuum-command={command.action}
      className={`h-9 px-3.5 rounded-lg border inline-flex items-center gap-2 text-[13.5px] font-semibold transition-colors disabled:cursor-not-allowed ${
        command.primary && !(locked && !busy) ? "text-[color:var(--ground)]" : "text-bone hover:text-halo"
      } ${locked && !busy ? "opacity-40" : ""}`}
      style={command.primary && !(locked && !busy)
        ? { background: tone, borderColor: tone, boxShadow: `0 0 14px color-mix(in srgb, ${tone} 35%, transparent)` }
        : { borderColor: "var(--line-2)", background: "color-mix(in srgb, var(--bone) 4%, transparent)" }}
    >
      <Icon className={`w-4 h-4 ${busy ? "animate-spin motion-reduce:animate-none" : ""}`} />
      {busy ? `${command.sending}…` : command.label}
    </button>
  );
}

function CommandStatus({ sent, robot, view, now }: { sent: SentCommand; robot: VacuumRobot; view: VacuumView; now: number }) {
  // Proof is a fresh reading whose phase moved to what the command asked for; a held or unchanged reading proves nothing.
  const confirmed = sent.stage !== "sent" ? null : commandProof(sent.command.action, sent.before, robot);
  const waitedLong = now - sent.at > 90_000;
  let Icon: LucideIcon = Loader2;
  let color = "var(--series-2)";
  let text: string;
  if (sent.stage === "sending") text = `Sending "${sent.command.label}" to ${robot.name}…`;
  else if (sent.stage === "failed") { Icon = X; color = "var(--flare)"; text = `"${sent.command.label}" didn't reach ${robot.name}: ${sent.reason}`; }
  else if (confirmed === true) { Icon = Check; color = "var(--series-3)"; text = `${robot.name} confirmed: ${view.word.toLowerCase()}`; }
  else if (confirmed === null) { Icon = Check; color = "var(--series-3)"; text = `Sent "${sent.command.label}" to ${robot.name}${sent.command.action === "locate" ? ". Listen for the beep" : ""}`; }
  else if (waitedLong) { Icon = Clock; color = "var(--warn)"; text = `Sent "${sent.command.label}", but ${robot.name} hasn't reported it yet`; }
  else { Icon = Clock; text = `Sent "${sent.command.label}". Waiting for ${robot.name} to report it…`; }
  return (
    <div role="status" aria-live="polite" data-vacuum-command-status={sent.stage}
      className="flex items-center gap-2 rounded-lg px-3 py-2 text-[13px] font-semibold"
      style={{ color, background: `color-mix(in srgb, ${color} 10%, transparent)`, border: `1px solid color-mix(in srgb, ${color} 30%, transparent)` }}>
      <Icon className={`w-4 h-4 shrink-0 ${Icon === Loader2 ? "animate-spin motion-reduce:animate-none" : ""}`} />
      <span className="min-w-0">{text}</span>
    </div>
  );
}

function RobotCard({ robot, now, sent, send }: { robot: VacuumRobot; now: number; sent?: SentCommand; send: (command: VacCommand) => void }) {
  const view = vacuumView(robot, now);
  const c = TONE_COLOR[view.tone];
  const commands = commandsFor(robot);
  const sending = sent?.stage === "sending";
  // A command's line stays until the robot could have reported it, so a click always leaves a visible answer.
  const showStatus = !!sent && (sending || now - sent.at < STATUS_MS);
  return (
    <article
      data-vacuum={robot.slug}
      data-vacuum-state={view.word}
      className="relative min-w-0 rounded-xl border p-4 sm:p-5 flex flex-col gap-4 overflow-hidden"
      style={{
        borderColor: `color-mix(in srgb, ${c} ${view.tone === "quiet" ? 18 : 40}%, var(--line-1))`,
        background: `linear-gradient(135deg, color-mix(in srgb, ${c} ${view.tone === "quiet" ? 4 : 10}%, transparent), transparent 65%)`,
      }}
    >
      <div className="flex gap-4 sm:gap-5 items-center min-w-0">
        <div className="flex flex-col items-center gap-1 shrink-0">
          <RobotDial view={view} />
          {view.battery !== null && (
            <span className="inline-flex items-center gap-1 font-mono text-[12.5px] font-semibold" style={{ color: view.battery < 25 ? "var(--flare)" : "var(--bone)" }}>
              <BatteryCharging className="w-3.5 h-3.5" /> {view.battery}% battery
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1 flex flex-col gap-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold uppercase tracking-[0.12em] text-pewter">{robot.floor} · {robot.name}</div>
              <div className="flex items-center gap-2 mt-0.5">
                {view.moving && <span aria-hidden className="w-2.5 h-2.5 rounded-full animate-pulse motion-reduce:animate-none" style={{ background: c, boxShadow: `0 0 8px ${c}` }} />}
                <span className="text-[24px] leading-tight font-semibold" style={{ color: view.tone === "quiet" ? "var(--bone)" : c }}>{view.word}</span>
              </div>
              <div className="text-[13.5px] text-ash mt-0.5">{view.detail}</div>
            </div>
            <div className="flex flex-col items-end gap-1 text-[12.5px] font-semibold">
              {view.bin === "full" && <span className="text-warn inline-flex items-center gap-1"><Trash2 className="w-3.5 h-3.5" /> Bin full</span>}
              {view.bin === "missing" && <span className="text-warn inline-flex items-center gap-1"><Trash2 className="w-3.5 h-3.5" /> Bin missing</span>}
              {view.bin === "ok" && <span className="text-pewter inline-flex items-center gap-1"><Trash2 className="w-3.5 h-3.5" /> Bin ok</span>}
            </div>
          </div>
        </div>
      </div>
      {view.step !== null && <PhaseRail view={view} />}
      <div className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)]">
        <div className="flex gap-2 flex-wrap">
          {commands.map((command) => (
            <CommandButton
              key={command.action}
              command={command}
              tone={view.tone === "quiet" ? "var(--halo)" : c}
              busy={sending && sent!.command.action === command.action}
              locked={sending || !robot.reachable}
              title={!robot.reachable ? "Out of reach: commands can't get to it" : undefined}
              onClick={() => send(command)}
            />
          ))}
        </div>
        {!robot.reachable && <div className="text-[12.5px] text-pewter">Commands are off while {robot.name} isn't answering.</div>}
        {showStatus && sent && <CommandStatus sent={sent} robot={robot} view={view} now={now} />}
      </div>
    </article>
  );
}

export function Vacuums({ ok, robots, error, reason, now, refetch }: {
  ok: boolean;
  robots: VacuumRobot[];
  error?: string;
  /** Set when no vacuum was ever set up: the tab then invites, instead of reporting a fault. */
  reason?: string;
  now: number;
  refetch: () => Promise<unknown>;
}) {
  const [sent, setSent] = useState<Record<string, SentCommand>>({});
  const [clock, setClock] = useState(0); // re-renders a just-finished command without waiting for the 15 s tick
  const send = async (robot: VacuumRobot, command: VacCommand) => {
    const at = Date.now();
    const before = robot.reachable ? robot.phase ?? null : null;
    setSent((s) => ({ ...s, [robot.slug]: { command, stage: "sending", at, before } }));
    let ok = true;
    try {
      await apiSend("/api/house/action", "POST", { device: "vacuum", target: robot.floor, action: command.action });
    } catch (e) {
      ok = false;
      setSent((s) => ({ ...s, [robot.slug]: { command, stage: "failed", at: Date.now(), reason: plainCommandError(e), before } }));
    }
    if (ok) setSent((s) => ({ ...s, [robot.slug]: { command, stage: "sent", at: Date.now(), before } }));
    setClock(Date.now());
    // The route re-reads the house now and at 15 s and 40 s; read the cache just after each so the card confirms promptly.
    for (const wait of [4_000, 19_000, 44_000]) setTimeout(() => { void refetch().then(() => setClock(Date.now())); }, wait);
    void refetch();
  };
  const tick = Math.max(now, clock);
  const views = robots.map((r) => vacuumView(r, tick));
  const moving = views.filter((v) => v.moving).length;
  const away = views.filter((v) => v.word === "Out of reach").length;
  const meta = [moving ? `${moving} on the move` : "None moving", away ? `${away} out of reach` : null].filter(Boolean).join(" · ");
  return (
    <Panel as="section">
      <PanelHeader title="Vacuums" icon={Bot} meta={ok ? meta : undefined} />
      {ok ? (
        <div className="grid gap-4 md:grid-cols-2">
          {robots.map((r) => (
            <RobotCard key={r.slug} robot={r} now={tick} sent={sent[r.slug]} send={(command) => void send(r, command)} />
          ))}
        </div>
      ) : (
        reason !== undefined
          ? <EmptyState icon={Bot} title="No vacuums set up" hint={reason} />
          : <EmptyState icon={Bot} title="Vacuums unreachable" hint={error} />
      )}
    </Panel>
  );
}
