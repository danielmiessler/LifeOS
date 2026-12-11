"use client";

import { useRef, useState, type ReactNode } from "react";
import { ApiError, useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { notSetUp, own, sampleOf, type SampleTag } from "@/lib/samples";
import { PageShell, PageHeader, Panel, PanelHeader, Pill, StatTile, EmptyState, Gauge, dimColor, type Dim } from "@/components/ui/chrome";
import type { LucideIcon } from "lucide-react";
import {
  Container, Globe, Server, Building2, Cog, Workflow, Terminal, Smartphone, Box,
  LayoutGrid, Activity, ShieldCheck, Shield, DollarSign, FlaskConical, Layers, FolderGit2,
  CheckCircle2, XCircle, MinusCircle, Camera, Hand, Bot, GitCommitHorizontal, Image as ImageIcon,
  FileCode2, KeyRound, Rocket, SlidersHorizontal, Database, CreditCard, ExternalLink,
  ArrowLeft, Plus, Radio, Clock, Link2, AlertTriangle, Gavel,
} from "lucide-react";
import { fmtClock, fmtDate, fmtDateTime } from "@/lib/time";
import { provisionalDim, provisionalSummary, provisionalPill, type ProvisionalMark } from "@/lib/bunker-provisional";
import { Legend, QuietState, Region, Ring, SegmentBar, BAD, GOOD, QUIET, WARN, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { ToneTiles, type Tile } from "@/app/achilles/AchillesViews";
import { CheckResults, SEV_COLOR, SEVERITIES } from "@/app/security/SecurityViews";
import { FeedFailed, plainError } from "@/app/today/sections";
import { plainRegistryText } from "@/lib/plain-text";
import {
  FailBars, FeedFreshness, LaneMatrix, PartsBar, SiteGrid, TierStrip, WorkerBars, agoWords,
  bayKindParts, commitAgeParts, criticalParts, failRows, guardParts, kindParts, probeStatusParts, tierParts, type Feed,
} from "./BunkerViews";

// ── Bunker: the application-harness readout. Each app is a bay with ISA probes. ──

interface Probe {
  isc: string; check: string; status: string; detail: string;
  type?: string; tool?: string; anchors_to?: string; severity?: string; tier?: string; lane?: string; stage?: number;
  // ISC-20: a judged eval row with no earned calibration record (age in days, why, past-the-limit).
  provisional?: ProvisionalMark | null;
}
interface AppSecurity {
  status: "green" | "orange" | "red";
  lastScan: string;
  targets: string[];
  fails: number;
  errors: number;
  failing: { target: string; category: string; check: string; severity: string }[];
}
interface App {
  name: string; type: string; dir: string; isaPath: string; url?: string;
  platform?: string; components?: Record<string, unknown>;
  pass: number; fail: number; skip: number; og: boolean; favicon: boolean; shot: boolean; probes: Probe[];
  lastCommit?: { at: string; subject: string } | null;
  security?: AppSecurity | null;
  tiers?: { code: number; glance: number; judge: number; human: number };
  unspannedFeatures?: string[];
  tierMovement?: { movedDown: number; periodStart: string };
}
interface Snapshot {
  apps: App[];
  summary: { apps: number; green: number; probesPass: number; probesTotal: number; manual: number };
  lastFetch: string | null;
  generatedAt?: string;
  completedAt?: string;
  // Served by modules/bunker.ts since 2026-09-02: true when the monitor's
  // snapshot is missing or older than two cycles. Rendered as a red fault,
  // never as a quiet "pending" — that quiet state hid 0 bays for days.
  stale?: boolean;
  stale_reason?: string;
  // Served with configured false when Bunker was never set up here: a plain reason, no fault.
  configured?: boolean;
  reason?: string;
  // false when the Bunker harness was never deployed on this install: a neutral
  // NOT INSTALLED, not a fault (public issue #2552, @hjbrandt).
  available?: boolean;
}

function st(a: App): "ok" | "down" | "idle" {
  const total = a.pass + a.fail;
  if (total === 0) return "idle";
  return a.fail > 0 ? "down" : "ok";
}
// app/probe status → design-token dimension. ok=ok, down=err, idle=warn.
const stDim = (s: string): Dim => (s === "ok" ? "ok" : s === "down" ? "err" : "warn");
// Halo: the shared table (ok = jade, warn = amber, err = flare, blue/neutral = the instrument's quiet ash).
const dimVar = (d: Dim): string => (d === "neutral" ? "var(--pewter)" : dimColor(d));
// Quiet text links and text buttons: ash, lit halo on hover. Never the old accent blue.
const LINK = "text-ash hover:text-halo transition-colors";
// A section footnote: Jura pewter words, with its numbers in mono (through Mixed).
const FOOT = "text-[12.5px] font-semibold text-pewter pt-2";
/** Words beside mono numbers: Jura 600. Colour comes from the parent. */
const W = ({ children }: { children: ReactNode }) => <span className="font-sans font-semibold text-[12.5px]">{children}</span>;
/** A line that mixes words and numbers: number runs ("10m", "20/30", "5%") in mono, words in Jura. */
function Mixed({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\$?\d[\w.,:/%]*)/).map((part, i) =>
        i % 2 ? <span key={i} className="font-mono font-normal">{part}</span> : part ? <span key={i} className="font-sans font-semibold">{part}</span> : null
      )}
    </>
  );
}
const cap = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t);

// ── Icon vocabulary: every kind of thing in Bunker has one, so the page reads
// at a glance instead of by parsing labels. ──

const TYPE_ICON: Record<string, LucideIcon> = {
  "web-static": Globe,
  "web-service": Server,
  "web-enterprise": Building2,
  worker: Cog,
  pipeline: Workflow,
  cli: Terminal,
  mobile: Smartphone,
};
const typeIcon = (t: string): LucideIcon => TYPE_ICON[t] ?? Box;

const PROBE_KIND_ICON: Record<string, LucideIcon> = {
  bash: Terminal,
  curl: Globe,
  "bun-test": FlaskConical,
  "bun-property": FlaskConical,
  manual: Hand,
  screenshot: Camera,
  eval: Bot,
};

const PLANE_ICON: Record<string, LucideIcon> = {
  QUALITY: FlaskConical,
  OBSERVABILITY: Activity,
  SECURITY: Shield,
  DELIVERY: Rocket,
  CONTROL: SlidersHorizontal,
  IDENTITY: KeyRound,
  DATA: Database,
  COMMERCE: CreditCard,
};

// ── Time helpers ──

const ago = (iso: string | null | undefined): string => {
  if (!iso) return "never"; // null reaches new Date() as epoch 0, "56y ago" (public PR #2570, @hjbrandt)
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "?";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.round(d / 30);
  return mo < 12 ? `${mo}mo ago` : `${Math.round(mo / 12)}y ago`;
};
const clock = (iso: string | null): string => fmtClock(iso);
const host = (u?: string): string => {
  if (!u) return "";
  try { return new URL(u).host.replace(/^www\./, ""); } catch { return u; }
};

// ── Site health (cloud uptime) — fetched ONCE at page level so a bay card can
// show its own uptime without a click, and the roster panel reuses the same data. ──

interface SiteRow { name: string; url: string; state: string; lastCheck: string | null; since: string | null; spark: number[] }
interface SiteHealthData { total: number; red: number; degraded: number; updatedAt: string | null; apps: SiteRow[]; error?: string; configured?: boolean; reason?: string }

const siteDim = (s: string): Dim => (s === "green" ? "ok" : s === "degraded" ? "warn" : "err");

/** The text a failed read shows, matching the old "Error: <message>" strings. */
function errText(e: unknown, bodyError = false): string {
  if (e instanceof ApiError) {
    let msg: string | undefined;
    if (bodyError) { try { msg = JSON.parse(e.body)?.error; } catch { /* non-JSON body */ } }
    return String(new Error(msg ?? "HTTP " + e.status));
  }
  return String(e);
}

/**
 * A polled read whose body may carry an `error` field. Keeps the last good payload while a later
 * read fails or reports an error, and returns the error text beside it. A source never set up draws
 * the shipped sample when one stands in for it (Pulse ISA F67): `d` is then the sample and `sample`
 * its tag, so the panel marks it; with no sample it reads as not configured.
 */
function useCheckedApi<T>(path: string, interval: number): { d: T | null; err: string | null; notConfigured: boolean; reason: string | null; sample: SampleTag | null } {
  const q = useApi<T>(path, { refetchInterval: interval });
  const good = useRef<T | null>(null);
  const body = q.data as { error?: string; configured?: boolean; reason?: string } | undefined;
  const bodyErr = body?.error;
  // A source that was never set up answers { configured: false, reason }: that is a state, not a failure.
  const notConfigured = notSetUp(body);
  if (q.data && !bodyErr && !notConfigured) good.current = q.data;
  const err = q.isError ? errText(q.error, true) : bodyErr ? String(new Error(bodyErr)) : null;
  return { d: notConfigured ? null : good.current, err, notConfigured, reason: notConfigured ? body?.reason ?? null : null, sample: sampleOf(good.current) };
}

/** The uptime row for an app — matched on hostname, falling back to name. */
function uptimeOf(app: App, sites: SiteRow[] | undefined): SiteRow | null {
  if (!sites) return null;
  const h = host(app.url);
  return (
    (h ? sites.find((s) => host(s.url) === h) : undefined) ??
    sites.find((s) => s.name === app.name) ??
    null
  );
}

// ── Small readouts ──

