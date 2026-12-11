"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { apiQuery, useApi } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import {
  DollarSign,
  AlertTriangle,
  TrendingUp,
  Cpu,
  Clock,
  BarChart3,
  ShieldCheck,
  CheckCircle2,
  XCircle,
} from "lucide-react";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { Expander, MiniTiles, QuietState, Region, BAD, GOOD, QUIET, WARN, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { ToneTiles, type Tile } from "@/app/achilles/AchillesViews";
import { plainRegistryText } from "@/lib/plain-text";
import { CostDial, DayColumns, FailureDays, GuardDial, alertWords, SiteDonut, SpendDonut, Sub, ToolRates, WindowRing, SegmentBar, breakdownParts, modelColor, modelName, modelParts, parseSiteLine, pct, plainPaths, sitePath, type SiteLine } from "./PerformanceViews";
import { TabFreshnessPill } from "@/components/TabFreshnessPill";
import { READING_BACKING } from "@/components/ReadingSurface";
import { fmtClock, fmtDateTime } from "@/lib/time";
import { countWord, noun } from "@/lib/count-words";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  TabBar,
  type TabSpec,
} from "@/components/ui/chrome";

// Halo table type: column labels Jura 600 12.5 pewter, words Jura 600 ash, values mono halo.
const TH = "py-1.5 pr-3 text-[12.5px] font-semibold text-pewter";
/** A sub-line that mixes words and numbers: numbers stay mono, words go to Jura. */
function Mixed({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\$?\d[\d.,:/%KMB]*)/).map((part, i) =>
        i % 2 ? <span key={i} className="font-mono">{part}</span> : part ? <span key={i} className="font-sans font-semibold text-[12.5px]">{part}</span> : null
      )}
    </>
  );
}

type Tab = "cost" | "failures" | "anthropic";


interface AnthropicSnapshot {
  ts: string;
  subscription: { five_hour_pct: number | null; seven_day_pct: number | null };
  api_spend: { month_used_usd: number | null; source: string };
  call_sites: { total: number; bypass: number; legit: number; new_since_baseline: string[] };
  alerts: string[];
}

interface AnthropicCallSite {
  file: string;
  line: number;
  classification: "bypass" | "legit" | "unknown";
  reason: string;
}

interface AnthropicData {
  current: AnthropicSnapshot | null;
  history: AnthropicSnapshot[];
  total_entries: number;
  sites: AnthropicCallSite[];
  baseline_updated: string | null;
}

interface CostData {
  days: number;
  totalSessions: number;
  totalCost: number;
  totalTokens: number;
  avgCostPerSession: number;
  costBreakdown: { input: number; output: number; cacheWrite: number; cacheRead: number };
  byModel: Array<{ model: string; cost: number; sessions: number; tokens: number }>;
  dailyCosts: Array<{ day: string; cost: number }>;
  topSessions: Array<{
    sessionId: string;
    project: string;
    primaryModel: string;
    messageCount: number;
    costTotal: number;
    totalTokens: number;
    firstTimestamp: string;
    lastTimestamp: string;
  }>;
}

interface FailureData {
  totalFailures: number;
  totalCalls: number;
  overallRate: number;
  byTool: Array<{ tool: string; failures: number; calls: number; failureRate: number }>;
  trend: Array<{ day: string; failures: number; total: number; rate: number }>;
}

