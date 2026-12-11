"use client";
// The drawn parts of /bunker (Pulse ISA F44, ISC-1002): every probe by result, tier, lane and kind, the bays where probes
// fail, how fresh each feed is, the bays by kind, and the uptime roster as a grid of drawn sites. Each view takes its data
// as props, so tests/glow-bunker.test.tsx renders them without a server. Colours are theme variables only (HALO-13).
import { useState, type ReactNode } from "react";
import { BarRow, Expander, HeatMatrix, Legend, QuietState, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";

export interface ProbeLite { isc: string; check: string; status: string; tier?: string; lane?: string; type?: string; severity?: string; pageClass?: string }
export interface AppLite {
  name: string; type: string; platform?: string; pass: number; fail: number; skip: number;
  probes: ProbeLite[]; lastCommit?: { at: string; subject: string } | null;
  security?: { status: string; lastScan: string } | null;
}

const STATUS_ORDER = ["pass", "fail", "awaiting-attestation", "gated", "attested", "stale-attestation", "skip"] as const;
const STATUS_WORD: Record<string, string> = { pass: "pass", fail: "fail", "awaiting-attestation": "awaiting sign-off", gated: "gated", attested: "signed off", "stale-attestation": "sign-off stale", skip: "manual" };
const STATUS_COLOR: Record<string, string> = { pass: GOOD, fail: BAD, "awaiting-attestation": SERIES[4], gated: WARN, attested: SERIES[5], "stale-attestation": SERIES[6], skip: QUIET };

/** Every probe across the fleet by its result, in a fixed order; a result the harness adds later goes at the end. Pure. */
export function probeStatusParts(apps: readonly AppLite[]): Part[] {
  const n = new Map<string, number>();
  for (const a of apps) for (const p of a.probes) n.set(p.status, (n.get(p.status) ?? 0) + 1);
  const keys = [...STATUS_ORDER.filter((k) => n.has(k)), ...[...n.keys()].filter((k) => !(STATUS_ORDER as readonly string[]).includes(k)).sort()];
  return keys.map((k, i) => ({ key: k, label: STATUS_WORD[k] ?? k.replace(/-/g, " "), value: n.get(k)!, color: STATUS_COLOR[k] ?? SERIES[(i + 1) % SERIES.length]! }));
}

export const TIERS = ["code", "glance", "judge", "human"] as const;
const TIER_COLOR: Record<string, string> = { code: SERIES[0], glance: SERIES[3], judge: SERIES[5], human: SERIES[6] };
const TIER_WORD: Record<string, string> = { code: "code", glance: "glance", judge: "judge", human: "human" };

/** Probes by who checks them: code, a glance at the page, a model judge, or a human. Pure. */
export function tierParts(probes: ReadonlyArray<{ tier?: string }>): Part[] {
  const n: Record<string, number> = {};
  for (const p of probes) { const t = p.tier && (TIERS as readonly string[]).includes(p.tier) ? p.tier : "other"; n[t] = (n[t] ?? 0) + 1; }
  return [...TIERS, "other"].filter((t) => n[t]).map((t) => ({ key: t, label: TIER_WORD[t] ?? "other", value: n[t]!, color: TIER_COLOR[t] ?? QUIET }));
}

/** Format one bay's probe counts by tier. Pure. */
export function tierCountParts(tiers: Partial<Record<string, number>>): Part[] {
  return TIERS.filter((t) => (tiers[t] ?? 0) > 0).map((t) => ({ key: t, label: TIER_WORD[t]!, value: tiers[t]!, color: TIER_COLOR[t]! }));
}

export interface FailRow { name: string; fail: number; critical: number; total: number }

/** The bays with failing probes, most failures first, with how many of them are critical criteria. Pure. */
export function failRows(apps: readonly AppLite[]): FailRow[] {
  return apps.filter((a) => a.fail > 0)
    .map((a) => ({ name: a.name, fail: a.fail, total: a.pass + a.fail, critical: a.probes.filter((p) => p.status === "fail" && p.severity === "critical").length }))
    .sort((x, y) => y.fail - x.fail || y.critical - x.critical || x.name.localeCompare(y.name));
}

export const LANES = ["liveness", "integrity", "build"] as const;
export const LANE_COLS = ["pass", "fail", "awaiting-attestation", "gated", "skip"] as const;

/** Probes counted by lane and result, for the lane-by-result matrix. Pure. */
export function laneMatrix(apps: readonly AppLite[]): (lane: string, status: string) => number {
  const m = new Map<string, number>();
  for (const a of apps) for (const p of a.probes) { const k = (p.lane ?? "other") + "|" + p.status; m.set(k, (m.get(k) ?? 0) + 1); }
  return (lane, status) => m.get(lane + "|" + status) ?? 0;
}

const KIND_WORD: Record<string, string> = { bash: "shell check", "bun-test": "unit test", manual: "manual", glance: "glance", curl: "web request", screenshot: "screenshot", eval: "model eval", pairwise: "pairwise", "bun-property": "property test" };
/** Probes by the kind of check that runs them, largest first, each a series colour. Pure. */
export function kindParts(apps: readonly AppLite[]): Part[] {
  const n = new Map<string, number>();
  for (const a of apps) for (const p of a.probes) { const k = p.type ?? "other"; n.set(k, (n.get(k) ?? 0) + 1); }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v], i) => ({ key: k, label: KIND_WORD[k] ?? k.replace(/-/g, " "), value: v, color: SERIES[i % SERIES.length]! }));
}