/** One labelled fact with an icon — the card's scannable unit. */
function Fact({ icon: Icon, children, dim = "neutral", title, wrap = false }: { icon: LucideIcon; children: ReactNode; dim?: Dim; title?: string; wrap?: boolean }) {
  const c = dim === "neutral" ? "var(--pewter)" : dimVar(dim);
  return (
    <span className={"flex items-center gap-1.5 font-sans text-[12.5px] font-semibold " + (wrap ? "min-w-0" : "whitespace-nowrap")} style={{ color: c }} title={title}>
      <Icon style={{ width: 13, height: 13, flex: "none" }} />
      {typeof children === "string" ? <Mixed text={children} /> : children}
    </span>
  );
}

function Spark({ spark, height = 18, className = "" }: { spark: number[]; height?: number; className?: string }) {
  const pts = spark.slice(-96);
  if (pts.length === 0) return null;
  return (
    <span className={`flex items-end gap-[1px] ${className}`} style={{ height }} title={`${pts.length} checks`}>
      {pts.map((v, i) => (
        <span
          key={i}
          style={{
            width: 3,
            height: v === 2 ? height : v === 1 ? height * 0.55 : height * 0.3,
            // a passing check is quiet light on the instrument; amber and flare carry the misses
            background: v === 2 ? "color-mix(in srgb, var(--halo) 42%, transparent)" : v === 1 ? "var(--warn)" : "var(--flare)",
            borderRadius: 1,
            flex: "none",
          }}
        />
      ))}
    </span>
  );
}

/** One calm accent for the fleet, the probe bands and the bays, so they read as one page (F44 ISC-1004: a colour per panel read as clutter). */
const CALM = "var(--halo)";

export default function BunkerPage() {
  const snapQ = useApi<Snapshot>("/api/bunker", { refetchInterval: 60_000 });
  const data = snapQ.data ?? null; // a failed refetch keeps the last good snapshot
  const error = snapQ.isError ? errText(snapQ.error) : null;
  const [selected, setSelected] = useState<string | null>(null);
  // The four fleet tiles are filters over the bay list: click one to keep only
  // the bays it counts, click it again (or the Bays tile) to clear.
  const [filter, setFilter] = useState<BayFilter>("all");
  // Uptime is read once here so a bay card shows its own uptime and the roster panel reuses the same answer. The route
  // answers { configured: false } on an install without the site-health worker.
  const site = useCheckedApi<SiteHealthData>("/api/bunker/sitehealth", 60_000);

  const app = data?.apps.find((a) => a.name === selected) ?? null;
  // A Bunker never set up draws the shipped sample fleet under its mark (Pulse ISA F67). Bays and uptime rows are paired
  // only when both are samples or both are the reader's own, so a sample site never counts against a real bay and a real
  // site never fills a sample fleet; an unpaired roster reads as not installed on the fleet and still draws in its own panel.
  const sample = sampleOf(data);
  const paired = !!site.sample === !!sample;
  const sites = paired ? site.d : null;
  const siteOff = site.notConfigured || (!!site.d && !paired);
  // public issue #1843, @jacobo-ortiz — the status pill must reflect the fleet, not the page rendering
  // A stale or empty snapshot is a FAULT in the display plane, shown as one.
  const notInstalled = !sample && (data?.available === false || notSetUp(data));
  const fleetStatus = !data ? "No data" : notInstalled ? "Not installed" : data.stale ? "Display stale" : data.apps.length === 0 ? "No apps" : "Systems online";
  const fleetOnline = fleetStatus === "Systems online";
  const fleetFault = fleetStatus === "Display stale" || fleetStatus === "No apps";

  return (
    <PageShell>
      <PageHeader
        icon={Container}
        title="Bunker"
        subtitle="Universal application harness · discovery-based registry · the harness speaks ISA"
        actions={
          <>
            {sample && <SampleMark sample={sample} />}
            {fleetFault ? (
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold whitespace-nowrap leading-tight" style={{ color: "var(--flare)" }}>
                <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0 halo-alarm" style={{ background: "var(--flare)" }} />
                {fleetStatus}
              </span>
            ) : (
              <Pill dim={fleetOnline ? "ok" : "neutral"}>{fleetStatus}</Pill>
            )}
            {data && !notInstalled && (
              <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">
                {data.summary.apps} <W>apps</W> · {data.summary.probesPass}/{data.summary.probesTotal} <W>probes pass</W>
              </span>
            )}
          </>
        }
      />

      {data && notInstalled && (
        <EmptyState icon={Container} title="Bunker is not set up here" hint={data.reason ?? data.stale_reason ?? "The Bunker harness is not deployed on this install. Nothing is broken."} />
      )}
      {data && fleetFault && (
        <div data-display-fault>
          <QuietState tone="warn" icon={<AlertTriangle size={16} />}
            title={data.stale ? "Display fault · the Bunker monitor's last snapshot is from " + agoWords(data.generatedAt ?? data.lastFetch ?? null, Date.now()) : "Display fault · the last snapshot has no apps"}
            body={<>{data.stale_reason ? <>{cap(data.stale_reason)}. </> : null}The bays and probe counts below are from that run and are not current; uptime, the cloud scan, the code sweep and the monitoring cost read live. Check that the Bunker monitor is running.</>} />
        </div>
      )}
      {error && (
        <FeedFailed feed="The Bunker snapshot" still="The page draws again from the last good snapshot as soon as the feed answers." detail={plainError(error) || undefined} />
      )}
      {!data && !error && <EmptyState icon={Container} title="Establishing link…" />}

      {data && !app && !notInstalled && (
        <div className="flex flex-col gap-y-10 min-w-0">
          {sample && <div className="flex min-w-0"><SampleMark sample={sample} /></div>}
          <FleetStats data={data} site={sites} siteOff={siteOff} filter={filter} onFilter={setFilter} />
          <ProbeBand data={data} site={sites} sampled={!!sample} onOpen={setSelected} />
          <Region name="bays" accent={CALM}>
            <Bays data={data} sites={sites?.apps} onOpen={setSelected} filter={filter} onFilter={setFilter} />
          </Region>
          <SiteHealthPanel d={site.d} err={site.err} notConfigured={site.notConfigured} sample={site.sample} />
          <div data-band="watch" className="grid gap-6 grid-cols-1 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-stretch min-w-0">
            <CloudScanPanel />
            <div className="flex flex-col gap-6 min-w-0">
              <CodeSweepPanel />
              <CostPanel />
            </div>
          </div>
        </div>
      )}
      {data && app && <Readout app={app} uptime={uptimeOf(app, sites?.apps)} sample={sample} onBack={() => setSelected(null)} />}

      {data && (
        <div className="text-[12.5px] font-semibold text-pewter">
          <Mixed text={`${data.lastFetch ? `Last scan ${fmtClock(data.lastFetch)} · ` : ""}discovery-based registry`} />
        </div>
      )}
    </PageShell>
  );
}

// ── Fleet stats: the four numbers that describe the whole harness. Each tile is a filter. ──

type BayFilter = "all" | "failing" | "security" | "down";
const FILTER_LABEL: Record<BayFilter, string> = { all: "", failing: "failing probes", security: "security flagged or unscanned", down: "uptime not green" };

function bayMatches(app: App, filter: BayFilter, sites: SiteRow[] | undefined): boolean {
  switch (filter) {
    case "all": return true;
    case "failing": return app.fail > 0;
    case "security": return !app.security || app.security.status !== "green";
    case "down": { const u = uptimeOf(app, sites); return !!u && u.state !== "green"; }
  }
}

function FleetStats({ data, site, siteOff = false, filter, onFilter }: { data: Snapshot; site: SiteHealthData | null; siteOff?: boolean; filter: BayFilter; onFilter: (f: BayFilter) => void }) {
  const red = data.apps.filter((a) => a.fail > 0).length;
  const noProbes = data.apps.filter((a) => a.pass + a.fail === 0).length;
  const secRed = data.apps.filter((a) => a.security && a.security.status !== "green").length;
  const secNone = data.apps.filter((a) => !a.security).length;
  const up = site ? site.total - site.red - site.degraded : null;
  const apps = Math.max(1, data.summary.apps);
  const TILES: Tile[] = [
    { key: "all", label: "Bays", value: data.summary.apps, color: "var(--halo)", share: data.summary.green / apps, note: data.summary.green + " green · " + red + " failing · " + noProbes + " unprobed" },
    { key: "failing", label: "ISA probes passing", value: data.summary.probesPass, color: data.summary.probesPass === data.summary.probesTotal ? GOOD : WARN, share: data.summary.probesPass / Math.max(1, data.summary.probesTotal), note: "of " + data.summary.probesTotal.toLocaleString() + " · " + data.summary.manual.toLocaleString() + " manual criteria not machine-checkable" },
    { key: "security", label: "Security flagged", value: secRed, color: secRed === 0 ? GOOD : WARN, share: secRed / apps, note: "hourly cloud scan · " + secNone + " bays with no scan target" },
    { key: "down", label: "Sites up", value: up, color: site ? (site.red > 0 ? BAD : site.degraded > 0 ? WARN : GOOD) : QUIET, share: site && site.total ? (up ?? 0) / site.total : undefined,
      note: site ? "of " + site.total + " · 5-min cloud monitor · " + (site.updatedAt ? "checked " + ago(site.updatedAt) : "no recent check") : siteOff ? "cloud monitor not installed" : "cloud monitor loading" },
  ];
  const probes = data.apps.flatMap((a) => a.probes);
  return (
    <Region name="fleet" accent={CALM} icon={<Container size={15} />} title="The fleet" meta={data.summary.green + " of " + data.summary.apps + " bays green · the tiles filter the bays below"}>
      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)] items-center min-w-0" aria-label="Fleet">
        <FleetRing data={data} sites={site?.apps} red={red} noProbes={noProbes} />
        <div className="flex flex-col gap-7 min-w-0">
          <ToneTiles name="fleet" tiles={TILES} cols="grid-cols-1 sm:grid-cols-2" active={filter === "all" ? null : filter} onPick={(k) => onFilter(((k ?? "all") === filter ? "all" : (k ?? "all")) as BayFilter)} />
          <PartsBar name="probe-results" heading={"Every probe by result · " + probes.length.toLocaleString()} parts={probeStatusParts(data.apps)} height={12} />
          <PartsBar name="probe-tiers" heading="Who checks them" parts={tierParts(probes)} />
        </div>
      </section>
    </Region>
  );
}

