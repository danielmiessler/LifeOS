"use client";

import { useMemo, useState, type ReactNode } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { Gauge, Coins, MessagesSquare } from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  TabBar,
  EmptyState,
  Gauge as GaugeRing,
  Pill,
  type Dim,
} from "@/components/ui/chrome";
import { HaloRing } from "../velocity/HaloRing";
import { HaloDial, Legend, Region, RadialBars, RingLegend, Swatch, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { accountCardMarks, type CardMarks } from "@/lib/usage-cards";
import { fmtDateTime, fmtWeekdayClock } from "@/lib/time";
import { armNote, ceilingNote } from "./overageNote";
import { useTemplateMode } from "@/lib/use-template-mode";
import { loginColor } from "./loginTone";
import { accountErrorWords, bindingWindow, bindingWords } from "./accountWords";

/**
 * Usage tab — Claude Code and Codex account headroom, subscription utilization, durable token/cost/model usage.
 * Zero data here; fetches /api/usage/{summary,trend,models}. The durable per-day
 * store behind trend/models is written nightly by LIFEOS/TOOLS/UsageAggregator.ts.
 */

interface Totals { totalTokens: number; costUsd: number; messages: number }
interface Summary {
  ts: string | null;
  subscription: { fiveHourPct: number | null; sevenDayPct: number | null };
  monthUsedUsd: number | null;
  monthUsedSource: string | null;
  today: Totals; week: Totals; month: Totals;
  hasDaily: boolean; daysTracked: number;
}
interface AcctWindow { pct: number | null; resets_at: string | null; active: boolean }
/** Fields marked optional below are also withheld while observer mode is on (Pulse ISA F73, the /api/usage/accounts policy). */
interface Account {
  slug: string; email: string; status: "ok" | "expired" | "needs-login" | "error" | "wrong-org";
  /** Pulse-computed: active is slug === active_slug (at most one card); org_label is "Personal" or the org name. */
  active?: boolean; org_label?: string | null; kind?: "personal" | "team";
  five_hour?: AcctWindow; seven_day?: AcctWindow;
  windows?: { name: string; pct: number; resets_at: string | null; active: boolean }[];
  extra?: { enabled?: boolean; used_cents?: number; limit_cents?: number; reached: boolean };
  headroom: number | null; binding?: string; fetched_at?: string; error?: string; login?: string;
  resets?: { available: number; total?: number; usable_now: boolean; grants?: { id: string; label: string; left: number; total: number; usable_now: boolean; ends_at: string | null }[]; weekly: { available: boolean; next_available_at: string | null; per_week: number } | null };
}
interface Accounts {
  fetched_at: string | null; active_email: string | null; active_slug?: string | null; stale: boolean; accounts: Account[];
  recommendation: { current?: string | null; best?: string | null; best_headroom?: number | null; switch: boolean; reason?: string } | null;
  /** A read or poll failure, so an empty list is not mistaken for "no accounts" (public issue #2508, @drpaulobernardy). */
  error?: string;
}
interface CodexBody { accounts?: CodexAccount[]; error?: string; configured?: boolean; reason?: string }
interface CodexAccount {
  slug?: string; status?: "ok" | "needs-login"; login?: string;
  email: string; plan: string; source: string; fetched_at: string | null; limit_reached: boolean; stale: boolean;
  resets?: { available: number; applicable: number } | null;
  windows: { label: string; pct: number; resets_at: string | null }[];
}
interface TrendPoint { label: string; totalTokens: number; costUsd: number; messages: number }
interface ModelRow { model: string; messages: number; totalTokens: number; costUsd: number; pct: number }
interface OverageRow { vendor: "openai" | "anthropic"; lane: string; model: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }
interface OverageCall { ts: string; vendor: string; lane: string; model: string; inputTokens: number; outputTokens: number; costUsd: number; sessionId?: string; reason?: string }
interface Overage {
  month: string; ceilingUsd: number; spentUsd: number; remainingUsd: number; byVendor: OverageRow[];
  armed: { armed: boolean; sessionId?: string; reason?: string; expiresAt?: number; unreadable?: boolean }; recent: OverageCall[]; updated: string;
  /** overage.json exists but gave no ceiling, so ceilingUsd is the fallback default. */
  ceilingUnreadable?: boolean;
  /** No ceiling was chosen, so ceilingUsd is the built-in default. */
  ceilingDefault?: boolean;
  ceilingClosed?: boolean;
}

type Range = "daily" | "weekly" | "monthly";

const fmtTokens = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
// A billed call under a cent keeps four decimals — "$0.00" reads as nothing billed.
const fmtUsd = (n: number | null | undefined) =>
  n == null ? "—"
    : n > 0 && n < 0.01 ? `$${n.toFixed(4)}`
    : `$${n.toLocaleString(undefined, { minimumFractionDigits: n < 100 ? 2 : 0, maximumFractionDigits: n < 100 ? 2 : 0 })}`;

// Model → a series colour by family for the mix (Pulse ISA F44, ISC-1070): each family keeps one colour on the dial and its bar.
const MODEL_COLOR = (m: string) =>
  /fable/i.test(m) ? SERIES[4] : /opus/i.test(m) ? SERIES[3] : /sonnet/i.test(m) ? SERIES[2] : /haiku/i.test(m) ? SERIES[5] : /gpt|codex|o\d/i.test(m) ? SERIES[7] : "var(--slate)";
// A window's utilization: calm until 60, soft amber to 85, flare at 85 and over (it is about to lock).
const pctColor = (v: number | null) => (v == null ? "var(--pewter)" : v >= 85 ? "var(--flare)" : v >= 60 ? "var(--warn)" : "var(--halo)");
const CAPTION = "text-[12.5px] font-semibold text-pewter";

/** The model mix lists its biggest rows first; the rest wait behind "All N models". */
const MODEL_ROWS = 6;
/** Account cards flow in rows that fill the width: up to four across at laptop width, a short last row stretching to fill. */
const CARD_FLEX = { flex: "1 1 280px" } as const;

const RANGE_TABS: { id: Range; label: string }[] = [
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" },
];

export default function UsagePage() {
  const [range, setRange] = useState<Range>("daily");
  const [allModels, setAllModels] = useState(false);
  const { data: accounts = null, error: accountsFetchError } = useApi<Accounts>("/api/usage/accounts", { refetchInterval: 60_000 });
  const { data: codexBody = null, error: codexFetchError } = useApi<CodexBody>("/api/usage/codex", { refetchInterval: 60_000 });
  const codex = codexBody ? codexBody.accounts ?? [] : null;
  // The flag the "template content" banner and /life read: on the template, an account that needs a login is a placeholder.
  const template = useTemplateMode();
  const accountsError = accounts?.error ?? (accountsFetchError ? String(accountsFetchError) : null);
  const codexError = codexBody?.error ?? (codexFetchError ? String(codexFetchError) : null);
  const { data: summary = null, error: summaryError } = useApi<Summary>("/api/usage/summary");
  const error = summaryError ? String(summaryError) : null;
  const { data: modelsAnswer = null, error: modelsError } = useApi<{ models?: ModelRow[] }>("/api/usage/models?window=all");
  const { data: overage = null, error: overageError } = useApi<Overage>("/api/usage/overage");
  const { data: trendAnswer = null, error: trendError } = useApi<{ points?: TrendPoint[] }>(`/api/usage/trend?range=${range}`, { placeholderData: keepPreviousData });
  const models = useMemo(() => modelsAnswer?.models ?? [], [modelsAnswer]);
  const trend = useMemo(() => trendAnswer?.points ?? [], [trendAnswer]);

  const maxCost = useMemo(() => Math.max(1e-6, ...trend.map((p) => p.costUsd)), [trend]);
  // Usage never tracked, or no account set up: each draws the shipped sample under its own mark (Pulse ISA F67, ISC-1325).
  const usageSample = sampleOf(summary);
  const accountsSample = sampleOf(accounts);
  const codexSample = sampleOf(codexBody);
  // The trend, the model mix and overage each carry their own tag. While the header marks the usage sample it covers them
  // all; beside the reader's own summary (an account signed in before the first rollup, or an emergency lane never used),
  // a region whose answer is a sample draws its own mark, and the ring of the reader's month never counts a sampled band.
  // Under the header's mark each sampled region still says so in its own header, with a compact mark and no second action.
  const regionMark = (s: SampleTag | null) => (s ? <SampleMark sample={s} compact={!!usageSample} /> : null);
  // Claude Code and Codex accounts are one source with one action: it is drawn once, on the first of the two regions.
  const accountsShown = !!accounts && accounts.accounts.length > 0;
  const plural = (n: number, one: string) => n + " " + one + (n === 1 ? "" : "s");
  const trendMark = regionMark(sampleOf(trendAnswer));
  // The ring is the summary's: it draws the trend when both are the reader's own or both are the sample, never a mix.
  const ringTrend = sampleOf(trendAnswer) && !usageSample ? [] : trend;

  return (
    <PageShell>
      <PageHeader
        icon={Gauge}
        title="Usage"
        actions={usageSample ? <SampleMark sample={usageSample} /> : undefined}
        subtitle={
          <>
            Anthropic subscription utilization and Claude usage over time — models, tokens, and cost.
            {summary?.daysTracked ? ` ${summary.daysTracked} days tracked.` : ""}
            <span className="block text-[13.5px] font-semibold text-pewter mt-1.5 max-w-[110ch]">
              <strong className="text-ash">Cost = what this usage would cost at list API prices if it were NOT on the subscription</strong>. Per-model breakdown below. The &ldquo;API spend&rdquo; card is what&apos;s already billed outside the subscription (admin cost report).
            </span>
          </>
        }
      />

      {error && <div className="text-warn text-[14px]">Couldn&apos;t reach Usage API: {error}</div>}
      {!summary && !error && <div className="text-pewter text-[14px]">Loading…</div>}

      {/* The answer first: this month's spend at list prices, with each bucket of the cost trend as a band on the ring. */}
      {summary && (
        <div className="grid grid-cols-1 items-start gap-x-12 gap-y-8 lg:grid-cols-[minmax(300px,400px)_minmax(0,1fr)]">
          <HaloRing
            ariaLabel={`${fmtUsd(summary.month.costUsd)} this month at list API prices; one band per ${range === "daily" ? "day" : range === "weekly" ? "week" : "month"} of cost`}
            slots={ringTrend.map((p) => ({ key: p.label, value: p.costUsd, title: `${p.label}: ${fmtUsd(p.costUsd)}` }))}
            value={fmtUsd(summary.month.costUsd)}
            caption="This month at list API prices"
            sub={`${fmtTokens(summary.month.totalTokens)} tok · ${summary.month.messages.toLocaleString()} msgs`}
            nowLabel={ringTrend.length ? ringTrend[ringTrend.length - 1].label.slice(5) || ringTrend[ringTrend.length - 1].label : undefined}
            startLabel={ringTrend.length > 1 ? ringTrend[0].label.slice(5) || ringTrend[0].label : undefined}
          />
          <div className="flex flex-col gap-8 min-w-0">
            {/* Subscription gauges */}
            <div className="grid grid-cols-2 gap-x-8 gap-y-6 xl:grid-cols-4">
              <GaugeCard label="5-hour window" pct={summary.subscription.fiveHourPct} />
              <GaugeCard label="7-day window" pct={summary.subscription.sevenDayPct} />
              <StatTile icon={Coins} label="API spend (month)" value={fmtUsd(summary.monthUsedUsd)} sub={summary.monthUsedSource ?? ""} />
              <StatTile icon={MessagesSquare} label="Messages (30d)" value={summary.month.messages.toLocaleString()} sub={`${fmtTokens(summary.month.totalTokens)} tokens`} />
            </div>
            {/* Today / week token+cost; the month is the ring's own readout, so it is not repeated here */}
            <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
              <PeriodCard label="Today" t={summary.today} />
              <PeriodCard label="This week" t={summary.week} />
            </div>
          </div>
        </div>
      )}

      {/* Per-account Claude Code usage, drawn only when this install polls per account (the API returns rows).
          The API sends a recommendation only on an install with the private skill that owns it; otherwise it is null and no "switch" text draws. */}
      {accountsError && <FailedRead title="Couldn't reach the Claude Code accounts just now" body="The next poll, within a minute, tries again; the cards below are the last good read." detail={accountsError} />}
      {accounts && accounts.accounts.length > 0 && (
        <Region
            name="usage-accounts"
            accent={SERIES[3]}
            title="Claude Code accounts"
            meta={plural(accounts.accounts.length, "account")}
            actions={
              accountsSample ? <SampleMark sample={accountsSample} /> : accounts.recommendation ? (
                <span className="text-[12.5px] font-semibold" style={{ color: accounts.recommendation.switch ? "var(--warn)" : "var(--pewter)" }}>
                  {accounts.recommendation.switch ? `⇄ switch to ${accounts.recommendation.best}` : "stay"} · {accounts.recommendation.reason}
                  {accounts.stale ? " · stale" : ""}
                </span>
              ) : null
            }
        >
          <AccountsGlance accounts={accounts.accounts} />
          <div className="flex flex-wrap gap-x-8 gap-y-6 min-w-0" data-account-grid>
            {accounts.accounts.map((a) => (
              <div key={a.slug} className="flex min-w-0" style={CARD_FLEX}><AccountCard a={a} marks={accountCardMarks(a, accounts.recommendation ? { switch: accounts.recommendation.switch, best: accounts.recommendation.best ?? null } : null)} template={template} /></div>
            ))}
          </div>
        </Region>
      )}

      {/* The ChatGPT plan the codex workers ride */}
      <Region name="usage-codex" accent={SERIES[5]} title="Codex accounts" meta={codex ? plural(codex.length, "account") : undefined} actions={codexSample ? <SampleMark sample={codexSample} compact={!!accountsSample && accountsShown} /> : undefined}>
        {codexError && <FailedRead title="Couldn't read Codex usage just now" body="The next Codex usage refresh tries again." detail={codexError} />}
        {!codex || codex.length === 0 ? (
          codexError
            ? <EmptyState title="Codex usage could not be read." hint="The reason is above. The next Codex usage refresh rewrites what this card reads." />
            : <EmptyState title="No Codex usage yet." hint={codexBody?.reason ?? "Once Codex is signed in on this machine, its plan limits appear here."} />
        ) : (
          <div className="flex flex-wrap gap-x-8 gap-y-6 min-w-0" data-codex-grid>
            {codex.map((c) => <div key={c.slug || c.email || c.plan} className="flex min-w-0" style={CARD_FLEX}><CodexCard c={c} template={template} sampled={!!codexSample} /></div>)}
          </div>
        )}
      </Region>

      {summary && (
        <>
          <OveragePanel overage={overage} error={overageError ? String(overageError) : null} mark={regionMark(sampleOf(overage))} sampled={!!sampleOf(overage)} />

          {!summary.hasDaily && (
            <div className="text-[13.5px] font-semibold text-pewter pl-3 border-l-2 border-line-2">
              No per-day rollup yet. It fills in after the nightly usage job runs, and that job can also be run on demand.
            </div>
          )}

          {/* Trend */}
          <div className="flex flex-col gap-5 min-w-0">
          <Region
            name="usage-trend"
            accent={SERIES[4]}
            title="Cost trend"
            meta={trend.length ? fmtUsd(trend.reduce((n, p) => n + p.costUsd, 0)) + " across " + trend.length + " " + (range === "daily" ? "days" : range === "weekly" ? "weeks" : "months") : undefined}
            actions={<>{trendMark}<TabBar tabs={RANGE_TABS} active={range} onChange={setRange} /></>}
          >
            {trend.length === 0 ? (
              trendError ? <EmptyState title="Couldn't load the cost trend." hint={String(trendError)} /> : <EmptyState title="No data for this range yet." />
            ) : (
              <div className="flex gap-1 h-48 border-b border-line-2">
                {trend.map((p, i) => (
                  <div key={p.label} className="flex-1 h-full flex flex-col group min-w-0" title={`${p.label}: ${fmtUsd(p.costUsd)} · ${fmtTokens(p.totalTokens)} tok · ${p.messages} msgs`}>
                    {/* The bar's percentage height needs a parent with a definite height: this track fills the column above the label. */}
                    <div className="flex-1 min-h-0 flex items-end justify-center">
                      {/* Light, not slabs: a slim halo bar per bucket, past ones faint, the newest (now) full halo. */}
                      <div
                        className="w-full max-w-[14px] transition-opacity group-hover:opacity-90"
                        style={{ height: `${Math.max(2, (p.costUsd / maxCost) * 100)}%`, background: i === trend.length - 1 ? "var(--hand)" : SERIES[4], opacity: i === trend.length - 1 ? 1 : 0.55 + 0.45 * (p.costUsd / maxCost), boxShadow: i === trend.length - 1 ? "0 0 8px " + tint("var(--hand)", 45) : undefined, borderRadius: "3px 3px 0 0" }}
                      />
                    </div>
                    {/* Every label at desktop width; on a phone only every sixth and the newest, so none truncate. */}
                    <div className={`font-mono text-[11px] mt-1.5 whitespace-nowrap w-full flex ${i === trend.length - 1 ? "justify-end" : i === 0 ? "justify-start" : "justify-center"} ${i === trend.length - 1 ? "text-halo" : "text-pewter"} ${i === trend.length - 1 || (trend.length - 1 - i) % 6 === 0 ? "" : (trend.length - 1 - i) % 3 === 0 ? "invisible 2xl:visible" : "invisible"}`}>{p.label.slice(5) || p.label}</div>
                  </div>
                ))}
              </div>
            )}
          </Region>

          {/* Model mix */}
          <Region name="usage-models" accent={SERIES[2]} title="Model mix (all time)" meta={models.length ? models.length + " models" : undefined} actions={regionMark(sampleOf(modelsAnswer))}>
            {models.length === 0 ? (
              modelsError ? <EmptyState title="Couldn't load the model mix." hint={String(modelsError)} /> : <EmptyState title="No model data yet." />
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)] gap-x-8 gap-y-4 items-center min-w-0">
                {/* The ring total scales with the dial (container width) so it stays inside the inner ring at every width;
                    the token total, which the dial hides on a phone, reads under it there. */}
                <div className="min-w-0 [container-type:inline-size]" data-models-dial>
                <HaloDial name="usage-models" parts={models.map((m) => ({ key: m.model, label: m.model, value: Math.max(0, Math.round(m.costUsd)), color: MODEL_COLOR(m.model) }))}
                  inner={models.map((m) => ({ key: m.model, label: m.model, value: m.messages, color: MODEL_COLOR(m.model) }))}
                  centre={<span data-ring-total style={{ fontSize: "min(6.6cqw, 38px)" }}>{fmtUsd(models.reduce((n, m) => n + m.costUsd, 0))}</span>} sub="at list prices" note={fmtTokens(models.reduce((n, m) => n + m.totalTokens, 0)) + " tokens"}
                  label={"Model mix by cost: " + models.map((m) => m.model + " " + fmtUsd(m.costUsd)).join(", ") + "; inner ring by messages"} />
                <div className="sm:hidden text-center font-mono text-[12.5px] text-ash">{fmtTokens(models.reduce((n, m) => n + m.totalTokens, 0)) + " tokens"}</div>
                </div>
                <div className="flex flex-col gap-3.5 min-w-0" data-model-rows>
                {(allModels ? models : models.slice(0, MODEL_ROWS)).map((m) => (
                  <div key={m.model} className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px]">
                      <span className="inline-flex items-center gap-1.5 text-halo text-[14.5px] font-bold whitespace-nowrap"><Swatch color={MODEL_COLOR(m.model)} />{m.model}</span>
                      <span className="ml-auto font-mono text-[12.5px] text-ash flex flex-wrap justify-end gap-x-[1ch] min-w-0 [&>span]:whitespace-nowrap" data-model-meta>
                        <span>{m.pct}% · {m.messages.toLocaleString()} msgs ·</span><span>{fmtTokens(m.totalTokens)} tok · {fmtUsd(m.costUsd)}</span>
                      </span>
                    </div>
                    <div className="h-[7px] rounded-full bg-lead overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${Math.max(1, m.pct)}%`, background: MODEL_COLOR(m.model) }} />
                    </div>
                  </div>
                ))}
                {models.length > MODEL_ROWS && (
                  <button type="button" data-expander="usage-models" aria-expanded={allModels} onClick={() => setAllModels((v) => !v)}
                    className="self-start text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">
                    {allModels ? "The top " + MODEL_ROWS : "All " + models.length + " models"}
                  </button>
                )}
                </div>
              </div>
            )}
          </Region>
          </div>
        </>
      )}
    </PageShell>
  );
}

