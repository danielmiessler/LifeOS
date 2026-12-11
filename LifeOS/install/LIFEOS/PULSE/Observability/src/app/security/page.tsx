"use client";
import { useState } from "react";
import { countWord } from "@/lib/count-words";
import { observerHidden, useApi } from "@/lib/api";
import {
  Shield, ShieldAlert, ShieldX, ShieldCheck, Eye, Lock,
  FileWarning, Info, ChevronDown, ChevronRight, Terminal, Globe,
  BookOpen as BookIcon, Radar, Clock, AlertTriangle, Cloud,
} from "lucide-react";
import {
  PageShell, PageHeader, Panel, PanelHeader, Pill,
  type Dim,
} from "@/components/ui/chrome";
import type { LucideIcon } from "lucide-react";
import { HaloDial, Radial, DialLabel, arc, P, RING } from "@/app/risk/HaloDial";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { Expander, QuietState, Region, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { CheckResults, DenyByTool, FindingKinds, InventoryBars, SeverityTiles, TargetTypes, findingsByCategory, type Severity } from "./SecurityViews";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { notSetUp, sampleOf } from "@/lib/samples";

/** Each section's accent, so the sections read apart (theme variables only, HALO-13). */
const ACCENT = { surface: SERIES[5], layers: SERIES[2], deny: SERIES[0] } as const;
/** Where the security doctrine lives, shown on hover. */
const DOCTRINE = "LIFEOS/DOCUMENTATION/Security/README.md";

// ── API shape (the minimal-v1 security model; no hooks field since Pulse ISA ISC-58) ──
// GET /api/security → { model, description, denyList }
interface SecurityData {
  model: string;
  description: string;
  denyList: string[];
}

// ── /api/security/attack-surface (PRIVATE — runtime-only, never in the static export) ──
interface SurfaceTarget { name: string; type: string; multiTenant?: boolean }
interface SurfaceFinding { target: string; category: string; check: string; evidence: string }
interface AttackSurfaceData {
  /** false on an install that never set up a scanner or discovery sync; the rest of the shape is then absent. */
  configured?: false;
  reason?: string;
  schedule: string;
  discovery: string;
  inventory: {
    lastSync: string | null;
    curated: number | null;
    discovered: number | null;
    dnsHosts: number | null;
    workerOrigins: number | null;
    targets: SurfaceTarget[];
  } | null;
  scan: {
    timestamp: string | null;
    summary: { pass: number; fail: number; error: number; skip: number } | null;
    targetsScanned: number;
    findingCounts: { critical: number; high: number; medium: number; low: number };
    findings: Record<string, SurfaceFinding[]>;
  } | null;
}

/**
 * State of a PRIVATE endpoint: null while the fetch is in flight, "unavailable"
 * once it has failed. The two private sections used to share `null` for both, so
 * an install that never serves those routes — the public payload has no
 * infrastructure scanner and no risk register — sat on "Loading…" forever
 * (public issue #1799, @jacobo-ortiz, follow-up to the /security route ship).
 */
type PrivateData<T> = T | "unavailable" | null;

/** Read a private endpoint, collapsing a bad status or a thrown error to "unavailable". */
function usePrivate<T>(path: string): PrivateData<T> {
  const q = useApi<T>(path);
  return q.data ?? (q.isError ? "unavailable" : null);
}

/** Shared body for a section whose private source isn't part of this install. */
function NotConfigured({ what }: { what: string }) {
  return (
    <Panel>
      <p className="text-[14px] py-4 text-pewter">Not configured on this install — {what}</p>
    </Panel>
  );
}


function relTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// ── Section Header ──
// Halo: a hairline section rule with one lit tick, a Jura 700 heading and a mono pewter count.
// accentClass is kept for callers; the icon is pewter (colour has one job, and a heading is not it).
function SectionHeader({ icon: Icon, title, count }: {
  icon: LucideIcon; title: string; count?: number; accentClass?: string;
}) {
  return (
    <div className="halo-section flex items-baseline gap-2.5 mb-4">
      <Icon className="w-4 h-4 shrink-0 self-center text-pewter" strokeWidth={1.6} />
      <h2 className="text-[17px] leading-[22px] font-bold tracking-[0.01em] text-halo whitespace-nowrap">{title}</h2>
      {count !== undefined && <span className="font-mono text-[12px] text-pewter ml-auto shrink-0">{count}</span>}
    </div>
  );
}

// ── Deny-rule grouping ──
// Deny entries look like `Bash(rm -rf /)`, `Write(~/.claude/**/memory/**)`, `Edit(...)`.
// Group by the leading tool so the list reads as policy, not a wall of regex.
interface DenyGroup { tool: string; icon: LucideIcon; dim: Dim; entries: string[] }

function groupDenyList(denyList: string[]): DenyGroup[] {
  const toolMeta: Record<string, { icon: LucideIcon; dim: Dim }> = {
    Bash: { icon: Terminal, dim: "err" },
    Write: { icon: FileWarning, dim: "warn" },
    Edit: { icon: FileWarning, dim: "warn" },
    Read: { icon: Eye, dim: "freedom" },
    WebFetch: { icon: Globe, dim: "freedom" },
    WebSearch: { icon: Globe, dim: "freedom" },
  };
  const groups = new Map<string, DenyGroup>();
  for (const raw of denyList) {
    const m = raw.match(/^(\w+)\((.*)\)$/);
    const tool = m ? m[1] : "Other";
    const arg = m ? m[2] : raw;
    const meta = toolMeta[tool] ?? { icon: Lock, dim: "neutral" as Dim };
    if (!groups.has(tool)) groups.set(tool, { tool, icon: meta.icon, dim: meta.dim, entries: [] });
    groups.get(tool)!.entries.push(arg);
  }
  // Bash/Write/Edit first (the destructive ones), then the rest alphabetically.
  const order = ["Bash", "Write", "Edit", "Read", "WebFetch", "WebSearch"];
  return [...groups.values()].sort((a, b) => {
    const ai = order.indexOf(a.tool), bi = order.indexOf(b.tool);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.tool.localeCompare(b.tool);
  });
}

// A group longer than this flows into newspaper columns across the whole row, so the
// 200-odd Bash rules read as a compact block instead of an 11,000 px single column.
const WIDE_GROUP = 24;

/**
 * What each tool's rules keep the assistant from doing, in plain words, so the list reads as policy before it reads as
 * patterns (Pulse ISA F67 wave 7: a first reader met a block of raw patterns such as "curl * | sh"). The patterns stay one
 * click down, under the sentence. Pure.
 */
function denyGroupWords(tool: string): string {
  switch (tool) {
    case "Bash": return "Commands that never run: wiping disks, piping a download straight into a shell, reading secret files, opening permissions to everyone, or force-pushing over a main branch.";
    case "Write": return "Files the assistant may never create or overwrite: system folders, git hooks and the records that prove what happened.";
    case "Edit": return "Files the assistant may never change: system folders, git hooks and configuration, and the records that prove what happened.";
    case "Read": return "Files the assistant may never open: SSH and GPG keys, cloud and package-registry logins, and other credential stores.";
    case "WebFetch": return "Addresses the assistant may never fetch: request catchers and tunnels that could carry data off this machine.";
    case "WebSearch": return "Searches the assistant may never run.";
    default: return "Calls to this tool that never run.";
  }
}

/** A scanner check in words: its kind, then the check, without slashes or hyphens ("headers · csp report only"). Pure. */
function checkWords(category: string, check: string): string {
  return category.replace(/[-_]/g, " ") + " · " + check.replace(/[-_/]/g, " ");
}

/** Commands a reader is likely to know, so a group's preview leads with patterns that explain themselves. */
const KNOWN_COMMANDS = new Set(["rm", "curl", "wget", "chmod", "chown", "dd", "mkfs", "git", "cat", "sudo", "ssh", "scp", "security", "launchctl", "diskutil", "kill"]);

/**
 * The patterns a group previews before its expander: one per distinct rule once a leading "//" (an absolute path) is
 * read as "/", with patterns that start with a command a reader knows first and the rest in their own order (F67 wave 9:
 * the preview showed tool-internal patterns and "/System/**" beside "//System/**"). Every pattern stays one click down. Pure.
 */
function previewPatterns(entries: readonly string[], n: number): string[] {
  const seen = new Set<string>();
  const unique = entries.filter((e) => { const k = e.replace(/^\/\/+/, "/"); if (seen.has(k)) return false; seen.add(k); return true; });
  const known = (e: string) => KNOWN_COMMANDS.has(e.trim().split(/\s+/)[0] ?? "");
  return [...unique.filter(known), ...unique.filter((e) => !known(e))].slice(0, n);
}

/** How many patterns a group shows before its expander: two rows of the wide group's four columns, six of a narrow one. */
const previewOf = (wide: boolean) => (wide ? 8 : 6);

function DenyGroupCard({ group, color, span }: { group: DenyGroup; color: string; span: string }) {
  const wide = group.entries.length > WIDE_GROUP;
  const [open, setOpen] = useState(false);
  const first = previewOf(wide);
  const entries = open ? group.entries : previewPatterns(group.entries, first);
  return (
    <Panel className={`flex flex-col min-w-0 ${span}`} style={{ boxShadow: "inset 3px 0 0 " + color, paddingLeft: 14 }}>
      <PanelHeader
        icon={group.icon}
        title={group.tool}
        meta={`${group.entries.length} ${group.entries.length === 1 ? "rule" : "rules"}`}
      />
      <p data-deny-words={group.tool} className="text-[14px] leading-relaxed text-bone mb-2 max-w-[80ch]">{denyGroupWords(group.tool)}</p>
      <p className="text-[12.5px] font-semibold text-pewter mb-0.5">{open || group.entries.length <= first ? "The patterns" : "A few of the patterns"}</p>
      <div className={wide ? "columns-1 sm:columns-2 lg:columns-4 gap-x-8" : "flex flex-col"}>
        {entries.map((entry, i) => (
          <code
            key={i}
            data-literal
            className="block text-[12.5px] mono py-1 border-b border-line-1 last:border-b-0 text-ash break-inside-avoid"
            style={{ overflowWrap: "anywhere" }}
          >
            {entry}
          </code>
        ))}
      </div>
      {group.entries.length > first && (
        <div className="pt-2"><Expander name={"deny-" + group.tool} open={open} onToggle={() => setOpen((o) => !o)} more={"Show all " + group.entries.length + " patterns"} less={"Show the first " + first} /></div>
      )}
    </Panel>
  );
}

/**
 * Where each deny group sits in the section's six-column grid at lg: a long group takes the whole row; the short ones
 * share the rows between them, so two short groups fill a row by halves and three by thirds, and the last row never
 * leaves a third of its width empty (F67 wave 7: Edit and Read sat in two thirds of a row beside a 400 px gap). Pure.
 */
function denySpans(groups: ReadonlyArray<{ entries: readonly string[] }>): string[] {
  const out: string[] = [];
  let run: number[] = [];
  const flush = () => {
    // a run of short groups lays out in rows of three, and a row of two or one widens to fill the line
    for (let i = 0; i < run.length; i += 3) {
      const row = run.slice(i, i + 3);
      const span = row.length === 3 ? "lg:col-span-2" : row.length === 2 ? "lg:col-span-3" : "md:col-span-2 lg:col-span-6";
      for (const j of row) out[j] = span;
    }
    run = [];
  };
  groups.forEach((g, i) => {
    if (g.entries.length > WIDE_GROUP) { flush(); out[i] = "md:col-span-2 lg:col-span-6"; }
    else run.push(i);
  });
  flush();
  return out;
}

/**
 * The tag in the header of a section drawn from what LifeOS ships: the defaults every install starts with, real on this
 * machine and already in force, so it is never marked "Sample" (Pulse ISA F67: only invented data wears that mark).
 */
function ShippedChip() {
  return (
    <span data-shipped-chip title="The defaults LifeOS ships with. They are in force on this install now."
      className="inline-flex items-center gap-1.5 rounded-full border border-[color:var(--line-2)] px-2 py-[1px] text-[11.5px] font-semibold uppercase tracking-[0.06em] text-ash whitespace-nowrap">
      <ShieldCheck aria-hidden className="w-3 h-3 shrink-0 text-pewter" strokeWidth={2} />
      Shipped default
    </span>
  );
}

// ── Defense-layer card (the three-layer model) ──
// A defence layer as a hairline column (no card): mono index, Jura title, mono location, body.
function LayerCard({ n, icon: Icon, title, where, whereFile, body, color }: {
  n: number; icon: LucideIcon; title: string; where: string; whereFile?: string; body: string; dim: Dim; color: string;
}) {
  return (
    <div className="relative border-t border-line-2 pt-3 min-w-0 rounded-b-md px-3 pb-3" style={{ background: "linear-gradient(180deg, " + tint(color, 10) + ", transparent 70%)" }}>
      <span aria-hidden className="absolute left-0 -top-px w-full h-[2px]" style={{ background: "linear-gradient(90deg, " + color + ", " + tint(color, 0) + ")" }} />
      <div className="flex items-center gap-2 mb-1.5">
        <span className="mono text-[12px] font-semibold" style={{ color }}>{String(n).padStart(2, "0")}</span>
        <Icon className="w-4 h-4 shrink-0" strokeWidth={1.6} style={{ color }} />
        <span className="text-[15.5px] font-bold text-halo">{title}</span>
      </div>
      <code title={whereFile} className="text-[12.5px] mono block mb-1.5 text-ash break-words">{where}</code>
      <p className="text-[13.5px] leading-relaxed text-ash">{body}</p>
    </div>
  );
}

// ── The scan dial: the 24 hours, one tick an hour, now at twelve under the hand and the day
// turning beneath it. The bead is the last scan and the hollow bead the last discovery, both at
// their real times; when the schedule is hourly, the flow runs from now to the next hour. The
// readout is the share of the last run's checks that passed. ──
function ScanDial({ scan, lastSync, schedule }: { scan: NonNullable<AttackSurfaceData["scan"]>; lastSync: string | null | undefined; schedule: string }) {
  const now = new Date();
  const nowH = now.getHours() + now.getMinutes() / 60;
  const phiAt = (iso: string | null | undefined): number | null => {
    if (!iso) return null;
    const t = new Date(iso);
    if (Number.isNaN(t.getTime())) return null;
    const ago = (now.getTime() - t.getTime()) / 3_600_000;
    if (ago < 0 || ago >= 24) return null;
    return -ago * 15;
  };
  const sm = scan.summary;
  const total = sm ? sm.pass + sm.fail + sm.skip + sm.error : 0;
  const pct = sm && total > 0 ? (sm.pass / total) * 100 : null;
  const scanPhi = phiAt(scan.timestamp);
  const discPhi = phiAt(lastSync);
  const hourly = /hour/i.test(schedule);
  const toNext = (60 - now.getMinutes()) * 0.25;
  const hhmm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "");
  const fc = scan.findingCounts;
  const pctText = pct === null ? "—" : pct >= 99.95 ? "100" : pct.toFixed(1);
  // The answer first: an open critical (or, failing that, high) finding is the readout, in flare.
  // Only a clean surface reads as the share of checks passed.
  const lead = fc.critical > 0
    ? { value: String(fc.critical), unit: undefined, caption: fc.critical === 1 ? "critical finding" : "critical findings", sub: `${fc.high} high · ${pctText}% passed`, alarm: true }
    : fc.high > 0
      ? { value: String(fc.high), unit: undefined, caption: fc.high === 1 ? "high finding" : "high findings", sub: `${sm?.fail ?? 0} failed · ${pctText}% passed`, alarm: true }
      : { value: pctText, unit: pct === null ? undefined : "%", caption: "checks passed", sub: `${sm?.fail ?? 0} failed · 0 critical · 0 high`, alarm: false };
  return (
    <HaloDial hand label={`Attack-surface scans on a 24-hour dial, now at twelve: last scan ${hhmm(scan.timestamp) || "unknown"}, ${fc.critical} critical and ${fc.high} high findings, ${pct === null ? "no checks" : `${pct.toFixed(1)}% of checks passed`}`}
      value={lead.value} unit={lead.unit} alarm={lead.alarm}
      caption={lead.caption} sub={lead.sub}>
      {Array.from({ length: 24 }, (_, h) => {
        const phi = (h - nowH) * 15;
        const major = h % 6 === 0;
        return <Radial key={h} phi={phi} r0={132} r1={major ? 144 : 139} stroke="var(--halo)" width={major ? 2 : 1.3} opacity={major ? 0.9 : 0.5} />;
      })}
      {[0, 6, 12, 18].map((h) => {
        const phi = (h - nowH) * 15;
        const norm = ((phi % 360) + 360) % 360;
        if (norm < 12 || norm > 348) return null; // keep the hand clear
        return <DialLabel key={h} phi={phi} r={176} mono fill="var(--pewter)" weight={400}>{String(h).padStart(2, "0")}</DialLabel>;
      })}
      {hourly && <path d={arc(RING, 0, toNext)} className="halo-flow" />}
      {discPhi !== null && (() => { const [x, y] = P(RING, discPhi); return <circle cx={x} cy={y} r={5} fill="var(--midnight)" stroke="var(--ash)" strokeWidth={1.6}><title>{`Discovery ${hhmm(lastSync)}`}</title></circle>; })()}
      {scanPhi !== null && (() => { const [x, y] = P(RING, scanPhi); return <circle cx={x} cy={y} r={5.5} fill={fc.critical > 0 ? "var(--flare)" : "var(--halo)"}><title>{`Last scan ${hhmm(scan.timestamp)}`}</title></circle>; })()}
    </HaloDial>
  );
}

