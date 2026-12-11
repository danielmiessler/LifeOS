"use client";
// The drawn parts of /hooks (Pulse ISA F44, ISC-1030): the hooks on each lifecycle event as a dial, what they run on and
// what they intercept, the doctor's capability checks and hook reconciliation, and each event's hooks in its own
// colour. Pulse reads no record of hook fires, failures or run times yet (the doctor notes observed-fire evidence as
// deferred), so that section says so in plain words instead of drawing numbers it does not have. Each view takes its
// data as props so tests/glow-hooks.test.tsx renders them without a server. Colours are theme variables only (HALO-13).
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Activity, FileCode, Globe, ListOrdered, Stethoscope, Target, Webhook, Wrench } from "lucide-react";
import { Capsule, Donut, Expander, Legend, MiniTiles, QuietState, RadialBars, Region, RingLegend, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";

/** `command` is absent while observer mode withholds it (Pulse ISA F73). */
export interface HookEntry { event: string; matcher: string; type: string; command?: string; fileName: string }
export type CapState = "live" | "broken" | "declined" | "stale" | "off";
/** The fields marked optional are withheld while observer mode is on (Pulse ISA F73, the /api/doctor policy). */
export interface Capability { id?: string; title: string; state: CapState; detail?: string; fixCmd?: string | null; checkedAt?: string; ttlHours?: number; probeClass?: string; stale: boolean }
export interface DoctorData {
  manifest: { present: true; updatedAt: string | null; capabilities: Capability[] } | { present: false; hint: string; capabilities: unknown[] };
  heartbeat: { present: true; ranAt: string | null; network: boolean; ageMs: number | null; stale7d: boolean } | { present: false; hint: string };
  /** Absent while observer mode withholds it (Pulse ISA F73): every reader draws its placeholder instead. */
  reconcile?: { unwired: string[]; missing: string[]; note: string };
}

/** Strip shell quoting and extra spaces from the hook's display label. A wrapped
 * command can leave a redirection or trailing operator in the last path segment.
 * In that case, build the label from the program and its first arguments. */
export function hookLabel(fileName: string, command?: string): string {
  if (command && /\|\||&&|[|;<>]|^null\b/.test(fileName)) {
    const fromCommand = commandLabel(command);
    if (fromCommand) return fromCommand;
  }
  return fileName.replace(/['"`]/g, "").replace(/\s+/g, " ").trim() || fileName;
}

const SHELLS = new Set(["sh", "bash", "zsh"]);
const RUNNERS = new Set(["bun", "node", "deno", "python", "python3", "bunx", "npx"]);
/** A shell command's program and its first plain words: the sh -c wrapper unwrapped, env settings and interpreters
 *  skipped, stopping at the first flag, redirect or operator. Empty when nothing plain is left. Pure. */
export function commandLabel(command: string): string {
  let c = command.trim();
  const wrapped = /^(?:\S*\/)?(?:sh|bash|zsh)\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(c);
  if (wrapped) c = wrapped[2]!;
  const words = c.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    if (/^(\|\||&&|[|;]|\d?>.*|<.*)$/.test(w) || /[<>|;]/.test(w)) break;
    if (out.length === 0 && /^[A-Z_][A-Z0-9_]*=/.test(w)) continue;
    const base = w.replace(/['"`]/g, "").split("/").pop() ?? "";
    if (out.length === 0 && (SHELLS.has(base) || RUNNERS.has(base))) continue;
    if (w.startsWith("-")) break;
    out.push(out.length === 0 ? base : w.replace(/['"`]/g, ""));
    if (out.length === 3) break;
  }
  return out.join(" ");
}

/** A capability check's finding in plain words for the page face: its first clause, counts kept, any path prefix and
 *  "(s)" plurals dropped. Raw output (paths, commands, file:line refs) never reaches the face; it stays behind
 *  "Show what each check found". Pure. */
export function plainCapDetail(detail: string | null | undefined): string {
  const first = scrubHome(detail).split(/\s+[—–]\s+|\n/)[0]!.trim().replace(/^[\w.~\/-]+:\s+/, "").replace(/\((s|es)\)/g, "$1");
  if (!first || first.length > 140 || /[\/`$|]|\.\w+:\d|\bbun\b|\bgit\b/.test(first)) return "The check failed; what it found is below.";
  return first.charAt(0).toUpperCase() + first.slice(1).replace(/[.:;,]+$/, "") + ".";
}

/** A home folder in diagnostic text, read from where the home part ends: the page never shows a home path (ISC-830). Pure. */
export function scrubHome(s: string | null | undefined): string {
  if (s == null) return ""; // withheld while observer mode is on (Pulse ISA F73)
  return s.replace(/\/(?:Users|home)\/[^/\s]+\//g, "").replace(/(^|[\s(])~\//g, "$1");
}

/** The event names, sorted, with every registered event present even when it has no hooks. Pure. */
export function eventOrder(hooks: readonly HookEntry[], events: readonly string[]): string[] {
  return [...new Set([...hooks.map((h) => h.event), ...events])].sort();
}
/** An event's colour: its place in the sorted list, through the series palette. */
export const eventColor = (order: readonly string[], event: string) => SERIES[Math.max(0, order.indexOf(event)) % SERIES.length]!;

/** What a hook runs on, from its command: TypeScript through bun, a shell script, a web request, or another program. Pure. */
export function runtimeOf(h: Pick<HookEntry, "type" | "command">): "bun" | "shell" | "http" | "other" {
  if (h.type === "http") return "http";
  const c = (h.command ?? "").trim(); // withheld under observer mode: counts as another program
  if (/^bun\b|\.tsx?\b/.test(c)) return "bun";
  if (/\.sh\b|^(?:bash|sh|zsh)\b/.test(c)) return "shell";
  return "other";
}
const RUNTIME_WORDS = { bun: "TypeScript (bun)", shell: "shell script", http: "web request", other: "other program" } as const;
export function runtimeParts(hooks: readonly HookEntry[]): Part[] {
  const keys = ["bun", "shell", "http", "other"] as const;
  return keys.map((k, i) => ({ key: k, label: RUNTIME_WORDS[k], value: hooks.filter((h) => runtimeOf(h) === k).length, color: SERIES[(i * 2 + 1) % SERIES.length]! }));
}

/** What the tool-event hooks intercept: each matcher (a tool name or pattern) and how many hooks wait on it, largest first; an empty matcher or * is every tool. Pure. */
export function matcherParts(hooks: readonly HookEntry[]): Part[] {
  const n = new Map<string, number>();
  for (const h of hooks) {
    if (!/ToolUse/.test(h.event)) continue;
    const m = !h.matcher || h.matcher === "*" ? "every tool" : h.matcher;
    n.set(m, (n.get(m) ?? 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v], i) => ({ key: k, label: k, value: v, color: SERIES[(i + 3) % SERIES.length]! }));
}

/** A capability's state as a word and a tone: broken in alarm, live in green, stale and off quiet. Pure. */
export function capFace(cap: Pick<Capability, "state" | "stale">): { key: string; label: string; color: string } {
  if (cap.state === "declined") return { key: "off", label: "off (declined)", color: QUIET };
  if (cap.state === "off") return { key: "off", label: "off", color: QUIET };
  if (cap.state === "broken") return { key: "broken", label: "broken", color: BAD };
  if (cap.stale || cap.state === "stale") return { key: "stale", label: "stale, re-run doctor", color: WARN };
  return { key: "live", label: "live", color: GOOD };
}
export function capParts(caps: readonly Capability[]): Part[] {
  const c = (k: string) => caps.filter((x) => capFace(x).key === k).length;
  return [
    { key: "live", label: "live", value: c("live"), color: GOOD },
    { key: "stale", label: "stale", value: c("stale"), color: WARN },
    { key: "broken", label: "broken", value: c("broken"), color: BAD },
    { key: "off", label: "off", value: c("off"), color: QUIET },
  ];
}

function ageWords(ms: number | null): string {
  if (ms == null) return "unknown";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.floor(m / 60);
  if (h < 48) return h + " h ago";
  return Math.floor(h / 24) + " days ago";
}

/** The hooks at a glance: a dial of hooks per event, the counts, and what they run on. */
export function HooksGlance({ hooks, events, unwired }: { hooks: HookEntry[]; events: string[]; unwired: number | null }) {
  const order = eventOrder(hooks, events);
  const items: Part[] = order.map((e) => ({ key: e, label: e, value: hooks.filter((h) => h.event === e).length, color: eventColor(order, e) }));
  const rt = runtimeParts(hooks);
  return (
    <Region name="hooks-glance" accent={SERIES[0]!} icon={<Webhook size={16} />} title="Hooks on each event" meta={hooks.length + " hooks · " + order.length + " events"}>
      <div className="flex flex-col sm:flex-row sm:items-center gap-6 min-w-0">
        <RadialBars items={items} size={230} centre={fmt(hooks.length)} sub="hooks" name="hooks-events" label={hooks.length + " hooks across " + order.length + " events: " + items.map((p) => p.label + " " + p.value).join(", ")} />
        <div className="flex-1 min-w-0"><RingLegend items={items} /></div>
      </div>
      {/* "Not registered" needs the doctor's reconciliation; before the doctor has run there is no count, so no tile (a lone
          dash says nothing). */}
      <MiniTiles name="hooks-counts" tiles={[
        { k: "Hooks", v: fmt(hooks.length), c: SERIES[0]!, title: "Hook entries registered in settings" },
        { k: "Events", v: fmt(order.length), c: SERIES[1]! },
        ...(unwired === null ? [] : [{ k: "Not registered", v: fmt(unwired), c: unwired ? WARN : GOOD, title: "Hook files on disk that settings do not register" }]),
      ]} />
      <div className="flex flex-col gap-1.5 min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">What they run on</div>
        <SegmentBar parts={rt} name="hooks-runtime" label={"Hooks by what they run on: " + rt.map((p) => p.label + " " + p.value).join(", ")} />
        <Legend parts={rt.filter((p) => p.value > 0)} />
      </div>
    </Region>
  );
}

/** What the tool hooks wait on, matcher by matcher. */
export function InterceptPanel({ hooks }: { hooks: HookEntry[] }) {
  const parts = matcherParts(hooks);
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <Region name="hooks-intercept" accent={SERIES[3]!} icon={<Target size={16} />} title="What the tool hooks intercept" meta={parts.reduce((s, p) => s + p.value, 0) + " on tool events"}>
      {parts.length === 0 ? <QuietState title="No hook waits on a tool" body="Hooks on the before-tool and after-tool events show here with the tools they match." /> : (
        <ul className="flex flex-col gap-1.5 min-w-0">
          {parts.map((p) => (
            <li key={p.key} className="grid grid-cols-[minmax(0,max-content)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0">
              {/* The name takes the width it needs, and a long one wraps only at a word step (AskUser|Question), never mid-word. */}
              <span className="inline-flex items-center gap-2 min-w-0 text-[13px] text-bone"><Swatch color={p.color} /><span className="font-mono text-[12.5px] min-w-0">{breakable(p.label)}</span></span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(4, (p.value / max) * 100) + "%", background: p.color }} /></span>
              <span className="font-mono text-[12.5px] text-halo text-right">{p.value}</span>
            </li>
          ))}
        </ul>
      )}
    </Region>
  );
}

const plural = (n: number, one: string) => n + " " + (n === 1 ? one : one + "s");

/** The moments of a session in the order it meets them, each with the lifecycle events that fire there. */
const TURN_STEPS: ReadonlyArray<{ key: string; label: string; events: readonly string[] }> = [
  { key: "open", label: "Session opens", events: ["Setup", "SessionStart"] },
  { key: "prompt", label: "Each prompt", events: ["UserPromptSubmit"] },
  { key: "tools", label: "Around each tool", events: ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"] },
  { key: "helpers", label: "Helper agents", events: ["SubagentStart", "SubagentStop"] },
  { key: "end", label: "Turn ends", events: ["Stop", "StopFailure"] },
  { key: "close", label: "Session closes", events: ["PreCompact", "SessionEnd"] },
];
export interface TurnStep { key: string; label: string; total: number; events: Array<{ event: string; count: number }> }

/**
 * The registered events grouped by when a session meets them, in that order, each with its hook count; an event no step
 * names (a notification, a config change) goes to a last "At any time" step. Steps with no registered event are left out. Pure.
 */
export function turnSteps(hooks: readonly HookEntry[], events: readonly string[]): TurnStep[] {
  const order = eventOrder(hooks, events);
  const count = (e: string) => hooks.filter((h) => h.event === e).length;
  const named = new Set(TURN_STEPS.flatMap((s) => s.events));
  const steps = [...TURN_STEPS, { key: "any", label: "At any time", events: order.filter((e) => !named.has(e)) }];
  return steps
    .map((s) => ({ key: s.key, label: s.label, events: s.events.filter((e) => order.includes(e)).map((e) => ({ event: e, count: count(e) })) }))
    .filter((s) => s.events.length > 0)
    .map((s) => ({ ...s, total: s.events.reduce((n, e) => n + e.count, 0) }));
}

/** When the hooks run: a session's moments in order on a rail, each with its events in their dial colours and its hook count. */
export function TurnPanel({ hooks, events, className }: { hooks: HookEntry[]; events: string[]; className?: string }) {
  const steps = turnSteps(hooks, events);
  const order = eventOrder(hooks, events);
  return (
    <Region name="hooks-turn" className={className} accent={SERIES[1]!} icon={<ListOrdered size={16} />} title="When they run" meta="in the order a session meets them">
      {steps.length === 0 ? <QuietState title="No event has a hook yet" body="Each moment of a session lists its hooks here once one is registered." /> : (
        <ol data-turn-steps className="relative flex flex-col justify-around flex-1 gap-2.5 min-w-0 list-none m-0 p-0">
          <span aria-hidden className="absolute left-[4px] top-2 bottom-2 w-px" style={{ background: "var(--line-2)" }} />
          {steps.map((s) => (
            <li key={s.key} data-turn-step={s.key} className="relative grid grid-cols-[10px_minmax(0,1fr)_auto] items-start gap-x-3 min-w-0">
              <span aria-hidden className="mt-[5px] w-[9px] h-[9px] rounded-full border-2" style={{ borderColor: s.total ? "var(--halo)" : "var(--line-3)", background: "var(--midnight)" }} />
              <span className="flex flex-col gap-0.5 min-w-0">
                <span className="text-[14px] font-semibold text-bone leading-snug">{s.label}</span>
                <span className="flex flex-wrap gap-x-3 gap-y-0.5 min-w-0">
                  {s.events.map((e) => (
                    <span key={e.event} className="inline-flex items-center gap-1.5 min-w-0 text-[12.5px]">
                      <Swatch color={eventColor(order, e.event)} />
                      <span className="font-mono text-ash min-w-0">{breakable(e.event)}</span>
                      <span className="font-mono text-pewter">{e.count}</span>
                    </span>
                  ))}
                </span>
              </span>
              <span className="font-mono text-[16px] font-semibold text-halo tabular-nums leading-snug" title={plural(s.total, "hook")}>{s.total}</span>
            </li>
          ))}
        </ol>
      )}
    </Region>
  );
}
/** Fires, failures and time taken: logged on this machine but not read by any Pulse route yet, said so in plain words. */
export function FiresPanel({ note, className }: { note?: string | null; className?: string }) {
  return (
    <Region name="hooks-fires" className={className} accent={SERIES[5]!} icon={<Activity size={16} />} title="Fires, failures and time taken" meta="not shown here yet">
      <p className="m-0 -mt-1 text-[13px] leading-snug text-ash">{"Hook runs and their timings are logged on this machine, but this page reads only which hooks are registered. How often each one fires, fails and how long it takes will show here once Pulse reads that log" + (note && /deferred/i.test(note) ? "; that reading is planned." : ".")}</p>
    </Region>
  );
}

/** The doctor's capability checks as a donut and a grid of states, the broken ones open with their detail and fix, and the hook reconciliation. */
export function DoctorPanel({ data }: { data: DoctorData }) {
  const [details, setDetails] = useState(false);
  const { manifest, heartbeat, reconcile } = data;
  const caps: Capability[] = manifest.present ? manifest.capabilities : [];
  const parts = capParts(caps);
  const neverRan = !heartbeat.present && !manifest.present;
  const dead = heartbeat.present && heartbeat.stale7d;
  const broken = caps.filter((c) => c.state === "broken");
  const accent = broken.length || dead ? BAD : GOOD;
  return (
    <Region name="hooks-doctor" accent={accent} icon={<Stethoscope size={16} />} title="System health"
      meta={heartbeat.present ? "doctor last ran " + ageWords(heartbeat.ageMs) + (heartbeat.network ? " · network" : "") : undefined}
      actions={dead ? <Capsule color={BAD}>checker may be dead</Capsule> : undefined}>
      {!heartbeat.present && <QuietState title="The doctor has not run yet" body={scrubHome(heartbeat.hint)} />}
      {manifest.present && caps.length > 0 && (
        <div className="flex flex-col md:flex-row md:items-start gap-6 min-w-0">
          <div className="flex md:flex-col items-center gap-4 shrink-0">
            <Donut parts={parts} size={132} centre={fmt(caps.length)} sub="checks" name="doctor-caps" label={caps.length + " capability checks: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
            <Legend parts={parts.filter((p) => p.value > 0)} className="md:justify-center md:max-w-[160px]" />
          </div>
          <div className="flex-1 min-w-0 flex flex-col gap-3">
            {broken.map((cap) => (
              <div key={cap.id ?? cap.title} data-cap-broken={cap.id} className="rounded-md px-3.5 py-2.5 flex flex-col gap-1.5 min-w-0" style={{ background: tint(BAD, 9), boxShadow: "inset 0 0 0 1px " + tint(BAD, 30) }}>
                <span className="flex items-center gap-2 flex-wrap"><span className="text-[14.5px] font-bold text-halo">{cap.title}</span><Capsule color={BAD}>broken</Capsule></span>
                <div className="text-[13.5px] leading-snug text-bone break-words">{plainCapDetail(cap.detail)}{!details && (cap.detail || cap.fixCmd) ? <span className="text-pewter"> What it saw and the fix are under "Show what each check found".</span> : null}</div>
                {details && <div data-literal className="text-[12.5px] leading-snug text-ash break-words">{scrubHome(cap.detail)}</div>}
                {details && cap.fixCmd && <div className="flex items-start gap-1.5"><Wrench className="w-3.5 h-3.5 shrink-0 mt-0.5 text-pewter" strokeWidth={1.6} /><code data-literal className="font-mono text-[12.5px] text-bone break-all">{scrubHome(cap.fixCmd)}</code></div>}
              </div>
            ))}
            <ul className="grid gap-2 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 min-w-0">
              {caps.filter((c) => c.state !== "broken").map((cap) => {
                const f = capFace(cap);
                return (
                  <li key={cap.id ?? cap.title} data-cap={cap.id} className="flex items-start gap-2.5 min-w-0 rounded-md px-3 py-2" title={cap.state === "declined" ? cap.title + ": declined" : scrubHome(cap.detail)}
                    style={{ background: "linear-gradient(120deg, " + tint(f.color, 12) + ", " + tint(f.color, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(f.color, 22) }}>
                    <span className="mt-[5px] w-2 h-2 rounded-full shrink-0" style={{ background: f.color }} />
                    <span className="min-w-0">
                      <span className="block text-[13.5px] font-semibold text-bone leading-snug">{cap.title}</span>
                      <span className="block text-[12px] leading-snug" style={{ color: f.color === GOOD ? "var(--ash)" : f.color }}>{f.label}</span>
                      {details && cap.state !== "declined" && cap.detail && <span data-literal className="block mt-0.5 text-[12px] leading-snug text-pewter break-words">{scrubHome(cap.detail)}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
            <Expander name="doctor-details" open={details} onToggle={() => setDetails((d) => !d)} more="Show what each check found" less="Hide what each check found" />
          </div>
        </div>
      )}
      {!manifest.present && <QuietState title="No capability checks yet" body={scrubHome(manifest.hint)} />}
      <div className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)] min-w-0">
        <div className="flex items-baseline gap-2.5"><span className="text-[14.5px] font-bold text-halo">Hook reconciliation</span>{reconcile && <span className="font-mono text-[12px] text-pewter">{reconcile.unwired.length + reconcile.missing.length}</span>}</div>
        {!reconcile ? (
          <QuietState title="Hidden while observer mode is on" body="Which hooks are registered stays off the screen until observer mode is off." />
        ) : reconcile.unwired.length === 0 && reconcile.missing.length === 0 ? (
          <QuietState tone="good" title="Hooks fully reconciled" body="Every declared hook is registered." />
        ) : (
          <>
            {reconcile.unwired.length > 0 && (
              <div className="flex flex-col gap-1.5 min-w-0">
                <span className="text-[12.5px] font-semibold" style={{ color: neverRan ? "var(--pewter)" : WARN }}>{neverRan ? "Declared on disk, not yet checked against your settings" : "Declared on disk but not registered"} ({reconcile.unwired.length})</span>
                <div className="flex flex-wrap gap-1.5">{reconcile.unwired.map((f) => <Capsule key={f} color={neverRan ? QUIET : WARN}><span className="font-mono">{f}</span></Capsule>)}</div>
              </div>
            )}
            {reconcile.missing.length > 0 && (
              <div className="flex flex-col gap-1.5 min-w-0">
                <span className="text-[12.5px] font-semibold" style={{ color: BAD }}>Registered but missing from disk ({reconcile.missing.length})</span>
                <div className="flex flex-wrap gap-1.5">{reconcile.missing.map((f) => <Capsule key={f} color={BAD}><span className="font-mono">{f}</span></Capsule>)}</div>
              </div>
            )}
          </>
        )}
      </div>
    </Region>
  );
}

/**
 * A file or tool name that may wrap only where it reads naturally: before each dot ("SessionEndMaintenance" then
 * ".hook.ts") and at a lower-to-upper case step, never in the middle of a word. Pure.
 */
export function breakable(name: string): ReactNode[] {
  return name.split(/(?=\.)|(?<=[a-z])(?=[A-Z])/).flatMap((part, i) => (i === 0 ? [part] : [<wbr key={i} />, part]));
}

/** A hook's name with its file ending (".hook.ts", ".sh") quieter than the name, so a list reads as names, not file paths. */
function HookName({ label }: { label: string }) {
  const m = /^([^.\s]+)(\.[\w.]+)$/.exec(label);
  return (
    <span className="font-mono text-[13px] text-halo break-words min-w-0 group-hover:underline">
      {m ? <>{breakable(m[1]!)}<wbr /><span className="text-pewter">{m[2]}</span></> : breakable(label)}
    </span>
  );
}

/** A hook's matcher as plain words: "every tool" for an empty matcher or *, "only on Agent" (or "only on Edit, Write")
 *  for tool names, "tools matching …" for any other pattern. Pure. */
export function matcherWords(matcher: string): string {
  const m = matcher.trim();
  if (!m || /^\.?\*$/.test(m)) return "every tool";
  if (/^[A-Za-z][\w-]*(\s*\|\s*[A-Za-z][\w-]*)*$/.test(m)) return "only on " + m.split(/\s*\|\s*/).join(", ");
  return "tools matching " + m;
}

/** One lifecycle event: its hooks in its colour, each linking to its source, with its matcher and kind. `plain` (a first
 *  install) leaves off the every-tool matcher and the default command kind, which only repeat the defaults. */
export function EventSection({ event, hooks, color, plain = false }: { event: string; hooks: HookEntry[]; color: string; plain?: boolean }) {
  return (
    <Region name={"hooks-event-" + event} accent={color} title={<span className="break-words">{event}</span>} meta={hooks.length + (hooks.length === 1 ? " hook" : " hooks")}>
      {hooks.length === 0 ? <QuietState title="No hooks registered" body="Nothing runs when this event fires." /> : (
        <>
          <div className="flex flex-col min-w-0">
            {hooks.map((hook, i) => (
              <Link key={hook.event + "-" + hook.matcher + "-" + i} href={"/hooks?name=" + encodeURIComponent(hook.fileName)}
                className="group grid items-center gap-x-3 min-h-[30px] py-1 border-b border-line-1 last:border-b-0 hover:border-line-3 transition-colors min-w-0"
                style={{ gridTemplateColumns: "16px minmax(0,1fr) auto" }}>
                {hook.type === "http" ? <Globe className="w-4 h-4 shrink-0" style={{ color }} strokeWidth={1.6} /> : <FileCode className="w-4 h-4 shrink-0" style={{ color }} strokeWidth={1.6} />}
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
                  <HookName label={hookLabel(hook.fileName, hook.command)} />
                  {hook.matcher && !(plain && /^\.?\*$/.test(hook.matcher)) && <span data-matcher className="inline-flex rounded px-1.5 text-[12px] leading-[18px] text-ash min-w-0 break-words" style={{ background: "var(--lead)" }}>{breakable(matcherWords(hook.matcher))}</span>}
                </span>
                {plain && hook.type === "command" ? <span /> : <Capsule color={hook.type === "http" ? SERIES[5]! : tint(color, 90)}>{hook.type}</Capsule>}
              </Link>
            ))}
          </div>
        </>
      )}
    </Region>
  );
}