/** The probes read across the fleet: where they fail, by lane and kind, and how fresh each feed behind the page is. */
function ProbeBand({ data, site, sampled, onOpen }: { data: Snapshot; site: SiteHealthData | null; sampled: boolean; onOpen: (n: string) => void }) {
  const scan = useCheckedApi<CloudScanData>("/api/bunker/security-scan", 5 * 60_000);
  const sweeps = useCheckedApi<CodeSweepData>("/api/bunker/codesweep", 60_000);
  const cost = useCheckedApi<CostData>("/api/bunker/cost", 60 * 60_000);
  const now = Date.now();
  // The reader's own fleet reads each feed's freshness from the reader's own answers only: a sampled feed reads "never".
  const mine = <T,>(x: T | null): T | null => (sampled ? x : own(x));
  const lastSweep = (mine(sweeps.d)?.apps ?? []).map((r) => r.state?.completed_at).filter((x): x is string => !!x).sort().pop() ?? null;
  const feeds: Feed[] = [
    { key: "probes", label: "Probe run", at: data.completedAt ?? data.generatedAt ?? data.lastFetch, every: "each monitor cycle", staleAfterMin: data.stale ? 0 : 24 * 60, note: data.stale ? "the monitor missed its cycles" : undefined },
    { key: "uptime", label: "Uptime check", at: site?.updatedAt ?? null, every: "every 5 min", staleAfterMin: 15 },
    { key: "scan", label: "Cloud scan", at: mine(scan.d)?.timestamp ?? null, every: "hourly", staleAfterMin: 90 },
    { key: "sweep", label: "Code sweep", at: lastSweep, every: "on each change", staleAfterMin: 24 * 60 },
    { key: "cost", label: "Monitoring cost", at: mine(cost.d)?.updatedAt ?? null, every: "hourly", staleAfterMin: 180 },
  ];
  return (
    <div data-band="probes" className="flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 grid-cols-1 lg:grid-cols-3 items-stretch min-w-0">
        <Region name="failing" accent={CALM} icon={<AlertTriangle size={15} />} title="Where probes fail" meta={failRows(data.apps).length + " bays"}>
          <FailBars rows={failRows(data.apps)} onOpen={onOpen} limit={11} />
        </Region>
        <Region name="lanes" accent={CALM} icon={<FlaskConical size={15} />} title="Probes by lane">
          <LaneMatrix apps={data.apps} />
          <PartsBar name="probe-critical" heading="Probes on critical criteria" parts={criticalParts(data.apps)} />
        </Region>
        <Region name="freshness" accent={CALM} icon={<Clock size={15} />} title="When each last ran" actions={data.stale ? <Pill dim="warn">snapshot stale</Pill> : undefined}>
          <FeedFreshness feeds={feeds} now={now} />
          <PartsBar name="commit-age" heading="Bays by when their code last moved" parts={commitAgeParts(data.apps, now)} />
        </Region>
      </div>
      <Region name="probe-kinds" accent={CALM} icon={<Layers size={15} />} title="What the probes check, and the bays they run on">
        <div className="grid gap-x-12 gap-y-8 grid-cols-1 lg:grid-cols-3 min-w-0">
          <PartsBar name="probe-kinds" heading="Every probe by the kind of check" parts={kindParts(data.apps)} />
          <PartsBar name="probe-guards" heading="What the probes guard" parts={guardParts(data.apps)} />
          <PartsBar name="bay-kinds" heading="Bays by kind" parts={bayKindParts(data.apps)} />
        </div>
      </Region>
    </div>
  );
}

// ── The fleet ring: the page's one answer, how many bays are green. Every bay
// is one segment of the halo, worst first from twelve o'clock where the hand
// stands: failing bays burn flare, unprobed bays are halo at 34%, green bays
// close the circle in halo. Outside the ring, a flare notch marks a bay whose
// cloud scan is red (halo for orange), and a pulsing flare mark one whose site
// the uptime monitor calls down (amber when degraded). Drawn from /api/bunker
// and /api/bunker/sitehealth only. ──