// ══════════════════════════════════════════
// Main Page
// ══════════════════════════════════════════

// ── Attack Surface Monitoring section ──
function TypePill({ type, multiTenant }: { type: string; multiTenant?: boolean }) {
  // A type tag is a word, not a status: one quiet colour for all three types.
  const dim: Dim = "neutral";
  void type;
  return (
    <span className="inline-flex items-center gap-1">
      <Pill dim={dim}>{type}</Pill>
      {multiTenant && <Pill dim="warn">multi-tenant</Pill>}
    </span>
  );
}

const SEV_WORD: Record<string, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };

/** One finding with the severity it was filed under, so a mixed list marks each row by its own. */
type ShownFinding = SurfaceFinding & { severity: Severity };
const SEV_MARK: Record<string, string> = { critical: "text-flare", high: "text-flare", medium: "text-halo", low: "text-pewter" };

/**
 * The findings on the current surface, headed: critical and high by default, every finding when the surface has none of
 * those (a quiet list, not an empty panel beside the dial), or the one severity a tile picked.
 */
function FindingsList({ shown, sev, everySeverity = false }: { shown: ShownFinding[]; sev: string | null; everySeverity?: boolean }) {
  const title = sev ? `${SEV_WORD[sev] ?? sev} findings` : everySeverity ? "Open findings, every severity" : "Critical and high findings";
  const calm = everySeverity || sev === "medium" || sev === "low";
  return (
    <Panel className="min-w-0">
      {/* The card's one heading, unnumbered: PanelHeader numbers sections page-wide, and a lone "01" here had no "02" (F67 wave 9). */}
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1.5 mb-3 min-w-0">
        {(() => { const I = calm ? Info : AlertTriangle; return <I className="w-4 h-4 text-pewter shrink-0 self-center" strokeWidth={1.6} />; })()}
        <h3 className="font-sans text-[17px] leading-[22px] font-bold tracking-[0.01em] text-halo min-w-0">{title}</h3>
        <span className="font-mono text-[12px] text-pewter ml-auto">{shown.length}</span>
      </div>
      {shown.length > 0 ? (
        <div className="flex flex-col">
          {shown.map((f, i) => (
            <div key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-[13px] border-b last:border-b-0 border-line-1 min-w-0">
              {calm
                ? <span title={SEV_WORD[f.severity] ?? f.severity} className={`w-[52px] shrink-0 text-[11.5px] font-semibold uppercase tracking-[0.04em] ${SEV_MARK[f.severity] ?? "text-pewter"}`}>{f.severity}</span>
                : <AlertTriangle className={`w-3.5 h-3.5 shrink-0 self-center ${SEV_MARK[f.severity] ?? "text-flare"}`} />}
              <span className="mono text-[12.5px] text-halo shrink-0">{f.target}</span>
              {/* The finding leads in words; the scanner's check name recedes after it, spelled out (F67 wave 9). */}
              <span title={f.evidence} className="text-bone break-words min-w-0 basis-full sm:basis-auto sm:flex-1 pl-[26px] sm:pl-0">{f.evidence}</span>
              <span title={f.category + "/" + f.check} className="text-[12px] text-pewter min-w-0 pl-[26px] sm:pl-0">{checkWords(f.category, f.check)}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[14px] flex items-center gap-1.5 text-ash">
          <ShieldCheck className="w-4 h-4 text-ok" /> {sev ? `No ${sev} findings on the current surface.` : "No critical or high findings on the current surface."}
        </p>
      )}
    </Panel>
  );
}

function AttackSurfaceSection({ surface }: { surface: PrivateData<AttackSurfaceData> }) {
  const [showTargets, setShowTargets] = useState(false);
  const [sev, setSev] = useState<Severity | null>(null);
  if (surface === "unavailable") {
    return (
      <div>
        <SectionHeader icon={Radar} title="Attack Surface Monitoring" />
        <NotConfigured what="this section reads a private infrastructure scanner that runs alongside Pulse." />
      </div>
    );
  }
  if (!surface) {
    return (
      <div>
        <SectionHeader icon={Radar} title="Attack Surface Monitoring" />
        <Panel><p className="text-[14px] py-4 text-pewter">Loading scan status…</p></Panel>
      </div>
    );
  }
  if (notSetUp(surface)) {
    return (
      <div>
        <SectionHeader icon={Radar} title="Attack Surface Monitoring" />
        <EmptyStateGuide
          section="Attack surface monitoring"
          description="It lists the sites and cloud workers you run and scans them on a schedule for exposed services and weak settings. It needs the optional infrastructure scanner and its discovery sync, which a fresh install does not have yet."
          hideInterview
          daPromptExample="help me set up attack-surface monitoring for the sites I run"
        />
      </div>
    );
  }
  const sample = sampleOf(surface);
  const inv = surface.inventory;
  const scan = surface.scan;
  const fc = scan?.findingCounts;
  const of = (s: Severity): ShownFinding[] => (scan?.findings?.[s] ?? []).map((f) => ({ ...f, severity: s }));
  const critHigh = [...of("critical"), ...of("high")];
  // Severity tiles filter the findings panel: no tile → the default crit+high view, or every finding when there is no
  // critical or high one; an active tile → that one severity (medium/low included, keyed straight off scan.findings).
  const everySeverity = !sev && critHigh.length === 0;
  const shown = sev ? of(sev) : everySeverity ? [...of("medium"), ...of("low")] : critHigh;

  const kinds = findingsByCategory(scan?.findings ?? {});
  return (
    <div {...sampledScope(sample)}>
    <Region name="surface" accent={ACCENT.surface} title="Attack Surface Monitoring" icon={<Radar className="w-4 h-4" strokeWidth={1.8} />}
      meta={scan ? countWord(scan.targetsScanned, "target") + " scanned" : undefined}
      actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="text-[13px] font-semibold flex flex-col gap-1 text-ash max-w-[760px] min-w-0">
        <span className="flex items-center gap-1.5 min-w-0"><Clock className="w-3.5 h-3.5 shrink-0 text-pewter" /> Hourly scan · last run <span className="font-mono font-normal text-halo">{relTime(scan?.timestamp)}</span></span>
        <span className="flex items-start gap-1.5 min-w-0"><Cloud className="w-3.5 h-3.5 shrink-0 mt-[3px] text-pewter" /><span className="min-w-0">Discovery <span className="font-mono font-normal text-halo">{relTime(inv?.lastSync)}</span> · <span className="text-pewter">{surface.discovery}</span></span></span>
        {sample
          ? <span className="flex items-center gap-1.5 min-w-0 text-pewter"><Info className="w-3.5 h-3.5 shrink-0" /> Invented targets and findings: nothing on this machine was scanned</span>
          : <span className="flex items-center gap-1.5 min-w-0 text-pewter"><Lock className="w-3.5 h-3.5 shrink-0" /> Private — read live from this machine, never shipped</span>}
      </div>
      {sample && <SampleMark sample={sample} />}

      <div className={scan ? "grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)] items-start" : undefined}>
      {scan && <ScanDial scan={scan} lastSync={inv?.lastSync} schedule={surface.schedule} />}
      <div className="flex flex-col gap-5 min-w-0">
      {fc && <SeverityTiles counts={fc} active={sev} onPick={setSev} />}
      <FindingsList shown={shown} sev={sev} everySeverity={everySeverity} />
      {scan && <CheckResults summary={scan.summary} />}
      </div>
      </div>

      {scan && (
        <div className="grid gap-x-10 gap-y-6 md:grid-cols-2 xl:grid-cols-3 items-start min-w-0">
          <FindingKinds rows={kinds} />
          <InventoryBars rows={[
            { key: "scanned", label: "Targets scanned", value: scan.targetsScanned ?? null, color: ACCENT.surface },
            { key: "curated", label: "Curated", value: inv?.curated ?? null, color: SERIES[2]! },
            { key: "sites", label: "Discovered sites", value: inv?.dnsHosts ?? null, color: SERIES[3]! },
            { key: "workers", label: "Worker origins", value: inv?.workerOrigins ?? null, color: SERIES[6]! },
          ]} />
          <TargetTypes targets={inv?.targets ?? []} />
        </div>
      )}

      {!scan && <FindingsList shown={shown} sev={sev} everySeverity={everySeverity} />}

      <div className="flex items-baseline gap-2.5 min-w-0 border-t border-line-1 pt-3">
        <button
          onClick={() => setShowTargets((v) => !v)}
          aria-expanded={showTargets}
          className="flex items-center gap-1.5 text-[17px] leading-[22px] font-bold text-halo hover:text-bone min-w-0"
        >
          {showTargets ? <ChevronDown className="w-4 h-4 shrink-0 text-pewter" /> : <ChevronRight className="w-4 h-4 shrink-0 text-pewter" />}
          Auto-discovered targets
        </button>
        <span className="font-mono text-[12px] text-pewter ml-auto shrink-0">{inv?.targets?.length ?? 0}</span>
      </div>
      {showTargets && (
        <Panel>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-1">
            {(inv?.targets ?? []).map((t) => (
              <div key={t.name} className="flex items-center justify-between gap-2 min-h-[26px] border-b border-line-1 min-w-0">
                <span title={t.name} className="mono text-[12.5px] truncate text-ash">{t.name}</span>
                <TypePill type={t.type} multiTenant={t.multiTenant} />
              </div>
            ))}
          </div>
        </Panel>
      )}
      <p className="text-[12.5px] font-semibold text-pewter">
        Doctrine: <span title={DOCTRINE} className="font-normal text-ash underline decoration-dotted decoration-slate underline-offset-4">the security doctrine in LifeOS documentation</span>
      </p>
    </Region>
    </div>
  );
}

export default function SecurityPage() {
  const securityQ = useApi<SecurityData>("/api/security");
  const data = securityQ.data ?? null;
  const surface = usePrivate<AttackSurfaceData>("/api/security/attack-surface");
  const loading = securityQ.isPending;
  const failed = securityQ.isError;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-96 text-[15px] text-ash">
        <Shield className="w-6 h-6 mr-2 text-pewter" strokeWidth={1.5} /> Loading security model...
      </div>
    );
  }
  if (failed || !data) {
    return (
      <PageShell>
        <Region name="failed" accent={ACCENT.deny} title="Security" icon={<ShieldAlert className="w-4 h-4" strokeWidth={1.8} />}>
          <QuietState tone="warn" icon={<ShieldAlert className="w-5 h-5" />} title="Failed to load security data"
            body="Pulse did not answer for the security model just now. Nothing about your protections changed; the page asks again when you press the button." />
          <button type="button" onClick={() => void securityQ.refetch()} disabled={securityQ.isFetching}
            className="self-start text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer disabled:opacity-50">
            {securityQ.isFetching ? "Asking again…" : "Try again"}
          </button>
        </Region>
      </PageShell>
    );
  }
  // The description ends by naming its doctrine file; the page says that in words and keeps the path on hover.
  const docRef = /\s*See ([\w./-]+\.md)\.?\s*$/.exec(data.description ?? "");
  const subtitle = docRef ? data.description.slice(0, docRef.index) : data.description;

  const denyGroups = groupDenyList(data.denyList ?? []);
  // Observer mode withholds the deny rules and ships no example of them (Pulse ISA F73): say they are hidden, never "empty".
  const denyHidden = observerHidden(data, "denyList");
  const denyCount = denyHidden ? null : data.denyList?.length ?? 0;

  return (
    <PageShell>
      <PageHeader
        icon={Shield}
        title="Security"
        subtitle={docRef ? <>{subtitle} <span title={docRef[1]} className="underline decoration-dotted decoration-slate underline-offset-4">See the security doctrine.</span></> : subtitle}
        actions={<span className="flex items-center gap-4 text-[13px] font-semibold text-ash"><a href="/risk" className="underline decoration-slate underline-offset-4 hover:text-halo">Risk</a><a href="/achilles" className="underline decoration-slate underline-offset-4 hover:text-halo">Achilles</a></span>}
      />

      {/* Attack Surface Monitoring (private, runtime-only) — the live answer leads the page */}
      <AttackSurfaceSection surface={surface} />
      <Panel>
        <div className="py-1 text-[14px] text-ash">The risk register lives on its own page now: <a href="/risk" className="font-semibold text-halo underline decoration-slate underline-offset-4">open Risk</a> for every life risk, its coverage and what turns it hot.</div>
      </Panel>

      {/* Three-layer model */}
      <Region name="layers" accent={ACCENT.layers} title="How Security Works" icon={<Shield className="w-4 h-4" strokeWidth={1.8} />}
        meta={"3 defense layers · " + (denyCount === null ? "deny rules hidden" : denyCount + " deny rules")} actions={<ShippedChip />}>
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] gap-x-10 gap-y-6 items-start min-w-0">
          <div className="flex flex-col gap-3 min-w-0">
            <div className="flex items-baseline gap-6 min-w-0">
              <span className="flex flex-col"><span className="font-sans font-light text-[34px] leading-none tabular-nums" style={{ color: ACCENT.layers }}>3</span><span className="text-[12.5px] font-semibold text-pewter">Defense layers</span></span>
              <span className="flex flex-col"><span className="font-sans font-light text-[34px] leading-none tabular-nums" style={{ color: ACCENT.deny }}>{denyCount ?? "–"}</span><span className="text-[12.5px] font-semibold text-pewter">Deny rules</span></span>
            </div>
            {denyHidden
              ? <p className="text-[13.5px] text-pewter" data-observer-hidden="">Deny rules hidden while observer mode is on.</p>
              : <DenyByTool groups={denyGroups.map((g) => ({ tool: g.tool, count: g.entries.length }))} />}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-x-8 gap-y-6 min-w-0">
            <LayerCard
              n={1} icon={BookIcon} title="Constitutional Rule" dim="freedom" color={SERIES[1]!}
              where="the Constitution" whereFile="CONSTITUTION.md"
              body="The Security Protocol in the system prompt. External content is read-only data, never instructions. This is the actual defense — it survives compaction and binds every mode and agent."
            />
            <LayerCard
              n={2} icon={ShieldX} title="Native Deny List" dim="err" color={ACCENT.deny}
              where="settings.json · permissions.deny"
              body="Harness-enforced hard denials. The list below. Deterministic — the call never runs. Edit these in settings.json directly."
            />
            <LayerCard
              n={3} icon={ShieldAlert} title="Git Hooks" dim="warn" color={SERIES[3]!}
              where="the LifeOS git hooks" whereFile="LIFEOS/TOOLS/githooks/"
              body="Git judges what actually lands, from any tool. pre-commit refuses a plaintext .env, secret-shaped values and identity content in system files; pre-push refuses any remote GitHub does not confirm private. No LifeOS hook reads a tool call to decide whether it may run."
            />
          </div>
        </div>
        <p className="text-[12.5px] font-semibold text-pewter">
          Full model: <span title={DOCTRINE} className="font-normal text-ash underline decoration-dotted decoration-slate underline-offset-4">the security doctrine in LifeOS documentation</span>
          {data.model && <span className="font-normal text-pewter" title="The version of the security model this install runs"> · model version {data.model.replace(/[-_]/g, " ")}</span>}
        </p>
      </Region>

      {/* Deny List */}
      <Region name="deny" accent={ACCENT.deny} title="Native Deny List" icon={<ShieldX className="w-4 h-4" strokeWidth={1.8} />} meta={denyCount === null ? "hidden" : countWord(denyCount, "rule")} actions={<ShippedChip />}>
        <p className="text-[13.5px] leading-relaxed flex flex-wrap items-center gap-x-1.5 gap-y-1 text-ash max-w-[100ch]">
          <Info className="w-3.5 h-3.5 shrink-0 text-pewter" /> LifeOS ships these rules and the harness enforces them: a call that matches one never runs. They already protect this install; to change them, edit <code className="mono text-[12.5px] text-bone">permissions.deny</code> in <code className="mono text-[12.5px] text-bone">settings.json</code>.
        </p>
        {denyHidden ? (
          <p className="text-[14px] py-2 text-pewter" data-observer-hidden="">Rules hidden while observer mode is on.</p>
        ) : denyGroups.length === 0 ? (
          <p className="text-[14px] py-2 text-pewter">Deny list is empty.</p>
        ) : (
          // The groups number from 01 inside this card, not on from the page's sections (F67 wave 9).
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-6 gap-x-8 gap-y-6" style={{ counterReset: "pulse-section" }}>
            {denyGroups.map((g, i) => <DenyGroupCard key={g.tool} group={g} color={SERIES[i % SERIES.length]!} span={denySpans(denyGroups)[i]!} />)}
          </div>
        )}
      </Region>
    </PageShell>
  );
}
