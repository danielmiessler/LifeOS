"use client";
// /finances (Pulse ISA, ISC-836): the month ring and its readouts above six tabs, Income, Expenses, Overall, Plan,
// Recurring and Subscriptions (F65). The views are in FinanceViews.tsx and take their data as props; this page reads /api/life/finances,
// routes the tabs (hash and the 1–6 keys), owns the date filter every tab but Plan follows (F66) and lays them out.
import { useEffect, useMemo, useState } from "react";
import { ArrowDownCircle, ArrowLeftRight, ArrowUpCircle, DollarSign, Repeat, TrendingUp, Users } from "lucide-react";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { ApiError, useApi } from "@/lib/api";
import { notSetUp, sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { PageShell, PageHeader, TabBar, type TabSpec } from "@/components/ui/chrome";
import {
  FinancesFailed,
  FinancesHeaderStats,
  FinancesHero,
  IncomeTab,
  NET,
  OutboundTab,
  OverallTab,
  PlanTab,
  fmtHero,
  setCurrency,
  type FinancesDataV2,
} from "./FinanceViews";
import { RecurringTab } from "./RecurringTab";
import { SubscriptionsTab } from "./SubscriptionsTab";
import { RangeBar } from "./RangeBar";
import { FinanceSampleContext } from "./financeSample";
import { tint } from "@/app/work/workPalette";
import { DEFAULT_RANGE, RANGE_KEY, earliestMonth, headlineIn, monthOf, parseRangeChoice, resolveRange, type RangeChoice } from "./financeRange";

type TabKey = "income" | "recurring" | "subscriptions" | "outbound" | "overall" | "plan";
const TABS: TabSpec<TabKey>[] = [
  { id: "income", label: "Income", icon: ArrowUpCircle, hint: "1" },
  { id: "outbound", label: "Expenses", icon: ArrowDownCircle, hint: "2" },
  { id: "overall", label: "Overall", icon: ArrowLeftRight, hint: "3" },
  { id: "plan", label: "Plan", icon: TrendingUp, hint: "4" },
  { id: "recurring", label: "Recurring", icon: Repeat, hint: "5" },
  { id: "subscriptions", label: "Subscriptions", icon: Users, hint: "6" },
];
const isTab = (k: string): k is TabKey => k === "income" || k === "recurring" || k === "subscriptions" || k === "outbound" || k === "overall" || k === "plan";

export default function FinancesPage() {
  const { data = null, error: queryError } = useApi<FinancesDataV2>("/api/life/finances", { retry: false });
  const [tab, setTab] = useState<TabKey>("income");
  const [periodView, setPeriodView] = useState<"monthly" | "annual">("monthly");
  // The date filter every tab but Plan follows (F66), remembered across reloads.
  const [rangeChoice, setRangeChoice] = useState<RangeChoice>(DEFAULT_RANGE);
  useEffect(() => { try { setRangeChoice(parseRangeChoice(window.localStorage.getItem(RANGE_KEY))); } catch {} }, []);
  const pickRange = (c: RangeChoice) => { setRangeChoice(c); try { window.localStorage.setItem(RANGE_KEY, JSON.stringify(c)); } catch {} };
  const current = monthOf(new Date());
  const earliest = useMemo(() => earliestMonth(
    (data?.overall?.history?.months ?? []).map((m) => ({ month: m.month, value: m.income || m.outbound })),
    (data?.income?.history ?? []).map((m) => ({ month: m.month, value: m.total })),
  ) ?? current, [data, current]);
  const range = useMemo(() => resolveRange(rangeChoice, new Date(), earliest), [rangeChoice, earliest]);

  // Module-level currency must be set before children render with the data.
  if (data) setCurrency(data.currency);

  const changeTab = (k: TabKey) => {
    setTab(k);
    if (typeof window !== "undefined") window.location.hash = k;
  };

  // Hash-routed tab state
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash.replace("#", "");
    if (isTab(hash)) setTab(hash);
    const onHashChange = () => {
      const h = window.location.hash.replace("#", "");
      if (isTab(h)) setTab(h);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // Keys 1–6 switch tabs
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k: TabKey | null = e.key === "1" ? "income" : e.key === "2" ? "outbound" : e.key === "3" ? "overall" : e.key === "4" ? "plan" : e.key === "5" ? "recurring" : e.key === "6" ? "subscriptions" : null;
      if (k) changeTab(k);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const header = (actions?: React.ReactNode) => (
    <PageHeader
      icon={DollarSign}
      title="Finances"
      subtitle={
        <>
          Income · Expenses · Overall · Plan · Recurring · Subscriptions
          <span className="hidden md:inline"> · Press 1–6 to switch tabs</span>
        </>
      }
      actions={actions}
    />
  );

  if (!data && queryError) {
    const checked = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return (
      <PageShell>
        {header()}
        <FinancesFailed status={queryError instanceof ApiError ? queryError.status : null} checkedAt={checked} />
      </PageShell>
    );
  }
  if (!data) return <div className="p-8 text-[14px] text-ash">Loading Finances...</div>;

  const incomeAnnual = data.income?.annual ?? data.annualIncome ?? 0;
  const outboundAnnual = data.outbound?.annual ?? data.annualExpenses ?? 0;
  const incomeStreams = data.income?.streams ?? data.incomeStreams ?? [];
  const phoneNet = headlineIn(data.income?.history, data.overall?.history?.months, range, data.overall?.effective_tax_rate ?? 0)?.netMonthly ?? data.overall?.net_pre_tax_monthly ?? 0;
  // Never set up with no shipped sample over it: the setup state. The sample draws as the page, under its mark (Pulse ISA F67).
  const sample = sampleOf(data);
  const isFreshInstall = notSetUp(data) || incomeAnnual === 0 && outboundAnnual === 0 && incomeStreams.length === 0 && (!data.accounts || data.accounts.length === 0);

  return (
    <FinanceSampleContext.Provider value={sample}>
    <PageShell>
      {header(
        !isFreshInstall ? (
          <>
            {/* The page's one make-it-yours action, set apart from the figures beside it. */}
            {sample && <SampleMark sample={sample} className="mr-4" />}
            <FinancesHeaderStats data={data} range={range} />
            {data.overall && (
              // Phone only: the ring's answer, so the first screen under the header carries it, in a readout's box.
              <div className="md:hidden basis-full flex items-baseline gap-2 flex-wrap min-w-0 rounded-md px-3 py-2" style={{ background: tint(NET, 10), boxShadow: "inset 0 0 0 1px " + tint(NET, 24) }} data-testid="finances-net-phone">
                <span className="text-[12.5px] font-semibold text-ash">Net a month, before tax</span>
                <span className="font-sans font-light text-[30px] leading-none" style={{ color: phoneNet < 0 ? "var(--warn)" : NET }} data-sensitive>
                  {fmtHero(phoneNet)}
                </span>
              </div>
            )}
          </>
        ) : undefined,
      )}
      {/* The date filter governs everything under it: the readouts beside the ring and every tab but Plan. */}
      {!isFreshInstall && <RangeBar choice={rangeChoice} range={range} earliest={earliest} current={current} onChange={pickRange} />}
      {/* The first answer: the month ring and its readouts, above the tabs. */}
      {!isFreshInstall && <FinancesHero data={data} range={range} />}

      <TabBar tabs={TABS} active={tab} onChange={changeTab} />

      {isFreshInstall && (
        <EmptyStateGuide
          section="Finances"
          description={data.reason ?? "Accounts, transactions, P&L, and revenue tracked over time."}
          userDir="FINANCES"
          daPromptExample="help me wire up my financial data"
        />
      )}

      {tab === "income" && <IncomeTab data={data} range={range} />}
      {tab === "outbound" && <OutboundTab data={data} range={range} />}
      {tab === "overall" && <OverallTab data={data} periodView={periodView} onPeriodChange={setPeriodView} range={range} />}
      {tab === "plan" && <PlanTab data={data} />}
      {tab === "recurring" && <RecurringTab range={range} />}
      {tab === "subscriptions" && <SubscriptionsTab range={range} />}
    </PageShell>
    </FinanceSampleContext.Provider>
  );
}