function formatCost(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}K`;
  // Cents are the finest a reader acts on; four decimals only below a cent.
  if (n >= 0.01 || n === 0) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4)}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function shortModel(m: string): string {
  if (m.includes("fable")) {
    const ver = m.match(/fable-(\d+)/)?.[1];
    return ver ? `Fable ${ver}` : "Fable";
  }
  if (m.includes("opus")) return "Opus";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("sonnet")) return "Sonnet";
  return m.slice(0, 20);
}

const rowHoverIn = (e: React.MouseEvent<HTMLTableRowElement>) => (e.currentTarget.style.background = "var(--surface-3)");
const rowHoverOut = (e: React.MouseEvent<HTMLTableRowElement>) => (e.currentTarget.style.background = "transparent");

/** What a tab says while its read has not answered: still loading, or the read itself failed. */
function Unread({ what, failed }: { what: string; failed: boolean }) {
  return failed
    ? <QuietState tone="warn" icon={<AlertTriangle size={16} />} title={`Couldn't load the ${what}.`} body="Pulse did not answer this read. It tries again every few minutes; the other tabs still show." />
    : <div className="py-8 text-[14px] font-semibold text-pewter">Loading {what}...</div>;
}

function CostTab({ data, failed }: { data: CostData | null; failed: boolean }) {
  if (!data) return <Unread what="cost data" failed={failed} />;
  const sample = sampleOf(data);
  const isEmpty = !sample && data.totalSessions === 0 && data.totalCost === 0 && data.totalTokens === 0;
  const perM = data.totalTokens > 0 ? (data.totalCost / data.totalTokens) * 1_000_000 : 0;
  const maxSession = Math.max(0.01, ...data.topSessions.slice(0, 15).map((s) => s.costTotal));
  const TILES: Tile[] = [
    { key: "sessions", label: "Sessions", value: data.totalSessions, color: SERIES[1] },
    { key: "avg", label: "Avg / Session", value: null, color: SERIES[3] },
    { key: "tokens", label: "Total Tokens", value: null, color: SERIES[4] },
  ];
  const tileText: Record<string, string> = { avg: formatCost(data.avgCostPerSession), tokens: formatTokens(data.totalTokens) };
  // every sampled card says so in its own header; the setup action stands once, under the headline
  const chip = sample ? <SampleMark sample={sample} compact /> : undefined;
  return (
    <div className="flex flex-col gap-6 min-w-0" data-sampled={sample ? "" : undefined}>
      {sample && <SampleMark sample={sample} />}
      {isEmpty && (
        <EmptyStateGuide
          section="Performance"
          description="Runtime telemetry — tool latency, model timing, agent durations. Populates as you use LifeOS."
          hideInterview
          daPromptExample="show me where my sessions are spending time"
        />
      )}
      {/* the dial and the figures stand on one near-opaque plate, so the room's globe never runs under the readouts (F67 wave 7) */}
      <div data-band="cost-top" className="grid gap-x-12 gap-y-8 grid-cols-1 lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] items-center min-w-0 rounded-2xl p-3 sm:p-4" style={{ background: "color-mix(in srgb, var(--abyss) 94%, transparent)", boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
        {data.dailyCosts.length > 1
          ? <CostDial days={data.dailyCosts.slice(-Math.min(30, data.days)).map((d) => ({ day: d.day, value: d.cost }))} total={data.totalCost} format={formatCost} />
          : <QuietState title={formatCost(data.totalCost) + " spent so far"} body="One day of data so far; the daily dial starts with the second day." />}
        <div className="flex flex-col gap-5 min-w-0">
          {/* the figures sit on one near-opaque plate, so the room's globe never shows through the numbers (Pulse ISA F67) */}
          <div data-cost-figures className="flex flex-col gap-3 rounded-xl p-3 min-w-0" style={{ background: "var(--abyss)", boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
            {TILES.map((t) => (
              <div key={t.key} className="rounded-lg px-3.5 py-2.5 min-w-0 flex flex-col gap-1" style={{ background: "linear-gradient(140deg, " + tint(t.color, 12) + ", " + tint(t.color, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(t.color, 26) }}>
                <span className="text-[12.5px] font-semibold text-pewter">{t.label}</span>
                <span className="font-sans font-light text-[28px] leading-none tabular-nums" style={{ color: t.color }}>{tileText[t.key] ?? (t.value ?? 0).toLocaleString()}</span>
              </div>
            ))}
          </div>
          <MiniTiles name="spend-rates" tiles={[
            { k: "Per 1M tokens", v: formatCost(perM), c: SERIES[5], title: "Cost divided by tokens over the window" },
            { k: "Tokens / session", v: formatTokens(data.totalSessions ? data.totalTokens / data.totalSessions : 0), c: SERIES[2] },
          ]} />
          </div>
          <Region name="daily-cost" accent={SERIES[0]} icon={<TrendingUp size={15} />} title="Daily Cost Trend" meta={data.days + "d"} actions={chip}>
            {data.dailyCosts.length > 1 ? (
              <DayColumns name="daily-cost" days={data.dailyCosts.slice(-Math.min(90, data.days)).map((d) => ({ day: d.day, value: d.cost }))} format={formatCost} height={110} />
            ) : (
              <QuietState title="One day of data so far" body="The daily columns start with the second day." />
            )}
          </Region>
        </div>
      </div>
      <div id="cost-split" data-band="cost-split" className="grid gap-6 grid-cols-1 lg:grid-cols-2 items-stretch min-w-0">
        <Region name="breakdown" accent={SERIES[4]} icon={<BarChart3 size={15} />} title="Cost Breakdown" meta="share of total" actions={chip}>
          <SpendDonut name="breakdown" parts={breakdownParts(data.costBreakdown)} total={data.totalCost} sub="by token kind" />
          <div className="flex flex-col gap-2 min-w-0">
            <Sub>Cache against fresh tokens</Sub>
            <SegmentBar name="cache-share" parts={breakdownParts(data.costBreakdown).filter((p) => p.value > 0)} height={12} label="Cost by token kind as one bar" />
          </div>
        </Region>
        <Region name="by-model" accent={SERIES[1]} icon={<Cpu size={15} />} title="Cost by Model" meta={countWord(data.byModel.length, "model")} actions={chip}>
          <SpendDonut name="models" parts={modelParts(data.byModel)} total={data.totalCost} sub="by model" />
          {/* The donut's list already gives each model's spend and share; this one adds what it does not: sessions and the
              cost of one (Pulse ISA ISC-1340, no amount drawn twice in one card). */}
          <div data-model-sessions className="flex flex-col min-w-0">
            <Sub>Sessions by model</Sub>
            {/* One row per model: a model's name never breaks across lines ("model-" / "medium" in two columns). */}
            <div className="grid grid-cols-1 gap-x-6 min-w-0">
              {data.byModel.map((m) => (
                <div key={m.model} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 py-0.5 text-[13px] min-w-0" title={m.model}>
                  <span className="min-w-0 text-bone break-words"><span aria-hidden className="inline-block w-2 h-2 rounded-full mr-2 align-middle" style={{ background: modelColor(m.model) }} /><span className="whitespace-nowrap">{modelName(m.model)}</span></span>
                  <span className="font-mono text-[12.5px] whitespace-nowrap"><span className="text-halo">{m.sessions.toLocaleString()}</span><span className="text-pewter">{" " + noun(m.sessions, "session")}{m.sessions > 0 ? " · " + formatCost(m.cost / m.sessions) + " each" : ""}</span></span>
                </div>
              ))}
            </div>
          </div>
        </Region>
      </div>
      <Region name="top-sessions" accent={SERIES[5]} icon={<Clock size={15} />} title="Most Expensive Sessions" meta={"top " + Math.min(15, data.topSessions.length)} actions={chip}>
        <div className="overflow-x-auto min-w-0">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-line-1">
                <th className={"text-left " + TH}>Cost</th>
                <th className={"text-left " + TH + " hidden sm:table-cell"} style={{ width: "28%" }}>Share of the top session</th>
                <th className={"text-left " + TH}>Model</th>
                <th className={"text-right " + TH + " hidden sm:table-cell"}>Msgs</th>
                <th className={"text-right " + TH}>Tokens</th>
                <th className={"text-left " + TH + " pl-3 sm:pl-5"}>Date</th>
              </tr>
            </thead>
            <tbody>
              {data.topSessions.slice(0, 15).map((s) => (
                <tr key={s.sessionId} className="border-b border-line-1 transition-colors" onMouseEnter={rowHoverIn} onMouseLeave={rowHoverOut}>
                  <td className="py-1.5 pr-3 font-mono text-halo whitespace-nowrap">{formatCost(s.costTotal)}</td>
                  <td className="py-1.5 pr-3 hidden sm:table-cell"><span aria-hidden className="block h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(3, (s.costTotal / maxSession) * 100) + "%", background: modelColor(s.primaryModel) }} /></span></td>
                  <td className="py-1.5 pr-3 font-semibold whitespace-nowrap" style={{ color: modelColor(s.primaryModel) }}>{shortModel(s.primaryModel)}</td>
                  <td className="py-1.5 pr-3 text-right font-mono text-halo hidden sm:table-cell">{s.messageCount}</td>
                  <td className="py-1.5 pr-3 text-right font-mono text-halo">{formatTokens(s.totalTokens)}</td>
                  <td className="py-1.5 pl-3 sm:pl-5 font-mono text-pewter whitespace-nowrap"><span className="sm:hidden">{(s.lastTimestamp || "").slice(5, 10)}</span><span className="hidden sm:inline">{(s.lastTimestamp || "").slice(0, 10)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Region>
    </div>
  );
}

function FailuresTab({ data, failed }: { data: FailureData | null; failed: boolean }) {
  if (!data) return <Unread what="failure data" failed={failed} />;
  if (data.totalCalls === 0) return <QuietState title="No tool calls recorded yet" body="Tool failures are counted here as you use LifeOS." />;
  const sample = sampleOf(data);
  const top = data.byTool[0];
  const latest = data.trend.length >= 2 ? data.trend[data.trend.length - 1] : undefined;
  const tone = (r: number) => (r >= 5 ? BAD : r >= 2 ? WARN : GOOD);
  const TILES: Tile[] = [
    { key: "rate", label: "Overall Failure Rate", value: null, color: tone(data.overallRate), note: data.totalFailures.toLocaleString() + " failures / " + data.totalCalls.toLocaleString() + " calls", share: Math.min(1, data.overallRate / 10) },
    { key: "top", label: "Top Offender", value: null, color: top ? tone(top.failureRate) : QUIET, note: (top?.failures ?? 0).toLocaleString() + " failures (" + pct(top?.failureRate ?? 0) + ")" },
    { key: "trend", label: "Trend", value: null, color: latest ? tone(latest.rate) : QUIET, note: "Most recent day" },
  ];
  const tileText: Record<string, string> = { rate: pct(data.overallRate), top: top?.tool || "—", trend: latest ? pct(latest.rate) : "—" };
  return (
    <div className="flex flex-col gap-6 min-w-0">
      {sample && <SampleMark sample={sample} />}
      <div className="grid gap-3 grid-cols-1 sm:grid-cols-3 min-w-0">
        {TILES.map((t) => (
          <div key={t.key} className="rounded-lg px-3.5 py-2.5 min-w-0 flex flex-col gap-1.5" style={{ background: "linear-gradient(140deg, " + tint(t.color, 12) + ", " + tint(t.color, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(t.color, 26) }}>
            <span className="text-[12.5px] font-semibold text-pewter">{t.label}</span>
            <span className="font-sans font-light text-[30px] leading-none tabular-nums break-words" style={{ color: t.color }}>{tileText[t.key]}</span>
            {t.share !== undefined && <span aria-hidden className="block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(3, t.share * 100) + "%", background: t.color }} /></span>}
            <span className="text-[12px] text-ash"><Mixed text={t.note ?? ""} /></span>
          </div>
        ))}
      </div>
      <div id="failure-bands" data-band="failures" className="grid gap-6 grid-cols-1 lg:grid-cols-2 items-stretch min-w-0">
        <Region name="failure-days" accent={WARN} icon={<TrendingUp size={15} />} title="7-Day Failure Rate" meta={countWord(data.trend.length, "day")}>
          {data.trend.length > 1
            ? <FailureDays days={data.trend} />
            : <QuietState title="One day of data so far" body="The daily rate starts with the second day." />}
        </Region>
        <Region name="tool-rates" accent={SERIES[3]} icon={<BarChart3 size={15} />} title="Failure Rate by Tool" meta={data.byTool.filter((t) => t.failures > 0).length + " tools failed"}>
          <ToolRates tools={data.byTool} />
        </Region>
      </div>
    </div>
  );
}

function AnthropicTab({ data, failed }: { data: AnthropicData | null; failed: boolean }) {
  const [bypassOnly, setBypassOnly] = useState(false);
  const [allSites, setAllSites] = useState(false);
  if (!data) return <Unread what="Anthropic cost data" failed={failed} />;
  if (!data.current)
    return <QuietState title="No ledger entries yet" body="The cost tracker is not scheduled on this install, so no subscription, spend or call-site samples have been recorded." />;

  const snap = data.current;
  const sample = sampleOf(data);
  const fiveH = snap.subscription.five_hour_pct;
  const sevenD = snap.subscription.seven_day_pct;
  const apiSpend = snap.api_spend.month_used_usd;
  // The inventory comes from the full scan when it is there, else from the newest snapshot's list of new call sites.
  const scanned: SiteLine[] = data.sites.length > 0
    ? data.sites.map((s) => ({ path: sitePath(plainRegistryText(s.file)), line: s.line, cls: s.classification, reason: s.reason }))
    : snap.call_sites.new_since_baseline.map(parseSiteLine);
  const fromScan = data.sites.length > 0;
  const bypassN = fromScan ? scanned.filter((s) => s.cls === "bypass").length : snap.call_sites.bypass;
  const legitN = fromScan ? scanned.filter((s) => s.cls === "legit").length : snap.call_sites.legit;
  const unknownN = fromScan ? scanned.filter((s) => s.cls === "unknown").length : Math.max(0, snap.call_sites.total - snap.call_sites.bypass - snap.call_sites.legit);
  // public issue #1843, @jacobo-ortiz — an unscanned inventory is unknown, never a clean bill
  const sitesMeasured = fromScan || snap.call_sites.total > 0;
  const rank = (c: string) => (c === "bypass" ? 0 : c === "unknown" ? 1 : 2);
  const listed = [...scanned].filter((s) => !bypassOnly || s.cls === "bypass").sort((a, b) => rank(a.cls) - rank(b.cls));
  const shown = allSites ? listed : listed.slice(0, 12);
  const CLS = { bypass: { icon: XCircle, c: "var(--flare)" }, unknown: { icon: AlertTriangle, c: "var(--warn)" }, legit: { icon: CheckCircle2, c: "var(--ok)" } } as const;
  const hist = data.history.map((h) => ({ day: fmtClock(h.ts), value: h.subscription.five_hour_pct ?? h.subscription.seven_day_pct ?? 0, note: "sites " + h.call_sites.total + ", bypass " + h.call_sites.bypass + (h.alerts.length ? ", " + h.alerts.length + " alerts" : "") }));
  const histWindow = data.history.some((h) => h.subscription.five_hour_pct !== null) ? "5-hour" : "7-day";

  return (
    <div className="flex flex-col gap-6 min-w-0">
      {sample && <SampleMark sample={sample} />}
      <div data-band="anthropic-top" className="grid gap-6 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] items-stretch min-w-0">
        <Region name="windows" accent={sevenD !== null && sevenD >= 80 ? WARN : GOOD} icon={<ShieldCheck size={15} />} title="Subscription windows">
          {/* The dial over its two windows, so the card's height is its content and matches the alerts and spend beside it. */}
          <div className="flex flex-col justify-between gap-5 min-w-0 flex-1">
            <GuardDial sevenDay={sevenD} fiveHour={fiveH} guardedPct={bypassN + legitN + unknownN > 0 ? Math.round((legitN / (bypassN + legitN + unknownN)) * 100) : null} />
            <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 min-w-0 pt-4 border-t border-line-1">
              <div aria-label="Subscription 5h"><WindowRing pct={fiveH} label="Subscription 5h" size={60} /></div>
              <div aria-label="Subscription 7d"><WindowRing pct={sevenD} label="Subscription 7d" size={60} /></div>
            </div>
          </div>
        </Region>
        <div className="flex flex-col gap-6 min-w-0">
          {snap.alerts.length > 0 && (
            <div data-alerts className="flex flex-col gap-2 rounded-md px-3.5 py-3 min-w-0" style={{ background: "linear-gradient(90deg, " + tint(BAD, 14) + ", " + tint(BAD, 4) + " 85%), " + READING_BACKING.background, boxShadow: "inset 0 0 0 1px " + tint(BAD, 30) }}>
              <div className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-flare halo-alarm" /><span className="text-[17px] font-bold text-flare">Active Alerts · {snap.alerts.length}</span></div>
              <ul className="text-[13.5px] font-semibold leading-[1.45] space-y-1 text-bone min-w-0">
                {snap.alerts.map((a, i) => <li key={i} className="break-words"><span className="text-flare">•</span> {alertWords(plainRegistryText(a))}</li>)}
              </ul>
            </div>
          )}
          <Region name="call-site-mix" className="flex-1" accent={bypassN > 0 ? BAD : GOOD} icon={<XCircle size={15} />} title="Spend and call sites" meta={fromScan ? "full scan" : "newest sample"}>
            <div className="grid gap-5 grid-cols-1 md:grid-cols-[auto_minmax(0,1fr)] items-center min-w-0">
            <SiteDonut bypass={bypassN} legit={legitN} unknown={unknownN} />
            <ToneTiles name="anthropic" cols="grid-cols-1" active={bypassOnly ? "bypass" : null} onPick={(k) => { if (k === "bypass" || k === null) setBypassOnly(k === "bypass"); }} tiles={[
              { key: "spend", label: "API Spend MTD", value: null, display: apiSpend !== null ? "$" + apiSpend.toFixed(2) : undefined, color: apiSpend !== null && apiSpend > 5 ? WARN : SERIES[5], note: apiSpend !== null ? snap.api_spend.source.replace(/_/g, " ") : "not available right now" },
              { key: "bypass", label: "Bypass call sites", value: sitesMeasured ? bypassN : null, color: bypassN > 0 ? BAD : sitesMeasured ? GOOD : QUIET, note: bypassN > 0 ? "review and patch" : sitesMeasured ? "all guarded" : "not measured" },
            ]} />
            </div>
            <span className="font-mono text-[12px] text-pewter"><span className="font-sans font-semibold text-[12.5px]">Baseline</span> {data.baseline_updated ? fmtDateTime(data.baseline_updated) : "none"} · {snap.call_sites.new_since_baseline.length} <span className="font-sans font-semibold text-[12.5px]">new since it</span></span>
          </Region>
        </div>
      </div>
      <div id="call-sites" className="min-w-0"><Region name="call-sites" accent={SERIES[6]} icon={<Cpu size={15} />} title={"Call Sites (" + (bypassOnly ? listed.length : scanned.length) + ")"} meta={fromScan ? undefined : "new since the baseline"}
        actions={<span className="font-mono text-[12px] text-pewter"><span className="font-sans font-semibold text-[12.5px]">Baseline</span> {data.baseline_updated ? fmtDateTime(data.baseline_updated) : "none"}</span>}>
        {scanned.length === 0 ? <QuietState title={sitesMeasured ? "No call sites listed" : "Call sites not measured"} body="The guard's scan lists each site here once it has run." /> : (
          <div data-reading-well className="flex flex-col min-w-0 rounded-md px-4 py-2" style={READING_BACKING}>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-x-8 min-w-0">
              {shown.map((s, i) => {
                const k = (s.cls in CLS ? s.cls : "unknown") as keyof typeof CLS;
                const Icon = CLS[k].icon;
                return (
                  <div key={i} className="grid grid-cols-[14px_minmax(0,1fr)] items-start gap-x-2.5 py-2 border-b border-line-1 min-w-0">
                    <Icon className="w-3.5 h-3.5 mt-[3px]" style={{ color: CLS[k].c }} />
                    <div className="min-w-0 flex flex-col gap-0.5">
                      <div data-literal className="mono text-[12.5px] leading-[1.35] break-all" style={{ color: k === "legit" ? "var(--bone)" : CLS[k].c }}>{s.path}{s.line !== null ? <span className="text-pewter">{":" + s.line}</span> : null}</div>
                      {s.reason && <div className="text-ash text-[12.5px] leading-[1.4]">{plainPaths(plainRegistryText(s.reason))}</div>}
                    </div>
                  </div>
                );
              })}
            </div>
            {listed.length > 12 && <div className="pt-2.5 pb-1"><Expander name="call-sites" open={allSites} onToggle={() => setAllSites((o) => !o)} more={"Show all " + listed.length} less="Show the first 12" /></div>}
          </div>
        )}
      </Region></div>
      <Region name="usage-24h" accent={SERIES[3]} icon={<Clock size={15} />} title="Last 24h — subscription usage" meta={"share of the " + histWindow + " window used, sampled hourly"}>
        {data.history.length === 0 ? (
          <QuietState title="Waiting for hourly samples" body="The first hourly sample draws the usage columns." />
        ) : (
          <DayColumns name="usage" days={hist} format={pct} height={120} alarm={(v) => v >= 90} />
        )}
        <div className="flex items-center justify-between flex-wrap gap-2">
          <span className="font-mono text-[12px] text-pewter">{data.total_entries} <span className="font-sans font-semibold text-[12.5px]">total ledger entries</span></span>
          <span className="font-mono text-[12px] text-pewter"><span className="font-sans font-semibold text-[12.5px]">Last sample</span> {fmtClock(snap.ts)}</span>
        </div>
        <p className="text-[12.5px] text-pewter leading-snug">The cost tracker keeps this ledger: it takes a sample every hour, can re-scan the call sites, and can lock a new known-good baseline.</p>
      </Region>
    </div>
  );
}

const TABS: TabSpec<Tab>[] = [
  { id: "cost", label: "Cost", icon: DollarSign },
  { id: "failures", label: "Failures", icon: AlertTriangle },
  { id: "anthropic", label: "Anthropic", icon: ShieldCheck },
];

/** The cost, failure and Anthropic reads take 2 s or more and change when a session ends; five minutes is the fastest worth asking (ISC-57). */
const PERF_POLL_MS = 300_000;
/** How long the slow failure read may take before it counts as failed. */
const FAILURE_READ_MS = 90_000;

export default function PerformancePage() {
  const [tab, setTab] = useState<Tab>("cost");
  // A link may open a tab (?tab=failures) and a section in it (#call-sites); the section is scrolled to once its data has drawn.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t === "cost" || t === "failures" || t === "anthropic") setTab(t);
  }, []);
  const [days, setDays] = useState(30);
  const { data: costData = null, isError: costFailed } = useApi<CostData>(`/api/performance/cost?days=${days}`, { refetchInterval: PERF_POLL_MS, placeholderData: keepPreviousData });
  // The failure read takes about 40 s and holds the server while it runs (2026-11-30), so it waits for its tab and gets
  // longer than the shared 30 s read limit; once read, it stays and refreshes on the same five minutes.
  const [failuresWanted, setFailuresWanted] = useState(false);
  useEffect(() => { if (tab === "failures") setFailuresWanted(true); }, [tab]);
  const { data: failureData = null, isError: failureFailed } = useQuery<FailureData>({ ...apiQuery<FailureData>("/api/performance/failures", "json", FAILURE_READ_MS), refetchInterval: PERF_POLL_MS, enabled: failuresWanted });
  const { data: anthropicData = null, isError: anthropicFailed } = useApi<AnthropicData>("/api/performance/anthropic-cost", { refetchInterval: PERF_POLL_MS });

  // The page line: one sentence for the tab in view, from the data it shows.
  const line: ReactNode = (() => {
    if (tab === "cost" && costData) {
      const top = [...costData.byModel].sort((a, b) => b.cost - a.cost)[0];
      const share = top ? Math.round((top.cost / Math.max(costData.totalCost, 0.01)) * 100) : 0;
      // The total itself is drawn once, in the dial; the line says where it went.
      return top ? `${share}% of the last ${costData.days} days' spend went to ${shortModel(top.model)}` : `Spend over the last ${costData.days} days`;
    }
    if (tab === "failures" && failureData) {
      const top = failureData.byTool[0];
      return `${pct(failureData.overallRate)} of tool calls failed${top && top.failures > 0 ? `, ${top.tool} most often` : ""}`;
    }
    if (tab === "anthropic" && anthropicData?.current) {
      const c = anthropicData.current;
      const bypass = anthropicData.sites.filter((x) => x.classification === "bypass").length;
      if (bypass > 0) return `${bypass} call ${bypass === 1 ? "site bypasses" : "sites bypass"} the subscription guard`;
      const five = c.subscription.five_hour_pct, week = c.subscription.seven_day_pct;
      if (five === null && week === null) return "No subscription reading in the newest sample";
      if (five === null) return `Subscription at ${week}% of the week; no 5-hour reading in the newest sample`;
      return `Subscription at ${five}% of the 5-hour window and ${week ?? 0}% of the week`;
    }
    return null;
  })();

  const scrolled = useRef(false);
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id || scrolled.current) return;
    const el = document.getElementById(id);
    if (el) { el.scrollIntoView({ block: "start" }); scrolled.current = true; }
  }, [tab, costData, failureData, anthropicData]);

  const daysSwitcher = (
    <div className="flex items-center gap-4">
      {[7, 30, 90].map((d) => (
        <button
          key={d}
          type="button"
          onClick={() => setDays(d)}
          aria-pressed={days === d}
          className={`pb-1 font-mono text-[13px] cursor-pointer transition-colors bg-transparent border-0 border-b-2 ${
            days === d ? "text-hand border-[color:var(--hand)]" : "text-ash border-transparent hover:text-halo"
          }`}
        >
          {d}d
        </button>
      ))}
    </div>
  );

  return (
    <PageShell>
      <PageHeader
        icon={BarChart3}
        title="Performance"
        subtitle="Runtime cost, tool failures, and Anthropic subscription guardrails."
        actions={
          <div className="flex items-center gap-x-6 gap-y-2 flex-wrap">
            <TabFreshnessPill />
            {tab === "cost" && daysSwitcher}
          </div>
        }
      />
      {/* The freshness pill lives in this page header. The shared header also mounts one at the end of
          its System nav row, where it breaks the nav; on this page that copy is hidden. */}
      <span data-performance-page hidden />
      <style>{`body:has([data-performance-page]) header nav[aria-label="System"] + * { display: none !important; }`}</style>
      <TabBar tabs={TABS} active={tab} onChange={setTab} />
      {line && <p data-page-line className="font-sans font-normal text-[18px] sm:text-[21px] leading-[1.35] text-bone min-w-0 break-words max-w-[72ch]">{line}</p>}
      {tab === "cost" && <CostTab data={costData} failed={costFailed} />}
      {tab === "failures" && <FailuresTab data={failureData} failed={failureFailed} />}
      {tab === "anthropic" && <AnthropicTab data={anthropicData} failed={anthropicFailed} />}
    </PageShell>
  );
}