/** Every account's limits at a glance (Pulse ISA F44, ISC-1070): a ring per signed-in account as long as the use of its
 *  binding window, in the alarm tones as it nears the lock, and the accounts by state beside it. */
function AccountsGlance({ accounts }: { accounts: Account[] }) {
  const live = accounts.filter((a) => a.status !== "needs-login");
  const used = (a: Account) => Math.max(0, ...[a.five_hour?.pct ?? 0, a.seven_day?.pct ?? 0, ...(a.windows ?? []).map((w) => w.pct ?? 0)]);
  const items: Part[] = live.map((a) => ({ key: a.slug, label: a.slug + " · " + bindingWindow(a.binding ?? "7d") + " used", value: Math.round(used(a)), color: pctColor(used(a)) === "var(--halo)" ? SERIES[2] : pctColor(used(a)) }));
  const states: Part[] = [
    { key: "ok", label: "signed in", value: accounts.filter((a) => a.status === "ok").length, color: SERIES[2] },
    { key: "login", label: "need a login", value: accounts.filter((a) => a.status === "needs-login").length, color: "var(--warn)" },
    { key: "other", label: "expired or failing", value: accounts.filter((a) => a.status !== "ok" && a.status !== "needs-login").length, color: "var(--flare)" },
  ].filter((p) => p.value > 0);
  const avgHead = live.length ? Math.round(live.reduce((n, a) => n + (a.headroom ?? 0), 0) / live.length) : null;
  if (live.length === 0) return null;
  return (
    <div data-accounts-glance className="grid grid-cols-1 md:grid-cols-[auto_minmax(0,20rem)_minmax(0,1fr)] gap-6 md:gap-x-10 items-center min-w-0 pb-2">
      <RadialBars name="usage-accounts" items={items} size={210} centre={avgHead == null ? "—" : avgHead + "%"} sub="mean headroom"
        label={"Closest limit used per account: " + items.map((p) => p.label + " " + p.value + "%").join(", ")} />
      <div className="flex flex-col gap-1.5 min-w-0">
        <span className={CAPTION}>Closest limit used (%), outermost first</span>
        <RingLegend items={items.map((p) => ({ ...p, label: p.label }))} />
      </div>
      <div className="flex flex-col gap-1.5 min-w-0">
        <span className={CAPTION}>Accounts by state</span>
        <Legend parts={states} className="flex-col !gap-y-1" />
      </div>
    </div>
  );
}