/** The bays by kind (site, worker…), largest first. Pure. */
const CLASS_WORD: Record<string, string> = { contract: "contract", uptime: "uptime", security: "security" };
/** Probes by what they guard (the contract, uptime, security) and how many sit on critical criteria. Pure. */
export function guardParts(apps: readonly AppLite[]): Part[] {
  const n = new Map<string, number>();
  for (const a of apps) for (const p of a.probes) { const k = p.pageClass ?? "other"; n.set(k, (n.get(k) ?? 0) + 1); }
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([k, v], i) => ({ key: k, label: CLASS_WORD[k] ?? k, value: v, color: [SERIES[1], GOOD, SEV_COLOR_HIGH][i] ?? SERIES[(i + 3) % SERIES.length]! }));
}
export function criticalParts(apps: readonly AppLite[]): Part[] {
  let crit = 0, normal = 0, critFail = 0;
  for (const a of apps) for (const p of a.probes) { if (p.severity === "critical") { crit++; if (p.status === "fail") critFail++; } else normal++; }
  return [
    { key: "crit-fail", label: "critical, failing", value: critFail, color: BAD },
    { key: "crit", label: "critical, not failing", value: crit - critFail, color: WARN },
    { key: "normal", label: "normal", value: normal, color: QUIET },
  ].filter((p) => p.value > 0);
}
const SEV_COLOR_HIGH = WARN;

export function bayKindParts(apps: readonly AppLite[]): Part[] {
  const n = new Map<string, number>();
  for (const a of apps) n.set(a.type, (n.get(a.type) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v], i) => ({ key: k, label: k.replace(/-/g, " "), value: v, color: SERIES[(i + 2) % SERIES.length]! }));
}

const DAY = 86_400_000;
/** The bays by when their code last moved: today, this week, this month, longer, or never recorded. Pure. */
export function commitAgeParts(apps: readonly AppLite[], now: number): Part[] {
  const b = { day: 0, week: 0, month: 0, older: 0, none: 0 };
  for (const a of apps) {
    const t = a.lastCommit?.at ? Date.parse(a.lastCommit.at) : NaN;
    if (Number.isNaN(t)) { b.none++; continue; }
    const d = (now - t) / DAY;
    if (d < 1) b.day++; else if (d < 7) b.week++; else if (d < 30) b.month++; else b.older++;
  }
  return [
    { key: "day", label: "today", value: b.day, color: GOOD },
    { key: "week", label: "this week", value: b.week, color: SERIES[0] },
    { key: "month", label: "this month", value: b.month, color: SERIES[4] },
    { key: "older", label: "longer ago", value: b.older, color: QUIET },
    { key: "none", label: "not recorded", value: b.none, color: "var(--lead)" },
  ].filter((p) => p.value > 0);
}

export interface Feed { key: string; label: string; at: string | null; every: string; staleAfterMin: number; note?: string }
/** How fresh a feed is against how often it should run: fresh, late, or stale (or never read). Pure. */
export function feedState(f: Feed, now: number): "fresh" | "late" | "stale" | "none" {
  if (!f.at) return "none";
  const t = Date.parse(f.at);
  if (Number.isNaN(t)) return "none";
  const min = (now - t) / 60_000;
  return min <= f.staleAfterMin ? "fresh" : min <= f.staleAfterMin * 3 ? "late" : "stale";
}
const FEED_COLOR = { fresh: GOOD, late: WARN, stale: BAD, none: QUIET } as const;
const FEED_WORD = { fresh: "on time", late: "late", stale: "stale", none: "never read" } as const;