const RP = (r: number, phi: number): [number, number] => [200 + r * Math.sin((phi * Math.PI) / 180), 200 - r * Math.cos((phi * Math.PI) / 180)];
const rarc = (r: number, a0: number, a1: number): string => {
  const [x0, y0] = RP(r, a0);
  const [x1, y1] = RP(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

function FleetRing({ data, sites, red, noProbes }: { data: Snapshot; sites: SiteRow[] | undefined; red: number; noProbes: number }) {
  const rank = (a: App) => (a.fail > 0 ? 0 : a.pass + a.fail === 0 ? 1 : 2);
  const downRank = (a: App) => { const u = uptimeOf(a, sites); return u && u.state !== "green" ? 0 : 1; };
  const bays = [...data.apps].sort((a, b) => rank(a) - rank(b) || downRank(a) - downRank(b) || b.fail - a.fail || a.name.localeCompare(b.name));
  const n = bays.length;
  const span = n > 0 ? 360 / n : 360;
  const gap = Math.min(1.4, span * 0.22);
  const green = data.summary.green;
  const worst = bays[0];
  return (
    <figure className="m-0 w-full max-w-[400px] mx-auto lg:mx-0 min-w-0">
      <svg viewBox="0 0 400 400" className="block w-full h-auto overflow-visible" role="img"
        aria-label={`${green} of ${data.summary.apps} bays green · ${red} failing · ${noProbes} unprobed`}>
        <circle cx={200} cy={200} r={186} fill="none" stroke="var(--halo)" strokeOpacity={0.05} strokeWidth={26} />
        <circle cx={200} cy={200} r={150} fill="none" stroke="var(--halo)" strokeOpacity={n > 0 ? 0.28 : 1} strokeWidth={2} />
        {bays.map((a, i) => {
          const a0 = i * span;
          const [t0x, t0y] = RP(130, a0);
          const groupEdge = i === 0 || rank(bays[i - 1]) !== rank(a);
          const [t1x, t1y] = RP(groupEdge ? 142 : 136, a0);
          return (
            <line key={`t-${a.name}`} x1={t0x} y1={t0y} x2={t1x} y2={t1y}
              stroke={groupEdge ? "var(--halo)" : "var(--ash)"} strokeOpacity={groupEdge ? 1 : 0.4} strokeWidth={groupEdge ? 2 : 1} />
          );
        })}
        {bays.map((a, i) => {
          const s = st(a);
          const a0 = i * span + gap / 2;
          const a1 = (i + 1) * span - gap / 2;
          const u = uptimeOf(a, sites);
          const secBad = a.security && a.security.status !== "green";
          const [m0, m1] = [i * span + span * 0.2, (i + 1) * span - span * 0.2];
          return (
            <g key={a.name}>
              <title>{`${a.name} · ${s === "idle" ? "no probes" : `${a.pass}/${a.pass + a.fail} probes`}${a.fail ? ` · ${a.fail} failing` : ""}${a.security ? ` · security ${a.security.status}` : ""}${u ? ` · uptime ${u.state}` : ""}`}</title>
              <path d={rarc(150, a0, a1)} fill="none" strokeWidth={10}
                stroke={s === "down" ? "var(--flare)" : s === "idle" ? "var(--ash)" : "var(--halo)"}
                strokeOpacity={s === "idle" ? 0.34 : 1}
                style={s === "ok" ? { filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 50%, transparent))" } : undefined} />
              {secBad && (
                <path d={rarc(163, m0, m1)} fill="none" strokeWidth={3.4}
                  stroke={a.security!.status === "red" ? "var(--flare)" : "var(--halo)"} />
              )}
              {u && u.state !== "green" && (
                <path d={rarc(171, m0, m1)} fill="none" strokeWidth={3.4}
                  stroke={u.state === "degraded" ? "var(--warn)" : "var(--flare)"}
                  className={u.state === "degraded" ? undefined : "halo-alarm"} />
              )}
            </g>
          );
        })}
        {/* the hand: twelve o'clock, standing on the bay that needs a look first */}
        {worst && st(worst) !== "ok" && (
          <>
            <line x1={200} y1={36} x2={200} y2={128} stroke="var(--hand)" strokeOpacity={0.16} strokeWidth={10} />
            <line x1={200} y1={36} x2={200} y2={128} stroke="var(--hand)" strokeWidth={2.6} />
            <circle cx={200} cy={36} r={3.4} fill="var(--hand)" />
          </>
        )}
        <text x={200} y={200} textAnchor="middle" className="font-sans" fontWeight={300} fontSize={64} fill="var(--halo)">{green}</text>
        <text x={200} y={232} textAnchor="middle" className="font-sans" fontWeight={600} fontSize={16} fill="var(--bone)">
          of <tspan className="font-mono" fontWeight={400}>{data.summary.apps}</tspan> bays green
        </text>
        <text x={200} y={258} textAnchor="middle" className="font-mono" fontSize={13.5} fill="var(--ash)">
          <tspan fill={red > 0 ? "var(--flare)" : "var(--ash)"}>{red} failing</tspan> · {noProbes} unprobed
        </text>
        <text x={200} y={280} textAnchor="middle" className="font-mono" fontSize={13} fill="var(--pewter)">
          {data.summary.probesPass}/{data.summary.probesTotal} probes
        </text>
      </svg>
      {worst && st(worst) !== "ok" && (
        <figcaption className="mt-2 text-center text-[13px] font-semibold text-ash min-w-0 truncate">
          <span className="text-ash font-mono font-normal">▲</span> {worst.name}
          <span className="text-pewter"> · </span>
          {st(worst) === "down"
            ? <span className="text-flare"><span className="font-mono font-normal">{worst.fail}</span> failing</span>
            : <span className="text-pewter">no probes</span>}
        </figcaption>
      )}
    </figure>
  );
}

function Thumb({ app, w, h }: { app: App; w: number | string; h: number | string }) {
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  // Prefer the real live-page screenshot (bunker shots), then the OG image, then the tile.
  const kind = app.shot && !broken.shot ? "shot" : app.og && !broken.og ? "og" : null;
  if (kind) {
    return (
      <img
        src={`/api/bunker/asset?app=${encodeURIComponent(app.name)}&kind=${kind}`}
        alt={app.name}
        onError={() => setBroken((b) => ({ ...b, [kind]: true }))}
        className="border border-line-2"
        style={{ width: w, height: h, objectFit: "cover", objectPosition: "top", borderRadius: 3, flex: "none", background: "var(--ground)" }}
      />
    );
  }
  // No screenshot and no social image: the type mark in pewter inside a hairline frame.
  // No fill and no status tint: the status is said by the bay's probe ring, not a tile.
  const Icon = typeIcon(app.type);
  return (
    <div
      className="border border-line-1"
      style={{ width: w, height: h, borderRadius: 2, flex: "none", display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <Icon style={{ height: "40%", width: "auto", aspectRatio: "1 / 1", color: "var(--pewter)", opacity: 0.7, strokeWidth: 1.4 }} />
    </div>
  );
}

const PAGE_SIZE = 10;

function Bays({ data, sites, onOpen, filter, onFilter }: { data: Snapshot; sites: SiteRow[] | undefined; onOpen: (n: string) => void; filter: BayFilter; onFilter: (f: BayFilter) => void }) {
  const [page, setPage] = useState(0);
  const apps = data.apps.filter((a) => bayMatches(a, filter, sites));
  const pages = Math.max(1, Math.ceil(apps.length / PAGE_SIZE));
  const cur = Math.min(page, pages - 1);
  const shown = apps.slice(cur * PAGE_SIZE, (cur + 1) * PAGE_SIZE);
  const pager = pages > 1 && (
    <div className="flex items-center gap-4 text-[13px] font-semibold">
      <button
        onClick={() => setPage((p) => Math.max(0, p - 1))}
        disabled={cur === 0}
        className={`cursor-pointer bg-transparent border-0 p-0 disabled:cursor-default disabled:text-pewter ${LINK}`}
      >◂ Prev</button>
      <span className="font-mono font-normal text-[12.5px] text-pewter"><W>Page</W> {cur + 1}/{pages} · {apps.length} <W>apps</W></span>
      <button
        onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
        disabled={cur >= pages - 1}
        className={`cursor-pointer bg-transparent border-0 p-0 disabled:cursor-default disabled:text-pewter ${LINK}`}
      >Next ▸</button>
    </div>
  );
  return (
    <section className="flex flex-col min-w-0" aria-label="Application bays">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between sm:flex-wrap gap-x-4 gap-y-2 pb-3 mb-1 border-b border-line-1">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(CALM, 18), color: CALM }}><LayoutGrid size={15} /></span>
          <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{filter === "all" ? `Application Bays (${data.apps.length})` : `Application Bays · ${FILTER_LABEL[filter]} (${apps.length} of ${data.apps.length})`}</h2>
        </div>
        <div className="flex items-center gap-4 flex-wrap">
          {filter !== "all" && (
            <button onClick={() => onFilter("all")} className={`cursor-pointer bg-transparent border-0 p-0 text-[13px] font-semibold ${LINK}`}>✕ Clear filter</button>
          )}
          {pager}
        </div>
      </div>
      {apps.length === 0 && (
        <p className="py-4 text-[13px] font-semibold text-pewter">No bays match this filter.</p>
      )}
      {shown.map((a) => (
        <BayCard key={a.name} app={a} uptime={uptimeOf(a, sites)} onOpen={() => onOpen(a.name)} />
      ))}
      <div className="pt-3">{pager}</div>
      <div className="mt-3 pt-3 border-t border-dashed border-line-2 text-[13px] font-semibold text-pewter flex flex-row flex-wrap items-center gap-2">
        <Plus style={{ width: 14, height: 14 }} /> Adopt an app · <span className="font-mono font-normal text-ash">bunker adopt &lt;dir&gt;</span>
      </div>
    </section>
  );
}

/** A glyph ring that states a bay's probe count: halo arc for passing, flare for failing,
 *  a dashed slate ring when the ISA has no runnable probes. It replaces the old thumbnail tile. */
function ProbeRing({ pass, fail, alarm }: { pass: number; fail: number; alarm: boolean }) {
  const total = pass + fail;
  const r = 12;
  const C = 2 * Math.PI * r;
  const passLen = total === 0 ? 0 : (C * pass) / total;
  return (
    <svg viewBox="0 0 30 30" width={30} height={30} className="flex-none self-start sm:self-center mt-0.5 sm:mt-0" aria-label={total === 0 ? "no probes" : `${pass} of ${total} probes pass`} role="img">
      {total === 0 ? (
        <circle cx={15} cy={15} r={r} fill="none" stroke="var(--slate)" strokeWidth={1.4} strokeDasharray="1.5 3" />
      ) : (
        <g transform="rotate(-90 15 15)">
          <circle cx={15} cy={15} r={r} fill="none" stroke="var(--lead)" strokeWidth={2.4} />
          {pass > 0 && <circle cx={15} cy={15} r={r} fill="none" stroke="var(--halo)" strokeWidth={2.4} strokeDasharray={`${passLen} ${C}`} />}
          {fail > 0 && (
            <circle cx={15} cy={15} r={r} fill="none" stroke="var(--flare)" strokeWidth={2.4}
              strokeDasharray={`${C - passLen} ${C}`} strokeDashoffset={-passLen} className={alarm ? "halo-alarm" : undefined} />
          )}
        </g>
      )}
    </svg>
  );
}

/** One bay card. Carries everything you'd otherwise have to click in for:
 *  what it is, where it lives, what's verified, what's failing, whether the
 *  cloud monitors are green, and when the code last moved. */
function BayCard({ app, uptime, onOpen }: { app: App; uptime: SiteRow | null; onOpen: () => void }) {
  const dim = stDim(st(app));
  const total = app.pass + app.fail;
  const TypeIcon = typeIcon(app.type);
  const failing = app.probes.filter((p) => p.status === "fail");
  const provisional = app.probes.map((p) => p.provisional);
  const provDim = provisionalDim(provisional);
  const assets = [
    app.shot && { icon: Camera, label: "screenshot" },
    app.og && { icon: ImageIcon, label: "og image" },
    app.favicon && { icon: Link2, label: "favicon" },
  ].filter(Boolean) as { icon: LucideIcon; label: string }[];

  return (
    // A plain hairline row (not a Panel per bay): ten repeated lit ticks read as ten
    // sections. Same click and Enter/Space behaviour the Panel gave it.
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className="transition-colors hover:bg-surface-1 flex flex-row flex-nowrap items-start sm:items-center gap-x-4 sm:gap-x-5 cursor-pointer py-4 border-b border-line-1 min-w-0 outline-none focus-visible:shadow-[inset_2px_0_0_var(--hand)]"
    >
      <ProbeRing pass={app.pass} fail={app.fail} alarm={dim === "err"} />
      <div className="flex flex-col gap-2 min-w-0 flex-1">
        <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap min-w-0">
          <TypeIcon style={{ width: 15, height: 15, color: "var(--pewter)", flex: "none" }} strokeWidth={1.6} />
          <span className="text-halo text-[15.5px] font-bold min-w-0 truncate" title={app.name}>{app.name}</span>
          <Pill dim="neutral">{app.type}</Pill>
          {app.platform && <Pill dim="neutral">{app.platform.replace("cloudflare-", "CF ")}</Pill>}
          {app.url && (
            <a
              href={app.url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className={`flex items-center gap-1 font-mono text-[12.5px] min-w-0 ${LINK}`}
            >
              <span className="truncate" title={host(app.url)}>{host(app.url)}</span> <ExternalLink style={{ width: 12, height: 12, flex: "none" }} />
            </a>
          )}
          {/* the whole row opens the bay; the label sits with the name at every width, so a phone sees it too */}
          <span aria-hidden className="text-[13px] font-semibold text-ash whitespace-nowrap">Open ▸</span>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          {/* the probe count; the glyph ring at the row's start draws the same split */}
          <span className="font-mono text-[12.5px]" style={{ color: total === 0 ? "var(--pewter)" : app.fail > 0 ? "var(--flare)" : "var(--halo)" }}>
            {total === 0 ? <W>no probes</W> : <>{app.pass}/{total} <W>probes</W></>}
          </span>
          {app.skip > 0 && <Fact icon={Hand} title="manual criteria — not machine-checkable">{app.skip} manual</Fact>}
          {failing.length > 0 && (
            <Fact icon={AlertTriangle} dim="err" wrap title={failing.map((f) => `${f.isc} ${f.check}`).join(" · ")}>
              {failing.slice(0, 3).map((f) => f.isc).join(", ")}{failing.length > 3 ? ` +${failing.length - 3}` : ""} failing
            </Fact>
          )}
          {provDim && (
            <Fact icon={Gavel} dim={provDim} title={app.probes.filter((p) => p.provisional).map((p) => `${p.isc}: ${p.provisional!.reason}`).join(" · ")}>
              {provisionalSummary(provisional)}
            </Fact>
          )}
        </div>

        {app.tiers && (
          <div className="flex items-center gap-2 flex-wrap" aria-label={`${app.name} evaluation tier split`}>
            <span className="flex items-center flex-wrap gap-x-3 gap-y-1 text-[12.5px]">
              {(["code", "glance", "judge", "human"] as const).map((tier) => (
                <span key={tier} title={`${app.tiers![tier]} ${tier}-tier probes`}>
                  <span className="font-semibold text-pewter">{tier}</span> <span className="font-mono text-halo">{app.tiers![tier]}</span>
                </span>
              ))}
            </span>
            <TierStrip tiers={app.tiers} name={app.name} />
            <span className="font-mono text-[12px] text-pewter" title={`Period started ${fmtDateTime(app.tierMovement?.periodStart ?? "")}`}>
              ↓ {app.tierMovement?.movedDown ?? 0} <W>moved down</W>
            </span>
            {(app.unspannedFeatures ?? []).map((feature) => <Pill key={feature} dim="warn">{feature} · unspanned</Pill>)}
          </div>
        )}

        <div className="flex items-center gap-4 flex-wrap">
          <Fact
            icon={Shield}
            dim={app.security ? (app.security.status === "green" ? "ok" : app.security.status === "orange" ? "warn" : "err") : "neutral"}
            title={app.security ? `${app.security.targets.join(", ")} · scanned ${fmtDateTime(app.security.lastScan)}` : "no cloud scan target matched this app"}
          >
            {app.security
              ? `${app.security.status === "green" ? "secure" : `${app.security.fails} security finding${app.security.fails === 1 ? "" : "s"}`} · ${ago(app.security.lastScan)}`
              : "no security scan"}
          </Fact>
          <Fact
            icon={Activity}
            dim={uptime ? siteDim(uptime.state) : "neutral"}
            title={uptime ? `${uptime.state} since ${fmtDateTime(uptime.since)} · last check ${fmtDateTime(uptime.lastCheck)}` : "not in the cloud uptime roster"}
          >
            {uptime ? (uptime.since ? `${uptime.state === "green" ? "up" : uptime.state} ${ago(uptime.since).replace(" ago", "")}` : `${uptime.state} · no recent check`) : "no uptime monitor"}
          </Fact>
          {app.lastCommit && (
            <Fact icon={GitCommitHorizontal} title={`${app.lastCommit.subject} — ${fmtDateTime(app.lastCommit.at)}`}>
              {ago(app.lastCommit.at)}
            </Fact>
          )}
          {assets.length > 0 && (
            <span className="flex items-center gap-1.5 text-pewter" title={assets.map((a) => a.label).join(" · ")}>
              {assets.map(({ icon: I, label }) => <I key={label} style={{ width: 13, height: 13 }} />)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

// ── The six planes, derived from EVIDENCE, not from a hardcoded per-type table.
// Every row states what is actually true of this app right now — a declared
// component slot, a probe that runs, a monitor that covers it, a file that
// exists. Nothing here is aspirational: a slot with no evidence reads "none",
// never "PENDING", so the panel can't drift away from reality. ──

interface PlaneItem { name: string; on: boolean; note: string }
interface PlaneRow { plane: string; items: PlaneItem[] }

const AUTH_RE = /\b(auth|oauth|login|logout|session|rbac|401|403|bearer|token)\b/i;

function planesFor(app: App, uptime: SiteRow | null): PlaneRow[] {
  const comp = app.components ?? {};
  const declared = (k: string): boolean => Boolean(comp[k]);
  const total = app.pass + app.fail;
  const deep = app.probes.filter((p) => p.lane !== "liveness").length;
  const authProbes = app.probes.filter((p) => AUTH_RE.test(`${p.check} ${p.tool ?? ""}`));
  const isaFile = app.isaPath.split("/").pop() ?? "ISA.md";

  const rows: PlaneRow[] = [
    {
      plane: "QUALITY",
      items: [
        { name: "ISA test strategy", on: total > 0, note: total > 0 ? `${total} probes${app.skip ? ` · ${app.skip} manual` : ""}` : "no runnable probe rows" },
        { name: "deep-tier probes", on: deep > 0, note: deep > 0 ? `${deep} on the slow contract` : "fast probes only" },
        { name: "harness runner", on: true, note: "bunker test · app-relative cwd" },
      ],
    },
    {
      plane: "OBSERVABILITY",
      items: [
        { name: "cloud uptime monitor", on: Boolean(uptime), note: uptime ? `${uptime.state} · 5-min cron · checked ${ago(uptime.lastCheck)}` : "not in the site-health roster" },
        { name: "live screenshot", on: app.shot, note: app.shot ? "captured by bunker shots" : "no shot captured" },
        { name: "tracking", on: declared("tracking"), note: declared("tracking") ? "declared in bunker.config" : "not declared" },
      ],
    },
    {
      plane: "SECURITY",
      items: [
        { name: "hourly infra scan", on: Boolean(app.security), note: app.security ? app.security.targets.join(", ") : "no curated scan target" },
        { name: "open findings", on: Boolean(app.security) && app.security!.fails === 0, note: app.security ? (app.security.fails === 0 ? `clean as of ${ago(app.security.lastScan)}` : `${app.security.fails} failing check${app.security.fails === 1 ? "" : "s"}`) : "not scanned" },
        { name: "headers / secrets", on: declared("headers") || declared("secrets"), note: declared("headers") || declared("secrets") ? "declared in bunker.config" : "not declared" },
      ],
    },
    {
      plane: "DELIVERY",
      items: [
        { name: "public URL", on: Boolean(app.url), note: app.url ? host(app.url) : "not publicly deployed" },
        { name: "brand assets", on: app.og && app.favicon, note: app.og && app.favicon ? "favicon + og image present" : [!app.favicon && "favicon missing", !app.og && "og image missing"].filter(Boolean).join(" · ") },
        { name: "platform", on: Boolean(app.platform), note: app.platform ?? "not declared" },
      ],
    },
    {
      plane: "CONTROL",
      items: [
        { name: "bunker.config.ts", on: true, note: `type ${app.type}` },
        { name: "ISA of record", on: true, note: isaFile },
        { name: "declared components", on: Object.keys(comp).length > 0, note: Object.keys(comp).length > 0 ? Object.keys(comp).join(", ") : "type defaults only" },
      ],
    },
    {
      plane: "IDENTITY",
      items: [
        { name: "auth", on: declared("auth") || authProbes.length > 0, note: declared("auth") ? "declared in bunker.config" : authProbes.length > 0 ? `${authProbes.length} auth-boundary probe${authProbes.length === 1 ? "" : "s"}` : `no auth surface for a ${app.type} app` },
        { name: "rbac", on: declared("rbac"), note: declared("rbac") ? "declared in bunker.config" : "not declared" },
        { name: "audit log", on: declared("audit"), note: declared("audit") ? "declared in bunker.config" : "not declared" },
      ],
    },
  ];

  // Optional planes: shown only when the app actually has one.
  if (declared("data") || declared("storage") || declared("backup")) {
    rows.push({
      plane: "DATA",
      items: [
        { name: "database", on: declared("data"), note: declared("data") ? "declared in bunker.config" : "not declared" },
        { name: "object storage", on: declared("storage"), note: declared("storage") ? "declared in bunker.config" : "not declared" },
        { name: "backup", on: declared("backup"), note: declared("backup") ? "declared in bunker.config" : "not declared" },
      ],
    });
  }
  if (declared("payments") || declared("customerMetrics")) {
    rows.push({
      plane: "COMMERCE",
      items: [
        { name: "payments", on: declared("payments"), note: "declared in bunker.config" },
        { name: "customer metrics", on: declared("customerMetrics"), note: declared("customerMetrics") ? "declared in bunker.config" : "not declared" },
      ],
    });
  }
  return rows;
}

function Readout({ app, uptime, sample = null, onBack }: { app: App; uptime: SiteRow | null; sample?: SampleTag | null; onBack: () => void }) {
  const dim = stDim(st(app));
  const c = dimVar(dim);
  const total = app.pass + app.fail;
  const pct = total === 0 ? 0 : Math.round((app.pass / total) * 100);
  const TypeIcon = typeIcon(app.type);
  const sec = app.security;

  return (
    <div className="flex flex-col gap-y-8 min-w-0">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 min-w-0">
        <button onClick={onBack} className={`flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer bg-transparent border-0 p-0 ${LINK}`}>
          <ArrowLeft style={{ width: 14, height: 14 }} /> All bays
        </button>
        {sample && <SampleMark sample={sample} />}
      </div>

      <div className="grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-center min-w-0">
        <Thumb app={app} w="100%" h={app.shot || app.og ? 280 : 150} />

        <div className="flex flex-col gap-5 min-w-0">
          <div className="flex items-center gap-x-3 gap-y-2 flex-wrap min-w-0">
            <span aria-hidden className={dim === "err" ? "halo-alarm" : undefined} style={{ width: 9, height: 9, borderRadius: "50%", background: c, flex: "none" }} />
            <TypeIcon style={{ width: 20, height: 20, color: "var(--pewter)", flex: "none" }} strokeWidth={1.5} />
            <span className="text-halo font-light text-[30px] leading-tight min-w-0 break-words">{app.name}</span>
          </div>
          <div className="flex items-center gap-x-4 gap-y-2 flex-wrap min-w-0">
            <Pill dim="neutral">{app.type}</Pill>
            {app.platform && <Pill dim="neutral">{app.platform.replace("cloudflare-", "CF ")}</Pill>}
            {app.url && (
              <a href={app.url} target="_blank" rel="noreferrer" className={`flex items-center gap-1 font-mono text-[13px] min-w-0 ${LINK}`}>
                <span className="truncate">{host(app.url)}</span> <ExternalLink style={{ width: 12, height: 12, flex: "none" }} />
              </a>
            )}
          </div>
          {/* the bay's one measure: its probes green, as a ring */}
          <div className="flex items-end gap-6 flex-wrap">
            <Gauge
              value={total === 0 ? null : app.pass}
              max={total || 1}
              display={pct}
              unit="%"
              size={112}
              label="ISA probes green"
              delta={total === 0 ? "no probes" : `${app.pass}/${total}`}
            />
            {app.fail > 0 && <div className="font-mono text-[13px] text-flare pb-1">{app.fail} failing</div>}
          </div>
        </div>
      </div>

      <div className="grid gap-x-10 gap-y-6 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))" }}>
        <StatTile
          icon={FlaskConical}
          label="ISA Probes"
          value={total === 0 ? "—" : `${app.pass}/${total}`}
          dim={total === 0 ? "warn" : dim}
          sub={<Mixed text={total === 0 ? "no runnable probe rows in this ISA" : `${pct}% green${app.skip ? ` · ${app.skip} manual` : ""}`} />}
        />
        <StatTile
          icon={Shield}
          label="Security"
          value={sec ? cap(sec.status) : "No scan"}
          dim={sec ? (sec.status === "green" ? "ok" : sec.status === "orange" ? "warn" : "err") : "neutral"}
          sub={<Mixed text={sec ? `${sec.fails} failing · scanned ${ago(sec.lastScan)}` : "no curated scan target"} />}
        />
        <StatTile
          icon={Activity}
          label="Uptime"
          value={uptime ? cap(uptime.state) : "Unmonitored"}
          dim={uptime ? siteDim(uptime.state) : "neutral"}
          sub={<Mixed text={uptime ? `since ${fmtDate(uptime.since)} · checked ${ago(uptime.lastCheck)}` : "not in the site-health roster"} />}
        />
        <StatTile
          icon={GitCommitHorizontal}
          label="Last Commit"
          value={app.lastCommit ? ago(app.lastCommit.at).replace(" ago", "") : "—"}
          dim="neutral"
          sub={<W>{app.lastCommit ? app.lastCommit.subject : "not a git repository"}</W>}
        />
      </div>

      <RPanel icon={FlaskConical} title="ISA Criteria & Probes" pill={total === 0 ? "no probes" : `${app.pass}/${total} pass`} dim={total === 0 ? "warn" : dim}>
        {app.probes.length === 0 ? (
          <p className="text-pewter font-semibold" style={{ fontSize: 13.5, margin: 0 }}>
            This ISA has no test strategy rows, so nothing about this bay is machine-verified.
          </p>
        ) : (
          app.probes.map((p) => {
            const pd = stDim(p.status === "pass" ? "ok" : p.status === "fail" || p.status === "gated" ? "down" : "idle");
            const pc = dimVar(pd);
            const StatusIcon = p.status === "pass" ? CheckCircle2 : p.status === "fail" ? XCircle : MinusCircle;
            const KindIcon = PROBE_KIND_ICON[p.type ?? ""] ?? Terminal;
            return (
              <div key={p.isc} className="flex flex-col gap-0.5 border-b border-line-1" style={{ padding: "7px 0" }}>
                <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap sm:flex-nowrap" style={{ fontSize: 14 }}>
                  <StatusIcon style={{ width: 15, height: 15, color: pc, flex: "none" }} />
                  <span className="font-mono text-[12.5px] text-pewter" style={{ flex: "none", width: 56 }}>{p.isc}</span>
                  <span className="text-bone font-semibold flex-1 min-w-0">{p.check}</span>
                  {p.status === "gated" && <Pill dim="err">gated</Pill>}
                  {p.provisional && <Pill dim={p.provisional.red ? "err" : "warn"}>{provisionalPill(p.provisional)}</Pill>}
                  {p.lane === "build" ? <Pill dim="neutral">build</Pill> : p.lane === "integrity" && <Pill dim="neutral">integrity</Pill>}
                  {p.severity && p.severity !== "normal" && <Pill dim="warn">{p.severity}</Pill>}
                  <span className="flex items-center gap-1.5 font-mono text-pewter" style={{ flex: "none", fontSize: 12 }} title={`probe type: ${p.type ?? "?"}`}>
                    <KindIcon style={{ width: 13, height: 13 }} />{p.type}
                  </span>
                  <span className="font-mono" style={{ color: pc, flex: "none", fontSize: 12.5 }}>{p.detail}</span>
                </div>
                {p.tool && (
                  <div data-literal className="text-pewter mono" style={{ fontSize: 12, paddingLeft: 73, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={p.tool}>
                    {p.tool}
                  </div>
                )}
              </div>
            );
          })
        )}
      </RPanel>

      <RPanel
        icon={Shield}
        title="Security · Hourly Cloud Scan"
        pill={sec ? `${sec.status}${sec.fails ? ` · ${sec.fails} failing` : ""}` : "no target"}
        dim={sec ? (sec.status === "green" ? "ok" : sec.status === "orange" ? "warn" : "err") : "neutral"}
      >
        {!sec ? (
          <p className="text-pewter font-semibold" style={{ fontSize: 13.5, margin: 0 }}>
            No curated target in the infra-security scanner matches this bay, so it gets no auth-boundary checks. Add it to the scanner&apos;s inventory to cover it.
          </p>
        ) : (
          <>
            <div className="text-ash font-semibold" style={{ fontSize: 13.5, marginBottom: sec.failing.length ? 8 : 0 }}>
              {sec.targets.join(", ")} · scanned {fmtDateTime(sec.lastScan)}
              {sec.errors > 0 ? ` · ${sec.errors} checks errored` : ""}
              {sec.fails === 0 ? " · no failing checks" : ""}
            </div>
            {sec.failing.map((f, i) => (
              <div key={f.check + i} className="flex items-center gap-3 border-b border-line-1" style={{ padding: "6px 0", fontSize: 14 }}>
                <SevMark severity={f.severity} />
                <span className="text-[12.5px] font-semibold" style={{ flex: "none", width: 70, color: dimVar(sevDim(f.severity)) }}>{f.severity}</span>
                <span className="text-bone font-semibold flex-1 min-w-0">{f.check}</span>
                <span className="text-pewter text-[12.5px] font-semibold" style={{ flex: "none" }}>{f.category}</span>
              </div>
            ))}
          </>
        )}
      </RPanel>

      <RPanel
        icon={Activity}
        title="Uptime · 5-Min Cloud Monitor"
        pill={uptime ? uptime.state : "unmonitored"}
        dim={uptime ? siteDim(uptime.state) : "neutral"}
      >
        {!uptime ? (
          <p className="text-pewter font-semibold" style={{ fontSize: 13.5, margin: 0 }}>
            {app.url
              ? "This bay has a public URL but no row in the site-health roster — the cloud monitor is not watching it."
              : "No public URL, so there is nothing for the uptime monitor to watch."}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <Spark spark={uptime.spark} height={26} />
            <div className="font-mono text-pewter" style={{ fontSize: 12 }}>
              {uptime.spark.length} checks shown · {uptime.state} since {fmtDateTime(uptime.since)} · last check {fmtDateTime(uptime.lastCheck)}
            </div>
          </div>
        )}
      </RPanel>

      <RPanel icon={Layers} title="Harness Planes · Evidence" pill="derived" dim="neutral">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", columnGap: 34, rowGap: 16 }}>
          {planesFor(app, uptime).map((pl) => {
            const PIcon = PLANE_ICON[pl.plane] ?? Box;
            return (
              <div key={pl.plane}>
                <div className="flex items-center gap-1.5 mb-1.5 text-ash">
                  <PIcon style={{ width: 14, height: 14 }} strokeWidth={1.6} className="text-pewter" />
                  <span className="text-[12.5px] font-bold">{cap(pl.plane.toLowerCase())}</span>
                </div>
                {pl.items.map((it) => (
                  <div key={it.name} className="flex items-baseline gap-2" style={{ padding: "2px 0", fontSize: 14 }}>
                    <span style={{ width: 5, height: 5, borderRadius: "50%", background: it.on ? "var(--halo)" : "var(--slate)", flex: "none", transform: "translateY(-2px)" }} />
                    <span className={it.on ? "text-bone font-semibold" : "text-ash font-medium"} style={{ flex: "none" }}>{it.name}</span>
                    <span className="text-pewter font-mono flex-1 min-w-0" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={it.note}>
                      {it.note}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </RPanel>

      <RPanel icon={FolderGit2} title="Source" pill="local" dim="neutral">
        <div className="flex flex-col gap-1.5" style={{ fontSize: 12.5 }} data-sensitive>
          <SourceRow icon={Box} label="type">{app.type}{app.platform ? ` · ${app.platform}` : ""}</SourceRow>
          <SourceRow icon={FolderGit2} label="dir">{plainRegistryText(app.dir)}</SourceRow>
          <SourceRow icon={FileCode2} label="isa">{plainRegistryText(app.isaPath)}</SourceRow>
          {app.url && <SourceRow icon={Globe} label="url">{app.url}</SourceRow>}
          {app.lastCommit && (
            <SourceRow icon={GitCommitHorizontal} label="commit">
              {fmtDateTime(app.lastCommit.at)} — {app.lastCommit.subject}
            </SourceRow>
          )}
        </div>
      </RPanel>
    </div>
  );
}

function SourceRow({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-pewter">
      <Icon style={{ width: 13, height: 13, flex: "none" }} />
      <span className="font-semibold text-[12.5px]" style={{ flex: "none", width: 58 }}>{label}</span>
      <span className="mono text-ash min-w-0" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{children}</span>
    </div>
  );
}

/** A detail-view panel: icon + title + a status pill, tinted by what it reports. */
function RPanel({ icon: Icon, title, pill, dim, children }: { icon: LucideIcon; title: string; pill: string; dim: Dim; children: ReactNode }) {
  return (
    <Region name={"readout-" + title.toLowerCase().replace(/[^a-z]+/g, "-")} accent={dim === "neutral" ? SERIES[0] : dimVar(dim)} icon={<Icon size={15} />} title={title} actions={<Pill dim={dim}>{pill}</Pill>}>
      <div className="min-w-0">{children}</div>
    </Region>
  );
}

// ── Cost: what the monitoring stack actually costs on Cloudflare. Real request
// counts from the CF analytics API, projected monthly and priced against the plan. ──

interface CostWorker { name: string; reqPerDay: number; reqPerMonth: number }
interface CostData {
  updatedAt: string;
  totalReqPerMonth: number;
  includedRequests: number;
  pctOfIncluded: number;
  marginalMonthly: number;
  standaloneMonthly: number;
  plan: string;
  workers: CostWorker[];
  error?: string;
}

const fmtN = (n: number): string => n.toLocaleString();

function CostPanel() {
  const cost = useCheckedApi<CostData>("/api/bunker/cost", 60 * 60_000);
  const { d: c, err, notConfigured, reason } = cost;
  const sample = cost.sample;

  if (notConfigured) {
    return (
      <Region name="cost" accent={QUIET} icon={<DollarSign size={15} />} title="Monitoring Cost · Cloudflare" actions={<Pill dim="neutral">not set up</Pill>}>
        <QuietState title={reason ?? "No Cloudflare account is connected."} />
      </Region>
    );
  }

  return (
    <Region name="cost" accent={SERIES[5]} icon={<DollarSign size={15} />}
        title="Monitoring Cost · Cloudflare"
        actions={
          c ? (
            <>
              {sample && <SampleMark sample={sample} />}
              <span className="font-mono text-[12.5px] text-halo whitespace-nowrap">${c.marginalMonthly.toFixed(2)}/mo <span className="text-pewter"><W>marginal</W></span></span>
              <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{c.pctOfIncluded < 0.1 ? "<0.1" : c.pctOfIncluded.toFixed(1)}% <span className="text-pewter"><W>of included</W></span></span>
            </>
          ) : (
            <Pill dim={err ? "err" : "neutral"}>{err ? "offline" : "…"}</Pill>
          )
        }>
      {err && <QuietState tone="warn" title="Signal lost · the cost feed" body={plainError(err) || "It did not answer."} />}
      {c && (
        <>
          <div className="flex items-start gap-4 min-w-0">
          <Ring pct={c.pctOfIncluded} color={SERIES[5]} size={72} label={"Monitoring uses " + c.pctOfIncluded.toFixed(1) + "% of the requests the plan includes"} display={(c.pctOfIncluded < 0.1 ? "<0.1" : c.pctOfIncluded.toFixed(1)) + "%"} />
          <p className="text-bone font-medium min-w-0" style={{ fontSize: 14, lineHeight: 1.6, margin: 0 }}>
            The uptime and security monitors run {fmtN(c.totalReqPerMonth)} worker requests/month, about{" "}
            {c.pctOfIncluded < 0.1 ? "under 0.1" : c.pctOfIncluded.toFixed(1)}% of the {fmtN(c.includedRequests / 1_000_000)}M included in the
            plan. Marginal cost is <strong className="font-mono font-normal text-halo">${c.marginalMonthly.toFixed(2)}</strong>{c.marginalMonthly === 0 ? <> — it all sits inside the flat {c.plan}.</> : <> — part of it runs past what the flat {c.plan} includes.</>}
            Billed purely per-request it would be about ${c.standaloneMonthly.toFixed(2)}/month.
          </p>
          </div>
          <WorkerBars workers={c.workers} />
          <div className={FOOT}>
            <Mixed text={`Live from Cloudflare analytics · updated ${clock(c.updatedAt)} · 24h window projected to 30.4 days`} />
          </div>
        </>
      )}
    </Region>
  );
}

// Pulse reads the authenticated cloud uptime checker server-side. The page-level hook supplies the same data
// to the site roster and the bay cards.

function SiteHealthPanel({ d, err, notConfigured = false, sample = null }: { d: SiteHealthData | null; err: string | null; notConfigured?: boolean; sample?: SampleTag | null }) {
  if (notConfigured && !d) {
    return (
      <Region name="uptime" accent={QUIET} icon={<Radio size={15} />} title="Cloud Uptime · Every Deployed Site" actions={<Pill dim="neutral">not installed</Pill>}>
        <QuietState title="The site-health worker is not set up on this install" body="Bays still show their probes and cloud scan; uptime appears here once the worker runs." />
      </Region>
    );
  }
  const up = d ? d.total - d.red - d.degraded : 0;
  const parts: Part[] = d ? [
    { key: "up", label: "up", value: up, color: GOOD },
    { key: "degraded", label: "degraded", value: d.degraded, color: WARN },
    { key: "down", label: "down", value: d.red, color: BAD },
  ].filter((p) => p.value > 0) : [];
  const checks = d ? d.apps.reduce((n, s) => n + s.spark.length, 0) : 0;
  const missed = d ? d.apps.reduce((n, s) => n + s.spark.filter((v) => v !== 2).length, 0) : 0;
  return (
    <Region name="uptime" accent={d ? (d.red ? BAD : d.degraded ? WARN : GOOD) : QUIET} icon={<Radio size={15} />} title="Cloud Uptime · Every Deployed Site"
      meta={d ? d.total + " sites · every 5 min" : undefined}
      actions={d ? (sample ? <SampleMark sample={sample} /> : undefined) : <Pill dim={err ? "err" : "neutral"}>{err ? "offline" : "…"}</Pill>}>
      {err && <QuietState tone="warn" title="Signal lost · the uptime feed" body={(plainError(err) || "It did not answer") + ". The roster below is from its last good answer."} />}
      {d && (
        <>
          <div className="grid gap-x-8 gap-y-3 grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] items-end min-w-0">
            <div className="flex flex-col gap-2 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">Every site by state now</span>
              <SegmentBar name="uptime-state" parts={parts} height={12} label={"Sites by state: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
              <Legend parts={parts} />
            </div>
            <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{checks.toLocaleString()} <W>recent checks</W> · <span className={missed ? "text-warn" : "text-ok"}>{missed.toLocaleString()} <W>missed</W></span></span>
          </div>
          <SiteGrid sites={d.apps} clock={clock} />
          <div className={FOOT}>
            <Mixed text={`${d.updatedAt ? `Last cloud check ${fmtDateTime(d.updatedAt)}` : "No recent cloud check"} · the site-health worker · 5-min cron · authenticated`} />
          </div>
        </>
      )}
    </Region>
  );
}

// ── Workflows: the cloud leg of the same uptime/security stack. Hourly worker scan
// over every deployed property; Bunker shows its last report next to the local
// probe results so one page carries the whole picture. ──

interface CloudScanFail { target: string; category: string; check: string; severity: string }
interface CodeSweepState {
  app: string;
  running?: { pid: number; started_at: string; head: string };
  completed_at?: string;
  mode?: "full" | "incremental";
  head?: string;
  wall_ms?: number;
  findings?: { raw: number; corroborated: number; dropped: number; registered: string[]; existing: string[] };
  error?: string;
  error_at?: string;
}
interface CodeSweepRow { app: string; state: CodeSweepState | null }
interface CodeSweepData { apps: CodeSweepRow[] }

function CodeSweepPanel() {
  const sweep = useCheckedApi<CodeSweepData>("/api/bunker/codesweep", 60_000);
  const { d: sweeps, err, notConfigured, reason } = sweep;
  const sample = sweep.sample;
  // One warning source per line, so each source stands or goes on its own.
  const warn = (row: CodeSweepRow): boolean => [
    Boolean(row.state?.error),
  ].some(Boolean);
  if (notConfigured) {
    return (
      <Region name="code-sweep" accent={QUIET} icon={<FileCode2 size={15} />} title="Code Sweep · White-Box Security" actions={<Pill dim="neutral">not set up</Pill>}>
        <QuietState title={reason ?? "No code sweep has run on this machine."} />
      </Region>
    );
  }
  // A sampled sweep sits in the calm-sample scope (Pulse ISA F67): its findings count is drawn as a plain count, not a warning.
  return (
    <div data-sampled={sample ? "" : undefined} className="contents">
    <Region name="code-sweep" accent={err || sweeps?.apps.some(warn) ? WARN : GOOD} icon={<FileCode2 size={15} />} title="Code Sweep · White-Box Security"
      actions={<>{sample && <SampleMark sample={sample} />}<Pill dim={err ? "err" : sweeps?.apps.some(warn) ? "warn" : "ok"}>{err ? "offline" : `${sweeps?.apps.length ?? "…"} apps`}</Pill></>}>
      {err && <QuietState tone="warn" title="Signal lost · the code sweep feed" body={plainError(err) || "It did not answer."} />}
      {sweeps?.apps.length === 0 && <span className="text-pewter font-semibold" style={{ fontSize: 13.5 }}>Never swept · no code-sweep state has been recorded.</span>}
      {sweeps?.apps.map((row) => {
        const { app, state } = row;
        const scanFault = [
          Boolean(state?.error) || !state,
        ].some(Boolean);
        const findings = state?.findings;
        return (
          <div key={app} className="border-b border-line-1" style={{ padding: "9px 0" }}>
            <div className="flex items-center gap-2 flex-wrap">
              <FileCode2 style={{ width: 14, height: 14, color: dimVar(scanFault ? "err" : "ok") }} />
              <span className="text-halo" style={{ fontSize: 15, fontWeight: 700 }}>{app}</span>
              <Pill dim={scanFault ? "err" : "ok"}>{scanFault ? "fault" : "swept"}</Pill>
              {state?.mode && <Pill dim="neutral">{state.mode}</Pill>}
              {state?.head && <span className="font-mono text-pewter" style={{ fontSize: 12.5 }}><W>head</W> {state.head.slice(0, 8)}</span>}
            </div>
            {state ? <div className="flex items-center gap-3 flex-wrap" style={{ marginTop: 6 }}>
              <Fact icon={Clock} title={state.completed_at ? fmtDateTime(state.completed_at) : "no completed sweep"}>{state.completed_at ? `Last sweep ${ago(state.completed_at)}` : "No completed sweep"}</Fact>
              <Fact icon={Activity}>{state.wall_ms === undefined ? "Wall —" : `Wall ${(state.wall_ms / 1000).toFixed(1)}s`}</Fact>
              <Fact icon={sample ? Layers : AlertTriangle} dim={sample ? "neutral" : (findings?.raw ?? 0) > 0 ? "warn" : "ok"}>{`Findings ${findings?.raw ?? 0} raw / ${findings?.corroborated ?? 0} corroborated / ${findings?.registered.length ?? 0} registered`}</Fact>
            </div> : <span className="text-flare font-semibold" style={{ fontSize: 13.5 }}>State fault · sweep directory has no readable state.</span>}
            {state?.error && <div className="text-flare font-semibold" style={{ fontSize: 13.5, marginTop: 6 }}>Sweep error {state.error_at ? `· ${fmtDateTime(state.error_at)} · ` : "· "}{state.error}</div>}
          </div>
        );
      })}
    </Region>
    </div>
  );
}

interface CloudScanData {
  timestamp: string;
  summary: { pass: number; fail: number; error: number; skip: number };
  targets: number;
  bySeverity: Record<string, number>;
  failing: CloudScanFail[];
  error?: string;
}

// Halo alarms: critical and high are flare, medium is halo, low is pewter.
const sevDim = (s: string): Dim => (s === "critical" || s === "high" ? "err" : s === "medium" ? "blue" : "neutral");
/** The row mark for a security finding: a warning glyph only for an alarm, a quiet bead otherwise. */
function SevMark({ severity }: { severity: string }) {
  const d = sevDim(severity);
  if (d === "err") return <AlertTriangle style={{ width: 14, height: 14, color: dimVar(d), flex: "none" }} />;
  return <span aria-hidden style={{ width: 14, display: "inline-flex", justifyContent: "center", flex: "none" }}><span style={{ width: 5, height: 5, borderRadius: "50%", background: dimVar(d) }} /></span>;
}

function CloudScanPanel() {
  const cloud = useCheckedApi<CloudScanData>("/api/bunker/security-scan", 5 * 60_000);
  const { d: scan, err, notConfigured, reason } = cloud;
  const sample = cloud.sample;
  const [showAll, setShowAll] = useState(false);

  const shown = scan ? (showAll ? scan.failing : scan.failing.slice(0, 10)) : [];

  if (notConfigured) {
    return (
      <Region name="cloud-scan" accent={QUIET} icon={<ShieldCheck size={15} />} title="Cloud Watch · Workflows Infra-Security" actions={<Pill dim="neutral">not set up</Pill>}>
        <QuietState title={reason ?? "No cloud security scanner is set up."} />
      </Region>
    );
  }

  return (
    <Region name="cloud-scan" accent={scan && scan.summary.fail > 0 ? WARN : GOOD} icon={<ShieldCheck size={15} />}
        title="Cloud Watch · Workflows Infra-Security"
        actions={
          scan ? (
            <>
              {sample && <SampleMark sample={sample} />}
              <span className="font-mono text-[12.5px] text-pewter whitespace-nowrap">{scan.targets} <W>targets · hourly</W></span>
              <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">
                {scan.summary.pass} <W>pass</W>
                <span className={scan.summary.fail > 0 ? "text-flare" : undefined}> · {scan.summary.fail} <W>fail</W></span>
                {" · "}{scan.summary.error} <W>errored</W>
              </span>
              {Object.entries(scan.bySeverity).map(([sev, n]) => (
                <span key={sev} className="font-mono text-[12.5px] whitespace-nowrap" style={{ color: dimVar(sevDim(sev)) }}>{n} <W>{sev}</W></span>
              ))}
            </>
          ) : (
            <Pill dim={err ? "err" : "neutral"}>{err ? "offline" : "…"}</Pill>
          )
        }>
      {err && <QuietState tone="warn" title="Signal lost · the cloud scan feed" body={plainError(err) || "It did not answer."} />}
      {scan && (
        <>
          <div className="grid gap-x-8 gap-y-4 grid-cols-1 md:grid-cols-2 min-w-0">
            <CheckResults summary={scan.summary} />
            <div className="flex flex-col gap-2 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">Failing checks by severity</span>
              <SegmentBar name="scan-severity" parts={SEVERITIES.map((s) => ({ key: s, label: s, value: scan.bySeverity[s] ?? 0, color: SEV_COLOR[s] }))} height={12}
                label={"Failing checks by severity: " + SEVERITIES.map((s) => (scan.bySeverity[s] ?? 0) + " " + s).join(", ")} />
              <Legend parts={SEVERITIES.map((s) => ({ key: s, label: s, value: scan.bySeverity[s] ?? 0, color: SEV_COLOR[s] }))} />
            </div>
          </div>
          {scan.failing.length > 10 && (
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <span className="text-[12.5px] font-semibold text-pewter">{showAll ? "Every failing check" : "The first 10 of " + scan.failing.length + " failing checks"}</span>
              <button onClick={() => setShowAll((v) => !v)} aria-expanded={showAll} className={`text-[13px] font-semibold cursor-pointer bg-transparent border-0 min-h-11 ${LINK}`}>
                {showAll ? "◂ Show fewer" : <>Show all <span className="font-mono font-normal text-[12.5px]">{scan.failing.length}</span> failing ▸</>}
              </button>
            </div>
          )}
          {shown.map((f, i) => (
            <div key={f.target + f.check + i} className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1 border-b border-line-1 min-w-0" style={{ padding: "6px 0", fontSize: 14 }}>
              <SevMark severity={f.severity} />
              <span className="text-[12.5px] font-semibold" style={{ color: dimVar(sevDim(f.severity)), flex: "none", width: 62 }}>
                {f.severity}
              </span>
              <span className="text-bone font-semibold truncate" style={{ flex: "0 1 200px", minWidth: 0 }} title={f.target}>{f.target}</span>
              <span className="text-ash font-medium basis-full sm:basis-auto sm:flex-1 min-w-0 break-words pl-[26px] sm:pl-0" style={{ overflowWrap: "anywhere" }}>{f.check}</span>
              <span className="text-pewter text-[12.5px] font-semibold pl-[26px] sm:pl-0" style={{ flex: "none" }}>{f.category}</span>
            </div>
          ))}
          {scan.failing.length > 10 && (
            <button
              onClick={() => setShowAll((v) => !v)}
              className={`self-start text-[13px] font-semibold cursor-pointer bg-transparent border-0 ${LINK}`}
              style={{ padding: "8px 0 0" }}
            >
              {showAll ? "◂ Show fewer" : <>Show all <span className="font-mono font-normal text-[12.5px]">{scan.failing.length}</span> failing ▸</>}
            </button>
          )}
          <div className={FOOT}>
            <Mixed text={`Last cloud scan ${fmtDateTime(scan.timestamp)} · the infra-security worker · hourly cron`} />
          </div>
        </>
      )}
    </Region>
  );
}
