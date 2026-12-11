"use client";

/**
 * Long-running work: everything that has been running on this machine for 30 minutes or more, who owns it,
 * and what looks wrong (running-work watch ISA, M3 ISC-19). It was the /running page until 2026-11-23 and now
 * sits under the health verdict on /watcher (M7). Reads /api/vigil/running (LIFEOS/TOOLS/RunningScan.ts,
 * cached 30 s). Findings come first; the rest is the long-running work grouped by owner. Read-only: it
 * shows how to look at a process, and never stops one.
 */

import { useState, type ReactNode } from "react";
import { useApi } from "@/lib/api";
import { fmtClock } from "@/lib/time";
import { Activity, AlertTriangle, ChevronRight, Cpu, Server, TerminalSquare, Users } from "lucide-react";
import { Donut, Legend, QuietState, Region, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { calmTone } from "./calm";
import { countWord } from "@/lib/count-words";
import { partSample, type SampleTag } from "@/lib/samples";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { OBSERVER_MASK } from "../../../../samples/overlay";

/** One colour per owner group and per finding rank (Pulse ISA F44, ISC-1082); theme variables only. */
const GROUP_COLOR: Record<string, string> = { service: SERIES[3], session: SERIES[4], terminal: SERIES[5], "dead-session": "var(--warn)", none: "var(--flare)" };
const KIND_COLOR: Record<string, string> = { overrun: "var(--flare)", unowned: "var(--flare)", "dead-session": "var(--warn)", "blind-reader": "var(--flare)", straggler: SERIES[5], idle: SERIES[4], "workflow-overdue": "var(--warn)", "workflow-abandoned": "var(--slate)" };

type Owner = { kind: "service"; label: string; intervalS: number | null; main: boolean } | { kind: "session"; session: string | null } | { kind: "dead-session"; session: string } | { kind: "terminal"; tty: string } | { kind: "none" };
/** `pids` and `command` can be withheld while observer mode is on (Pulse ISA F73). */
interface Tree { pid: number; pids?: number[]; command?: string; ageS: number; cpuS: number; owner: Owner; idle: boolean }
interface Finding { kind: string; title: string; detail: string; ageS: number | null; pid: number | null; owner: string; look: string }
interface Scan { available: boolean; reason?: string; generated_at: string; procs: number; trees: Tree[]; findings: Finding[]; verdicts_at: string | null; scan_ms: number }

const age = (s: number) => s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m`;
const hhmm = (iso: string | null) => fmtClock(iso, "never");
const KIND_LABEL: Record<string, string> = { overrun: "Overran", idle: "Idle", unowned: "Unowned", "dead-session": "Dead session", straggler: "Straggler", "blind-reader": "Vigil blind", "workflow-overdue": "Workflow overdue", "workflow-abandoned": "Workflow abandoned" };
const GROUPS: { key: Owner["kind"]; title: string; icon: typeof Server }[] = [
  { key: "service", title: "Run by a service", icon: Server },
  { key: "session", title: "Run by a live session", icon: Users },
  { key: "terminal", title: "Run from a terminal", icon: TerminalSquare },
  { key: "dead-session", title: "Dead sessions", icon: AlertTriangle },
  { key: "none", title: "No owner", icon: AlertTriangle },
];
// Rank of a finding kind: 0 = something is stuck or orphaned now, 1 = worth a look, 2 = bookkeeping
// (a workflow run that never wrote its finish row). Sorting only; no finding is dropped.
const KIND_RANK: Record<string, 0 | 1 | 2> = { overrun: 0, unowned: 0, "dead-session": 0, "blind-reader": 0, straggler: 1, idle: 1, "workflow-overdue": 1, "workflow-abandoned": 2 };
const rankOf = (k: string): 0 | 1 | 2 => KIND_RANK[k] ?? 1;
// The plural phrase a kind takes in the page line ("10 workflows with abandoned runs").
const KIND_PHRASE: Record<string, string> = { overrun: "overran", idle: "idle", unowned: "unowned", "dead-session": "dead-session leftovers", straggler: "stragglers", "blind-reader": "blind Vigil readers", "workflow-overdue": "overdue workflow runs", "workflow-abandoned": "workflows with abandoned runs" };
// Findings shown before "Show all": enough to read the sharp ones, few enough that the owner tables stay in view.
const FIRST = 12;
// Rows an owner table shows before "Show all": a long terminal list folds so the page keeps its shape.
const TABLE_FIRST = 8;
const cpu = (s: number) => s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;

/** A figure drawn as a bar on a faint track, its value beside it; the scale is shared across every owner table. */
function Gauge({ value, max, color, text }: { value: number; max: number; color: string; text: string }) {
  const pct = max > 0 ? Math.max(3, Math.min(100, (value / max) * 100)) : 0;
  return (
    <span className="inline-flex items-center gap-2 min-w-0 whitespace-nowrap">
      <span aria-hidden className="relative block h-[6px] w-[64px] sm:w-[84px] rounded-full overflow-hidden shrink-0" style={{ background: "var(--lead)" }}>
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: pct + "%", background: color, boxShadow: "0 0 6px " + tint(color, 40) }} />
      </span>
      <span className="font-mono text-[12.5px] text-halo tabular-nums">{text}</span>
    </span>
  );
}

/**
 * The page line: one sentence saying what is wrong, from the findings it counts. In a first view (`calm`) the same
 * counts read as readings to review, since the watchers have not run yet (Pulse ISA F67, wave 9).
 */
function verdict(d: Scan, calm: boolean, sample: SampleTag | null = null): string {
  // Before Vigil's first tick the findings are the vigil sample's (Pulse ISA F67): the line says what is live and what is not.
  if (sample) return `${countWord(d.trees.length, "long-running tree")} on this machine, read live. The findings below are a sample until the watchers run.`;
  if (d.findings.length === 0) return `Nothing looks wrong across ${d.trees.length} long-running trees`;
  const counts = new Map<string, number>();
  for (const f of d.findings) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const parts = [...counts].sort((a, b) => rankOf(a[0]) - rankOf(b[0]) || b[1] - a[1]).map(([k, n]) => `${n} ${KIND_PHRASE[k] ?? k}`);
  const shown = parts.slice(0, 2).join(", ");
  const more = parts.length > 2 ? ` and ${parts.length - 2} more ${parts.length - 2 === 1 ? "kind" : "kinds"}` : "";
  if (calm) return `${d.findings.length} ${d.findings.length === 1 ? "thing" : "things"} found on this machine to review: ${shown}${more}`;
  return `${d.findings.length} ${d.findings.length === 1 ? "thing needs" : "things need"} a look: ${shown}${parts.length > 2 ? ` and ${parts.length - 2} more ${parts.length - 2 === 1 ? "kind" : "kinds"}` : ""}`;
}

const ownerName = (o: Owner) => o.kind === "service" ? o.label : o.kind === "session" ? (o.session ? `session ${o.session.slice(0, 8)}` : "session helper") : o.kind === "dead-session" ? `session ${o.session.slice(0, 8)}` : o.kind === "terminal" ? o.tty : "—";

/**
 * What each finding kind means, in a sentence, beside the counts so the first view says what the work is before it names
 * a single process (Pulse ISA F67: the Findings card was one ring beside a wide empty field).
 */
const KIND_HELP: Record<string, string> = {
  overrun: "Ran past the time its owner allows.",
  idle: "Still running but doing nothing for a while.",
  unowned: "No session, service or terminal claims it; often left behind by a window that closed.",
  "dead-session": "Started by an assistant session that has ended.",
  straggler: "Outlived the job that started it.",
  "blind-reader": "A Vigil reader that has stopped seeing its source.",
  "workflow-overdue": "A scheduled workflow later than its usual finish.",
  "workflow-abandoned": "A workflow run that never wrote its finish.",
};

/**
 * `calm`: the watcher page's first view on a fresh install (components/watcher/calm.ts), where every alarm colour draws
 * in a calm accent. The words and counts stay the machine's own.
 */
export function RunningWork({ calm = false }: { calm?: boolean }) {
  const { data, isError } = useApi<Scan>("/api/vigil/running", { refetchInterval: 30_000, staleTime: 10_000 });
  const sample = data && data.available !== false ? partSample(data, "findings") : null;

  if (isError || !data || data.available === false) {
    return <QuietState tone={isError ? "warn" : "quiet"} title={isError ? "The running scan is unavailable" : data?.reason ?? "Scanning the long-running work"} body={isError ? "Long-running work draws here again when Pulse answers." : "Everything running 30 minutes or more draws here in a moment."} />;
  }
  return (
    <div data-testid="running-page" className="flex flex-col gap-y-10 min-w-0">
      <p className="font-sans font-light text-[19px] sm:text-[22px] leading-[1.2] text-bone min-w-0 break-words">{verdict(data, calm, sample)}</p>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 min-w-0" data-running-counts>
        {([
          ["Findings", String(data.findings.length), sample ? (data.findings.length ? "a sample until the watchers run" : "sample: nothing stuck or idle") : data.findings.length ? (calm ? "to review" : "need a look") : "nothing found", sample || !data.findings.length ? SERIES[2] : calmTone("var(--warn)", calm), <AlertTriangle key="f" className="w-3.5 h-3.5" />],
          // A first view draws the live count in a cool accent: a count of running work is a reading, not a warning.
          ["Long-running", String(data.trees.length), "trees 30 min or older", calm ? SERIES[1] : SERIES[3], <Activity key="a" className="w-3.5 h-3.5" />],
          ["Processes", data.procs.toLocaleString("en-US"), "on this machine", SERIES[4], <Cpu key="c" className="w-3.5 h-3.5" />],
          ["Scanned", hhmm(data.generated_at), data.verdicts_at ? "Vigil verdicts " + hhmm(data.verdicts_at) : "The watchers judge it on their first run", SERIES[5], <Server key="s" className="w-3.5 h-3.5" />],
        ] as Array<[string, string, string, string, ReactNode]>).map(([k, v, sub, c, ic]) => (
          <div key={k} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-pewter leading-tight"><span style={{ color: c }}>{ic}</span>{k}</div>
            <div className="font-sans font-light text-[28px] leading-tight tabular-nums" style={{ color: c }}>{v}</div>
            <div className="text-[12.5px] font-semibold text-ash leading-snug break-words">{sub}</div>
          </div>
        ))}
      </div>
      <OwnerStrip trees={data.trees} calm={calm} />

      <Findings findings={data.findings} calm={calm} sample={sample} />

      {/* The processes themselves (commands and pids) sit one click down: the first view says what the work is and who
          owns it, in words, and the machine's own process records open on request (Pulse ISA F67). */}
      {data.trees.length > 0 && (
        <details className="group min-w-0" data-process-tables>
          <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer inline-flex items-center gap-2 text-[14px] font-semibold text-ash hover:text-halo">
            <ChevronRight aria-hidden className="w-4 h-4 shrink-0 transition-transform group-open:rotate-90" />
            Show the {data.trees.length} long-running {data.trees.length === 1 ? "process" : "processes"}, with their commands
          </summary>
          <div className="flex flex-col gap-y-10 pt-6 min-w-0">
            {GROUPS.map((g) => {
              const rows = data.trees.filter((t) => t.owner.kind === g.key);
              if (rows.length === 0) return null;
              return <OwnerTable key={g.key} group={g} rows={rows} maxAge={Math.max(...data.trees.map((t) => t.ageS))} maxCpu={Math.max(...data.trees.map((t) => t.cpuS))} calm={calm} />;
            })}
          </div>
        </details>
      )}
    </div>
  );
}

/** One owner group's long-running trees: age and CPU drawn as bars on scales shared by every group, the longest
 *  lists folded after TABLE_FIRST rows behind "Show all". A phone reads each tree as a short card. */
function OwnerTable({ group: g, rows, maxAge, maxCpu, calm = false }: { group: (typeof GROUPS)[number]; rows: Tree[]; maxAge: number; maxCpu: number; calm?: boolean }) {
  const [all, setAll] = useState(false);
  const color = calmTone(GROUP_COLOR[g.key] ?? SERIES[1], calm);
  const shown = all ? rows : rows.slice(0, TABLE_FIRST);
  const cpuTotal = rows.reduce((n, t) => n + t.cpuS, 0);
  return (
    <Region name={"owner-" + g.key} accent={color} title={`${g.title} (${rows.length})`} icon={<g.icon className="w-4 h-4" />} meta={cpu(cpuTotal) + " CPU between them"}>
      <ul className="sm:hidden flex flex-col divide-y divide-[color:var(--line-1)] min-w-0" data-owner-cards>
        {shown.map((t) => (
          <li key={t.pid} className="py-2 flex flex-col gap-1 min-w-0">
            <span data-literal className="font-mono text-[13px] text-bone [overflow-wrap:anywhere]">{t.command}{t.idle ? <span className="ml-2 font-sans font-semibold text-pewter">(idle)</span> : null}</span>
            <span className="text-[12.5px] font-semibold text-ash [overflow-wrap:anywhere]">{ownerName(t.owner)} · {t.pids?.length ?? OBSERVER_MASK} · pid {t.pid}</span>
            <span className="flex flex-wrap gap-x-4 gap-y-1"><Gauge value={t.ageS} max={maxAge} color={color} text={age(t.ageS)} /><Gauge value={t.cpuS} max={maxCpu} color="var(--hand)" text={cpu(t.cpuS) + " CPU"} /></span>
          </li>
        ))}
      </ul>
      <div className="hidden sm:block overflow-x-auto min-w-0">
        <table className="w-full text-[13px]">
          <thead><tr className="text-left text-[12.5px] text-pewter border-b border-line-1"><th className="py-1.5 pr-4 font-semibold">Command</th><th className="py-1.5 pr-4 font-semibold">Owner</th><th className="py-1.5 pr-4 font-semibold">Age</th><th className="py-1.5 pr-4 font-semibold">CPU</th><th className="py-1.5 font-semibold">Processes</th></tr></thead>
          <tbody>
            {shown.map((t) => (
              <tr key={t.pid} className="border-b border-line-1 text-ash">
                <td data-literal className="py-2 pr-4 font-mono text-bone [overflow-wrap:anywhere] min-w-[200px]">{t.command}{t.idle ? <span className="ml-2 font-sans font-semibold text-pewter">(idle)</span> : null}</td>
                <td className="py-2 pr-4 font-semibold [overflow-wrap:anywhere] min-w-[110px]"><span className="inline-flex items-center gap-2 min-w-0"><span aria-hidden className="block w-1.5 h-1.5 rounded-full shrink-0" style={{ background: color }} />{ownerName(t.owner)}</span></td>
                <td className="py-2 pr-4"><Gauge value={t.ageS} max={maxAge} color={color} text={age(t.ageS)} /></td>
                <td className="py-2 pr-4"><Gauge value={t.cpuS} max={maxCpu} color="var(--hand)" text={cpu(t.cpuS)} /></td>
                <td className="py-2 font-mono text-[12.5px] text-pewter whitespace-nowrap">{t.pids?.length ?? OBSERVER_MASK} · pid {t.pid}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > TABLE_FIRST && (
        <button type="button" data-expander={"owner-" + g.key} aria-expanded={all} onClick={() => setAll((v) => !v)}
          className="self-start text-[13px] font-semibold text-ash hover:text-halo transition-colors cursor-pointer bg-transparent border-0 p-0">
          {all ? "Show the first " : "Show all "}<span className="font-mono font-normal text-[12.5px]">{all ? TABLE_FIRST : rows.length}</span>
        </button>
      )}
    </Region>
  );
}

/** Findings as a ranked index list: sharpest kinds first, oldest first within a kind, grouped under a
 *  caption per kind. Each row opens to the detail, the owner and the command to look with. */
function Findings({ findings, calm = false, sample = null }: { findings: Finding[]; calm?: boolean; sample?: SampleTag | null }) {
  const [all, setAll] = useState(false);
  // the list names processes by their commands, so it opens on request; the counts by kind stand in the first view
  const [open, setOpen] = useState(false);
  const sorted = findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rankOf(a.f.kind) - rankOf(b.f.kind) || a.f.kind.localeCompare(b.f.kind) || (b.f.ageS ?? 0) - (a.f.ageS ?? 0) || a.i - b.i);
  const visible = all ? sorted : sorted.slice(0, FIRST);
  const groups: { kind: string; rows: typeof sorted }[] = [];
  for (const r of visible) {
    const g = groups[groups.length - 1];
    if (g && g.kind === r.f.kind) g.rows.push(r);
    else groups.push({ kind: r.f.kind, rows: [r] });
  }
  const totalOf = (k: string) => findings.filter((f) => f.kind === k).length;
  const sharp = findings.filter((f) => rankOf(f.kind) < 2).length;

  return (
    <section className="contents" {...sampledScope(sample)}>
    <Region name="running-findings" accent={sample ? SERIES[2] : calmTone("var(--warn)", calm)} title="Findings" icon={<AlertTriangle className="w-4 h-4" />} meta={findings.length ? (calm ? `${findings.length} found` : `${findings.length} · ${sharp} sharp`) : "0"}
      actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      {findings.length === 0 ? (
        <QuietState tone="good" title="Nothing found" body="No stuck jobs, idle or unowned work, dead-session leftovers, blind Vigil readers, or overdue workflow runs." />
      ) : (
        <>
          {(() => { const parts: Part[] = [...new Set(findings.map((f) => f.kind))].map((k) => ({ key: k, label: KIND_LABEL[k] ?? k, value: totalOf(k), color: calmTone(KIND_COLOR[k] ?? SERIES[1], calm) })).sort((a, b) => b.value - a.value);
            return (
              <div className="grid grid-cols-1 lg:grid-cols-[auto_minmax(0,1fr)] items-center gap-x-10 gap-y-5 min-w-0" data-finding-kinds>
                <Donut name="running-findings" parts={parts} size={132} thickness={16} centre={findings.length} sub={calm ? "found" : sharp + " sharp"} label={`${findings.length} findings, ${sharp} ranked above abandoned workflow runs; by kind: ` + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
                <ul className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-3 min-w-0 m-0 p-0 list-none" data-finding-help>
                  {parts.map((p) => (
                    <li key={p.key} className="flex items-start gap-2.5 min-w-0">
                      <span aria-hidden className="block w-2.5 h-2.5 rounded-[3px] shrink-0 mt-[5px]" style={{ background: p.color }} />
                      <span className="flex flex-col gap-0.5 min-w-0">
                        <span className="flex items-baseline gap-2"><span className="text-[14px] font-semibold text-halo">{p.label}</span><span className="font-mono text-[12.5px] text-ash tabular-nums">{p.value}</span></span>
                        <span className="text-[13px] font-medium leading-snug text-ash break-words">{KIND_HELP[p.key] ?? "Worth a look."}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ); })()}
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-expander="findings"
            className="self-start inline-flex items-center gap-2 text-[13.5px] font-semibold text-ash hover:text-halo transition-colors cursor-pointer bg-transparent border-0 p-0">
            <ChevronRight aria-hidden className={"w-4 h-4 shrink-0 transition-transform " + (open ? "rotate-90" : "")} />
            {open ? "Hide the findings" : "Show the " + findings.length + " " + (findings.length === 1 ? "finding" : "findings")}
          </button>
          {open && <div className="flex flex-col gap-y-3 min-w-0">
            {groups.map((g) => (
              <div key={g.kind} className="min-w-0">
                <p className="text-[12.5px] font-semibold text-pewter mb-0.5">
                  {KIND_LABEL[g.kind] ?? g.kind} <span className="font-mono font-normal text-[12px]">{totalOf(g.kind)}</span>
                </p>
                <ul className="grid gap-x-10 xl:grid-cols-2 min-w-0">
                  {g.rows.map(({ f, i }) => (
                    <li key={`${f.kind}-${f.pid ?? f.title}-${i}`} className="min-w-0">
                      <details className="group min-w-0">
                        <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer min-w-0 rounded-[2px] hover:bg-surface-1" title={f.detail}>
                          <span className="grid gap-x-2 gap-y-0.5 min-h-[28px] py-1 sm:py-0 items-center min-w-0 grid-cols-[10px_minmax(0,1fr)] sm:grid-cols-[10px_minmax(0,1fr)_auto]">
                            <span aria-hidden className="block w-[3px] rounded-[1px] row-span-2 sm:row-span-1 self-center" style={rankOf(f.kind) === 0 ? { height: 16, background: "var(--halo)", boxShadow: "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" } : rankOf(f.kind) === 1 ? { height: 11, background: "var(--ash)" } : { height: 7, background: "var(--slate)" }} />
                            <span className={"min-w-0 text-[14.5px] leading-snug break-words sm:truncate " + (rankOf(f.kind) === 0 ? "font-semibold text-halo" : "font-medium text-ash")}>{f.title}</span>
                            {f.ageS !== null && <span className="font-mono text-[12.5px] text-pewter whitespace-nowrap">{age(f.ageS)}</span>}
                          </span>
                        </summary>
                        <div className="pl-[18px] pb-2 pt-0.5 flex flex-col gap-1 min-w-0">
                          <p className="text-[14px] font-medium text-bone [overflow-wrap:anywhere]">{f.detail}</p>
                          <p className="text-[12.5px] font-semibold text-pewter break-words">
                            Owner: {f.owner}{f.pid ? <> · pid <span className="font-mono font-normal text-[12px] text-ash">{f.pid}</span></> : ""} · Look: <code data-literal className="font-mono font-normal text-[12.5px] text-ash [overflow-wrap:anywhere]">{f.look}</code>
                          </p>
                        </div>
                      </details>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>}
          {open && findings.length > FIRST && (
            <button
              type="button"
              onClick={() => setAll((v) => !v)}
              className="mt-3 self-start text-[13px] font-semibold text-ash hover:text-halo transition-colors cursor-pointer bg-transparent border-0 p-0"
            >
              {all ? "Show the first " : "Show all "}<span className="font-mono font-normal text-[12.5px]">{all ? FIRST : findings.length}</span>
            </button>
          )}
        </>
      )}
    </Region>
    </section>
  );
}

/** The long-running trees by owner as one bar, each owner group in its colour. */
function OwnerStrip({ trees, calm = false }: { trees: Tree[]; calm?: boolean }) {
  const parts: Part[] = GROUPS.map((g) => ({ key: g.key, label: g.title, value: trees.filter((t) => t.owner.kind === g.key).length, color: calmTone(GROUP_COLOR[g.key] ?? SERIES[1], calm) })).filter((p) => p.value > 0);
  if (parts.length === 0) return null;
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div className="flex flex-col gap-2 min-w-0" data-owner-strip>
      <span className="text-[12.5px] font-semibold text-pewter">Who owns the {total} long-running trees</span>
      <div role="img" aria-label={"Long-running trees by owner: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} className="flex rounded-full overflow-hidden gap-[2px] h-[12px]" style={{ background: "var(--lead)" }}>
        {parts.map((p) => <span key={p.key} title={p.label + " " + p.value} style={{ width: (p.value / total) * 100 + "%", minWidth: 3, background: p.color }} />)}
      </div>
      <Legend parts={parts} />
    </div>
  );
}