export function agoWords(iso: string | null, now: number): string {
  if (!iso) return "never";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(m)) return "unknown";
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  if (h < 48) return h + " h ago";
  return Math.round(h / 24) + " days ago";
}

/** When each feed behind the page last ran, as a row each: a dot in its state's colour, its words, and how long ago. */
export function FeedFreshness({ feeds, now }: { feeds: Feed[]; now: number }) {
  return (
    <div data-feed-freshness className="flex flex-col gap-1.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">When each feed last ran</span>
      {feeds.map((f) => {
        const s = feedState(f, now);
        const c = FEED_COLOR[s];
        return (
          <div key={f.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2.5 min-w-0 rounded-md px-2.5 py-2" style={s === "fresh" ? { boxShadow: "inset 0 -1px 0 var(--line-1)" } : { background: tint(c, 12), boxShadow: "inset 0 0 0 1px " + tint(c, 22) }}
            title={f.label + ": " + FEED_WORD[s] + (f.at ? " · last " + agoWords(f.at, now) : "") + " · runs " + f.every}>
            <Swatch color={c} round />
            <span className="min-w-0 text-[13px] text-bone leading-snug break-words">{f.label}<span className="text-pewter"> · {f.every}</span>{f.note && <span className="block text-[12px] text-ash">{f.note}</span>}</span>
            <span className="font-mono text-[12.5px] whitespace-nowrap" style={{ color: s === "fresh" ? "var(--ash)" : c }}>{agoWords(f.at, now)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** A labelled whole as one bar and its legend. */
export function PartsBar({ name, heading, parts, height = 10 }: { name: string; heading: ReactNode; parts: Part[]; height?: number }) {
  if (parts.length === 0) return null;
  return (
    <div data-parts-bar={name} className="flex flex-col gap-2 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">{heading}</span>
      <SegmentBar name={name} parts={parts} height={height} label={String(heading) + ": " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

/** The bays where probes fail: a bar each, the critical part in the alarm colour, a preview with the rest one click away. */
export function FailBars({ rows, onOpen, limit = 8 }: { rows: FailRow[]; onOpen?: (name: string) => void; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return <QuietState tone="good" title="No probe is failing" body="Every machine-checked criterion in the last run passed." />;
  const max = Math.max(1, ...rows.map((r) => r.fail));
  const shown = open ? rows : rows.slice(0, limit);
  return (
    <div data-fail-bars className="flex flex-col gap-1 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Failing probes per bay, critical criteria brightest</span>
      {shown.map((r) => {
        const body = (
          <>
            <span className="min-w-0 text-[13px] text-bone leading-snug break-words">{r.name}</span>
            <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
              {r.critical > 0 && <span style={{ width: (r.critical / max) * 100 + "%", minWidth: 3, background: BAD }} />}
              {r.fail - r.critical > 0 && <span style={{ width: ((r.fail - r.critical) / max) * 100 + "%", minWidth: 3, background: WARN }} />}
            </span>
            <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{fmt(r.fail)}</span><span className="text-pewter"> / {fmt(r.total)}</span></span>
          </>
        );
        const cls = "grid grid-cols-[minmax(0,1.2fr)_minmax(56px,1fr)_auto] items-center gap-x-3 min-w-0 min-h-[26px] w-full text-left";
        const title = r.name + ": " + r.fail + " of " + r.total + " probes failing" + (r.critical ? ", " + r.critical + " on critical criteria" : "");
        return onOpen
          ? <button key={r.name} type="button" onClick={() => onOpen(r.name)} title={title + " · open the bay"} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{body}</button>
          : <div key={r.name} title={title} className={cls}>{body}</div>;
      })}
      <Legend parts={[{ key: "c", label: "critical criteria", value: rows.reduce((n, r) => n + r.critical, 0), color: BAD }, { key: "n", label: "other criteria", value: rows.reduce((n, r) => n + r.fail - r.critical, 0), color: WARN }]} />
      {rows.length > limit && <Expander name="fail-bars" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " bays"} less={"The first " + limit} />}
    </div>
  );
}

/** Probes by lane and result as a matrix: each cell's depth is its count. */
export function LaneMatrix({ apps }: { apps: readonly AppLite[] }) {
  const v = laneMatrix(apps);
  const lanes = LANES.filter((l) => LANE_COLS.some((c) => v(l, c) > 0));
  if (lanes.length === 0) return <QuietState title="No probes recorded" body="Probes appear here after the first harness run." />;
  const rowColor = (r: string) => STATUS_COLOR[r] ?? QUIET;
  const LANE_WORD: Record<string, string> = { liveness: "Liveness", integrity: "Integrity", build: "Build" };
  const statuses = LANE_COLS.filter((c) => lanes.some((l) => v(l, c) > 0));
  return (
    <div data-lane-matrix className="flex flex-col gap-1.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Probes by result and lane</span>
      <HeatMatrix name="lanes" label="Probes by result (rows) and lane (columns)" rows={statuses} cols={lanes} value={(r, c) => v(c, r)} rowColor={rowColor}
        rowLabel={(r) => STATUS_WORD[r] ?? r} colLabel={(c) => LANE_WORD[c] ?? c} phoneCols={3} />
    </div>
  );
}

/** A name with a break opportunity after each dot, colon and hyphen, so a narrow tile wraps it between its parts, not inside a word. */
export function breakable(name: string): ReactNode[] {
  return name.split(/(?<=[.:\-])/).flatMap((part, i) => (i === 0 ? [part] : [<wbr key={i} />, part]));
}

export interface SiteLite { name: string; url: string; state: string; lastCheck: string | null; since: string | null; spark: number[] }
const SITE_COLOR: Record<string, string> = { green: GOOD, degraded: WARN };

/** The uptime roster as a grid of sites: each a tile in its state's colour, its name, its recent checks drawn as a strip. */
export function SiteGrid({ sites, clock }: { sites: readonly SiteLite[]; clock: (iso: string | null) => string }) {
  if (sites.length === 0) return <QuietState title="No sites on the roster" body="Sites appear once the uptime monitor checks them." />;
  const rank = (s: string) => (s === "green" ? 2 : s === "degraded" ? 1 : 0);
  const sorted = [...sites].sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
  return (
    <ul data-site-grid className="grid gap-2 grid-cols-2 lg:grid-cols-4 2xl:grid-cols-5 min-w-0">
      {sorted.map((s) => {
        const c = SITE_COLOR[s.state] ?? BAD;
        const pts = s.spark.slice(-48);
        const misses = s.spark.filter((v) => v !== 2).length;
        return (
          <li key={s.name} className="min-w-0 rounded-md px-2 sm:px-2.5 py-1.5 flex flex-col gap-1" style={{ background: tint(c, s.state === "green" ? 5 : 14), boxShadow: "inset 0 0 0 1px " + tint(c, s.state === "green" ? 14 : 40) }}
            title={s.name + " · " + s.state + (s.since ? " since " + s.since.slice(0, 10) : "") + " · " + s.spark.length + " checks, " + misses + " missed · last check " + clock(s.lastCheck)}>
            <div className="flex items-start sm:items-center gap-2 min-w-0">
              <span className="hidden sm:flex"><Swatch color={c} round /></span>
              <span className="text-[12px] sm:text-[13px] font-semibold text-bone min-w-0 flex-1 leading-snug" style={{ overflowWrap: "break-word" }}>{breakable(s.name)}</span>
              <span className="hidden sm:inline font-mono text-[12px] text-pewter whitespace-nowrap">{clock(s.lastCheck)}</span>
            </div>
            <span aria-hidden className="flex items-end gap-[1px] h-[12px] overflow-hidden">
              {pts.map((v, i) => <span key={i} className="flex-1 min-w-[1px] rounded-[1px]" style={{ height: v === 2 ? "100%" : v === 1 ? "60%" : "35%", background: v === 2 ? tint(GOOD, 45) : v === 1 ? WARN : BAD }} />)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** A bay's probes split by tier as a thin bar, for the bay row. */
export function TierStrip({ tiers, name }: { tiers: Partial<Record<string, number>>; name: string }) {
  const parts = tierCountParts(tiers);
  if (parts.length === 0) return null;
  return (
    <span className="block w-[120px] shrink-0">
      <SegmentBar name={"tiers-" + name} parts={parts} height={6} label={name + " probes by tier: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
    </span>
  );
}

/** Worker requests per month as bars, with the share of the plan's included requests as a ring of words. */
export function WorkerBars({ workers }: { workers: ReadonlyArray<{ name: string; reqPerDay: number; reqPerMonth: number }> }) {
  if (workers.length === 0) return null;
  const max = Math.max(1, ...workers.map((w) => w.reqPerMonth));
  return (
    <div data-worker-bars className="flex flex-col min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter mb-0.5">Requests a month, per monitoring worker</span>
      {workers.map((w, i) => <BarRow key={w.name} label={w.name} note={"· " + fmt(w.reqPerDay) + " a day"} value={w.reqPerMonth} max={max} color={SERIES[(i + 5) % SERIES.length]!} />)}
    </div>
  );
}