/** `mark`: the SampleMark for a sampled answer (compact when the page header already carries its action), else null. A
 *  sampled panel takes a calm accent: a sample never wears the warning edge (Pulse ISA F67). */
function OveragePanel({ overage, error, mark, sampled = false }: { overage: Overage | null; error: string | null; mark: ReactNode; sampled?: boolean }) {
  return (
    <Region name="usage-overage" accent={sampled ? SERIES[1] : "var(--warn)"} title="Overage" actions={overage ? <>{mark}<span className="font-mono text-[12.5px] text-pewter">Emergency API · {overage.month}</span></> : null}>
      {!overage ? (error ? <EmptyState title="Couldn't load emergency API spend." hint={error} /> : <EmptyState title="Loading emergency API spend…" />) : (
        <div className="flex flex-col gap-6">
          <div className="grid gap-x-8 gap-y-5 sm:grid-cols-3 items-end">
            <div className="flex items-end gap-5 min-w-0">
              <GaugeRing value={overage.spentUsd} max={overage.ceilingUsd > 0 ? overage.ceilingUsd : 1} display={overage.ceilingUsd > 0 ? `${Math.round((overage.spentUsd / overage.ceilingUsd) * 100)}` : "—"} unit={overage.ceilingUsd > 0 ? "%" : undefined} size={96}
                alarm={overage.ceilingUsd > 0 && overage.spentUsd >= overage.ceilingUsd} />
              <div><div className={CAPTION}>This month</div><div className="pulse-stat-value leading-none mt-1">{fmtUsd(overage.spentUsd)}</div></div>
            </div>
            <div className="text-[13.5px] font-semibold text-ash leading-relaxed">Ceiling <span className="font-mono font-normal text-halo">{fmtUsd(overage.ceilingUsd)}</span>{(() => { const n = ceilingNote(overage); return n && <span className={n.tone === "warn" ? "text-warn" : "text-pewter"}>{n.text}</span>; })()}<br />Remaining <span className="font-mono font-normal text-halo">{fmtUsd(overage.remainingUsd)}</span>{overage.byVendor.length === 0 && <><br /><span className="text-pewter">No billed calls recorded.</span></>}</div>
            <div className="sm:text-right"><Pill dim={overage.armed.unreadable ? "neutral" : overage.armed.armed ? "warn" : "neutral"} className="text-[13px]">{overage.armed.unreadable ? "Unknown" : overage.armed.armed ? "Armed" : "Disarmed"}</Pill>{overage.armed.unreadable && <div className="text-[12px] text-warn mt-1">arm state file unreadable</div>}{overage.armed.reason && <div className="text-[12px] text-pewter mt-1">{overage.armed.reason}</div>}{armNote(overage) && <div className="text-[12px] text-pewter mt-1">{armNote(overage)}</div>}</div>
          </div>
          {/* The $0 state is already the gauge and readout above; a second empty-state block would repeat it. */}
          {overage.byVendor.length > 0 && <OverageTable rows={overage.byVendor} />}
          {overage.recent.length > 0 && <div><div className={`${CAPTION} mb-2`}>Recent billed calls</div><div className="flex flex-col">{overage.recent.map((call, index) => <div key={`${call.ts}-${index}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 text-[13px] text-pewter min-h-[27px] items-center border-b border-line-1"><span className="min-w-0 break-words sm:truncate"><span className="text-bone font-semibold">{call.vendor} · {call.lane}</span> · {call.model} · <span className="font-mono">{fmtTokens(call.inputTokens + call.outputTokens)}</span> tok <span className="font-mono text-pewter">· {fmtDateTime(call.ts)}</span></span><span className="font-mono text-halo">{fmtUsd(call.costUsd)}</span></div>)}</div></div>}
        </div>
      )}
    </Region>
  );
}

function OverageTable({ rows }: { rows: OverageRow[] }) {
  const th = "pb-1.5 text-[12.5px] font-semibold text-pewter";
  return <div className="overflow-x-auto"><table className="w-full text-left text-[13px]"><thead><tr className="border-b border-line-1"><th className={th}>Vendor / lane</th><th className={th}>Model</th><th className={`${th} pl-3 text-right whitespace-nowrap`}>Calls</th><th className={`${th} pl-3 text-right whitespace-nowrap`}>Tokens</th><th className={`${th} pl-3 text-right whitespace-nowrap`}>Cost</th></tr></thead><tbody>{rows.map((row) => <tr key={`${row.vendor}-${row.lane}-${row.model}`} className="border-b border-line-1"><td className="py-1.5 font-semibold text-bone">{row.vendor} · {row.lane}</td><td className="py-1.5 font-semibold text-ash">{row.model}</td><td className="py-1.5 pl-3 text-right font-mono text-ash whitespace-nowrap">{row.calls.toLocaleString()}</td><td className="py-1.5 pl-3 text-right font-mono text-ash whitespace-nowrap">{fmtTokens(row.inputTokens + row.outputTokens)}</td><td className="py-1.5 pl-3 text-right font-mono text-halo whitespace-nowrap">{fmtUsd(row.costUsd)}</td></tr>)}</tbody></table></div>;
}

function GaugeCard({ label, pct }: { label: string; pct: number | null }) {
  const v = pct ?? 0;
  const dim: Dim = v >= 85 ? "err" : v >= 60 ? "warn" : "ok";
  return (
    <div className="flex flex-col items-start min-w-0" data-dim={dim}>
      {/* Numeral and unit split (the unit is the small ash %), on a larger ring, so the readout fits inside the arc. */}
      <GaugeRing value={pct} max={100} display={pct == null ? "—" : `${pct}`} unit={pct == null ? undefined : "%"} label={label} alarm={dim === "err"} size={96} />
    </div>
  );
}

const fmtReset = (iso: string | null | undefined) =>
  iso ? fmtWeekdayClock(iso) : "";

function Meter({ label, w }: { label: string; w?: AcctWindow | { pct: number; resets_at: string | null; active: boolean } }) {
  const v = w?.pct ?? null;
  const color = pctColor(v);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
        <span className={w?.active ? "text-halo font-bold" : "text-ash font-semibold"}>{label}</span>
        <span className="font-mono whitespace-nowrap" style={{ color: v != null && v >= 85 ? "var(--flare)" : "var(--ash)" }}>{v == null ? "—" : `${Math.round(v)}%`}<span className="text-pewter"> {fmtReset(w?.resets_at)}</span></span>
      </div>
      <div className="h-[3px] bg-lead overflow-hidden">
        <div className="h-full" style={{ width: `${Math.min(100, v ?? 0)}%`, background: color }} />
      </div>
    </div>
  );
}

/** A read that failed, in plain words, with the raw reason one click away (shown as itself, never as the message). */
function FailedRead({ title, body, detail }: { title: string; body: string; detail: string }) {
  return (
    <div data-failed-read className="rounded-md px-3.5 py-3 min-w-0" style={{ background: "linear-gradient(90deg, " + tint("var(--warn)", 10) + ", " + tint("var(--warn)", 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 22) }}>
      <div className="text-[14px] font-semibold text-bone">{title}</div>
      <div className="mt-0.5 text-[13px] text-ash leading-snug">{body}</div>
      <details className="mt-1.5 min-w-0">
        <summary className="cursor-pointer text-[12.5px] font-semibold text-pewter hover:text-halo">What went wrong</summary>
        <div data-literal className="mt-1 text-[12px] text-pewter font-mono [overflow-wrap:anywhere]">{detail}</div>
      </details>
    </div>
  );
}

/** An account's own error, read out as words ("rate-limited") with the raw text behind a disclosure. */
function ErrorWords({ error }: { error: string }) {
  const w = accountErrorWords(error);
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer text-[12.5px] font-semibold text-warn">{w}</summary>
      <div data-literal className="mt-1 text-[12px] text-pewter font-mono [overflow-wrap:anywhere]">{error}</div>
    </details>
  );
}

/** "Sign in again" in plain words, with the sign-in command behind a copy button: the page never prints a command or a home path. */
function SignInAgain({ who, command, template }: { who: string; command?: string; template: boolean }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  return (
    <div className="flex flex-col gap-1.5 pt-1.5 border-t border-line-1 min-w-0" data-sign-in>
      <div className="text-[14px] font-semibold" style={{ color: loginColor(template) }}>Sign in again</div>
      <div className="text-[12.5px] text-ash leading-snug break-words">{command ? "Copy the sign-in command, run it in a plain terminal tab, sign in as " + who + ", then exit." : "This account has no sign-in command on record."}</div>
      {command && (
        <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(command); setCopied("yes"); } catch { setCopied("no"); } }}
          className="self-start rounded-md px-2.5 py-1 text-[13px] font-semibold cursor-pointer"
          style={{ color: loginColor(template), background: tint(loginColor(template), 12), boxShadow: "inset 0 0 0 1px " + tint(loginColor(template), 34) }}>
          {copied === "yes" ? "Copied" : copied === "no" ? "Clipboard unavailable" : "Copy the sign-in command"}
        </button>
      )}
    </div>
  );
}

function AccountCard({ a, marks, template }: { a: Account; marks: CardMarks; template: boolean }) {
  const { active, recommended, orgLabel } = marks;
  // The active account is "now" (chartreuse tick); the recommended one is a quiet bone tick.
  const rule = recommended ? "var(--ok)" : active ? "var(--hand)" : undefined;
  const statusColor = a.status === "ok" ? (a.headroom != null && a.headroom <= 10 ? "var(--flare)" : "var(--ok)") : a.status === "needs-login" ? loginColor(template) : "var(--warn)";
  return (
    <Panel className="relative flex flex-col gap-2 min-w-0 w-full">
      {rule && <span aria-hidden className="absolute left-0 top-[-1px] h-[2px] w-12" style={{ background: rule }} />}
      <div className="flex items-baseline justify-between gap-2 min-w-0">
        <span className="text-[15.5px] font-bold text-halo shrink-0" title={a.email}>{a.slug}</span>
        <span className="text-[12.5px] font-semibold text-right whitespace-nowrap truncate" style={{ color: active && a.status === "ok" ? "var(--hand)" : statusColor }}>
          {active ? "active · " : ""}{recommended ? "switch here · " : ""}{a.status === "needs-login" ? "log in" : a.status}
        </span>
      </div>
      <div className="text-[12.5px] font-semibold text-pewter truncate" title={a.email}>{orgLabel ? <span className="text-ash">{orgLabel} · </span> : null}{a.email}</div>
      {a.status === "needs-login" ? (
        <>
          <SignInAgain who={a.email} command={a.login} template={template} />
          {a.error && <ErrorWords error={a.error} />}
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="font-sans font-light text-[34px] leading-none" style={{ color: a.headroom != null && a.headroom <= 10 ? "var(--flare)" : "var(--halo)" }}>{a.headroom == null ? "—" : `${a.headroom}%`}</span>
            <span className="text-[12.5px] font-semibold text-pewter">headroom{a.binding ? ` · ${bindingWords(a.binding)}` : ""}</span>
          </div>
          <Meter label="5h" w={a.five_hour} />
          <Meter label="7d" w={a.seven_day} />
          {a.windows?.map((w) => <Meter key={w.name} label={w.name} w={w} />)}
          {a.resets && (
            <ResetBlock
              available={a.resets.available + (a.resets.weekly?.available ? 1 : 0)}
              usable={(a.resets.usable_now ? a.resets.available : 0) + (a.resets.weekly?.available ? 1 : 0)}
              note={[...(a.resets.grants ?? []).map((g) => `${g.label}: ${g.left}/${g.total}${g.ends_at ? ` until ${fmtReset(g.ends_at)}` : ""}`), a.resets.weekly ? `weekly session reset: ${a.resets.weekly.available ? "available" : a.resets.weekly.next_available_at ? `next ${fmtReset(a.resets.weekly.next_available_at)}` : "used"}` : ""].filter(Boolean).join(" · ")}
            />
          )}
          {a.extra?.enabled && a.extra.used_cents != null && a.extra.limit_cents != null && (
            <div className="text-[12.5px] font-semibold text-pewter">credits <span className="font-mono font-normal text-ash">{fmtUsd(a.extra.used_cents / 100)} / {fmtUsd(a.extra.limit_cents / 100)}</span>{a.extra.reached ? <span className="text-flare"> · cap reached</span> : ""}</div>
          )}
          {a.error && <ErrorWords error={a.error} />}
        </>
      )}
    </Panel>
  );
}

function ResetBlock({ available, usable, note }: { available: number; usable: number; note?: string }) {
  const tone = usable > 0 ? "ok" : available > 0 ? "neutral" : "err";
  const color = tone === "ok" ? "var(--ok)" : tone === "neutral" ? "var(--halo)" : "var(--flare)";
  return (
    <div className="flex items-baseline gap-2 mt-1 pt-2 border-t border-line-1" title={note}>
      <span className="font-mono text-[20px] leading-none" style={{ color }}>{available}</span>
      <span className="text-[12.5px] font-semibold whitespace-nowrap" style={{ color: tone === "neutral" ? "var(--ash)" : color }}>
        {available === 1 ? "reset" : "resets"}{usable > 0 ? ` · ${usable} usable now` : ""}
      </span>
    </div>
  );
}

/** `sampled`: the shipped sample, which was never read live, so the card draws no "live" or read-time footer. */
function CodexCard({ c, template, sampled = false }: { c: CodexAccount; template: boolean; sampled?: boolean }) {
  const worst = Math.max(0, ...c.windows.map((w) => w.pct));
  const headroom = c.limit_reached ? 0 : Math.round(100 - worst);
  const statusColor = c.limit_reached || headroom <= 10 ? "var(--flare)" : "var(--ok)";
  if (c.status === "needs-login") {
    return (
      <Panel className="flex flex-col gap-2 min-w-0 w-full">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[15.5px] font-bold text-halo shrink-0">{c.slug}</span>
          <span className="text-[12.5px] font-semibold whitespace-nowrap" style={{ color: loginColor(template) }}>log in</span>
        </div>
        <div className="text-[12.5px] font-semibold text-pewter truncate" title={c.email}>{c.email}</div>
        <SignInAgain who={c.email} command={c.login} template={template} />
      </Panel>
    );
  }
  return (
    <Panel className="flex flex-col gap-2 min-w-0 w-full">
      <div className="flex items-baseline justify-between gap-2 min-w-0">
        <span className="text-[15.5px] font-bold text-halo shrink-0 whitespace-nowrap">{c.slug || c.plan || "codex"}{c.slug && c.plan ? <span className="text-[12.5px] text-pewter font-semibold"> · {c.plan}</span> : null}</span>
        <span className="text-[12.5px] font-semibold text-right whitespace-nowrap" style={{ color: c.stale ? "var(--warn)" : statusColor }}>
          {c.limit_reached ? "locked" : "ok"}{c.stale ? " · stale" : ""}
        </span>
      </div>
      <div className="text-[12.5px] font-semibold text-pewter truncate" title={c.email}>{c.email || "—"}</div>
      <div className="flex items-baseline gap-2">
        <span className="font-sans font-light text-[34px] leading-none" style={{ color: c.limit_reached || headroom <= 10 ? "var(--flare)" : "var(--halo)" }}>{headroom}%</span>
        <span className="text-[12.5px] font-semibold text-pewter">headroom</span>
      </div>
      {c.windows.map((w) => <Meter key={w.label} label={w.label.toLowerCase()} w={{ pct: w.pct, resets_at: w.resets_at, active: w.pct === worst }} />)}
      {c.resets && <ResetBlock available={c.resets.available} usable={c.resets.applicable} />}
      {!sampled && <div className="text-[12.5px] font-semibold text-pewter">{c.source === "api" ? "live" : "from session log"}{c.fetched_at ? <span className="font-mono font-normal"> · {fmtReset(c.fetched_at)}</span> : ""}</div>}
    </Panel>
  );
}

function PeriodCard({ label, t }: { label: string; t: Totals }) {
  return (
    <div className="flex flex-col gap-1.5 min-w-0 pt-2 border-t border-line-1">
      <span className={CAPTION}>{label}</span>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-mono text-[20px] text-halo">{fmtUsd(t.costUsd)}</span>
        <span className="font-mono text-[12.5px] text-pewter">{fmtTokens(t.totalTokens)} tok · {t.messages} msgs</span>
      </div>
    </div>
  );
}
