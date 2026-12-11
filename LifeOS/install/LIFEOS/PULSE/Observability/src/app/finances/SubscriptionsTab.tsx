"use client";
/**
 * Subscriptions tab (Pulse ISA F65): how the subscription business is doing right now. Every paid product's subscribers,
 * what they bring in a month, its share, who started and who left in the last 30 days and its last twelve months, beside
 * the newsletter's free readers. Data: /api/life/finances/recurring (the `subscribers` block the recurring-revenue
 * builder writes each hour from Stripe), /api/life/growth (the newsletter platform, asked only while the growth module is
 * on: growthFeedPath) and /api/life/finances/signups (each
 * product's new accounts and where they came from, Pulse ISA F72). The full MRR history stays on
 * the Recurring tab; this tab is the now.
 */
import { Archive, BadgeDollarSign, Briefcase, Check, Hourglass, Mail, Repeat, UserPlus, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, useApi } from "@/lib/api";
import { notSetUp, own, sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { TabBar, type TabSpec } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import type { GrowthData } from "@/app/growth/growthData";
import { QuietState, Region, RegionHead, SegmentBar, Tile, type Part } from "./FinanceViews";
import { money, monthName } from "./RecurringTab";
import type { MonthRange } from "./financeRange";
import { MINUS, TRIAL_RATES, ago, buildSignups, growthFeedPath, growthModuleOff, type ModulesAnswer, buildSponsorships, buildSubscriptions, projectTrials, signedCount, splitMinor, type RecurringWithSubs, type RowTrial, type SignupsFile, type SignupsProductView, type SignupsView, type SponsorshipFeed, type SponsorshipView, type SubsRow, type TrialAdd, type TrialRate } from "./subscriptionsData";

const PALETTE = [SERIES[2], SERIES[5], SERIES[1], SERIES[3], SERIES[4], SERIES[6], SERIES[7], SERIES[0]];
const ACC = { now: SERIES[2], free: SERIES[4] };
const whole = (n: number) => Math.round(n).toLocaleString("en-US");
type RateKey = "0" | "past" | "50" | "75" | "100";
const keyOf = (r: TrialRate): RateKey => (r === "past" ? "past" : (String(Math.round(r * 100)) as RateKey));
const RATE_TABS: TabSpec<RateKey>[] = TRIAL_RATES.map((r) => ({ id: keyOf(r), label: r === "past" ? "Past rate" : r === 0 ? "Off" : Math.round(r * 100) + "%" }));
const rateOfKey = (k: RateKey): TrialRate => (k === "past" ? "past" : Number(k) / 100);
const pct = (r: number) => Math.round(r * 100) + "%";
const RATE_KEY = "pulse.finances.subscriptions.trials.v1";
const pctText = (p: number) => (p >= 0 ? "+" : MINUS) + Math.abs(Math.round(p)) + "%";

export function SubscriptionsTab({ range = null }: { range?: MonthRange | null }) {
  const rec = useApi<RecurringWithSubs>("/api/life/finances/recurring", { retry: false });
  // The newsletter read waits for the module map: with growth off, Pulse has no newsletter to give, so it is never asked.
  const mods = useApi<ModulesAnswer>("/api/config/modules");
  const growthOff = growthModuleOff(mods.data);
  const growth = useApi<GrowthData>(growthFeedPath(mods.data, !!mods.error), { retry: false });
  // Each product's new accounts and where they came from, kept hourly by the product-signups workflow (Pulse ISA F72).
  const signups = useApi<SignupsFile>("/api/life/finances/signups", { retry: false });
  // The same finances read the page header makes, so this costs no second request.
  const fin = useApi<{ sponsorships?: SponsorshipFeed | null }>("/api/life/finances", { retry: false });
  const sponsor = buildSponsorships(fin.data?.sponsorships ?? null);
  const data = rec.data ?? null;
  // How many of today's trials to count as converting; remembered across reloads.
  const [rateKey, setRateKey] = useState<RateKey>("0");
  useEffect(() => { try { const v = localStorage.getItem(RATE_KEY); if (v && RATE_TABS.some((t) => t.id === v)) setRateKey(v as RateKey); } catch {} }, []);
  const pickRate = (k: RateKey) => { setRateKey(k); try { localStorage.setItem(RATE_KEY, k); } catch {} };

  if (rec.error && !data) {
    const status = rec.error instanceof ApiError ? rec.error.status : null;
    return <QuietState name="subscriptions" accent="var(--warn)" icon={Users} title="Subscriptions"
      words={"The subscription numbers did not load" + (status ? " (the server answered " + status + ")" : "") + ". The other tabs are unaffected."} />;
  }
  if (!data) return <p className="text-[14px] font-medium text-pewter">Reading subscriptions…</p>;
  const view = buildSubscriptions(data, range);
  if (notSetUp(data) || !view) {
    return <QuietState name="subscriptions" accent={ACC.now} icon={Users} title="Subscriptions"
      words={data.reason ?? "No subscriber read has been made yet. Once the recurring revenue builder has read your paying subscriptions, each product's subscribers and monthly revenue draw here."} />;
  }
  // The subscriptions drawn from the shipped sample carry its mark; the free readers beside them come from the growth
  // read, which counts only while it is the reader's own or this tab is itself the sample (Pulse ISA F67, ISC-1326).
  const sample = sampleOf(data);
  const nl = (sample ? growth.data : own(growth.data))?.newsletter ?? null;
  const color = (i: number) => PALETTE[i % PALETTE.length]!;
  const proj = projectTrials(view, data.trials ?? null, rateOfKey(rateKey));
  const on = rateKey !== "0" && proj.addMrr > 0;
  const vt = view.trials;
  const hasTrials = vt ? vt.inTrial > 0 || vt.started > 0 : (data.trials?.count ?? 0) > 0;
  const mixTotal = proj.mrr;
  const mix: Part[] = view.rows.map((r, i) => ({ key: r.name, label: r.name + " " + money(r.mrr) + " · " + Math.round((mixTotal > 0 ? r.mrr / mixTotal : 0) * 100) + "%", value: r.mrr, color: color(i) }));
  if (on) mix.push({ key: "trials", label: "Trials " + (rateKey === "past" ? "at past rates " : "at " + rateKey + "% ") + money(proj.addMrr) + " · " + Math.round((proj.addMrr / mixTotal) * 100) + "%", value: proj.addMrr, color: tint("var(--halo)", 40) });
  const trialWord = rateKey === "past" ? "if trials convert at past rates" : "if " + rateKey + "% of trials convert";
  const periodWords = view.period === "Last 30 days" ? "in the last 30 days" : "in " + view.period;
  const net = view.total.started - view.total.ended;
  const { major, minor } = splitMinor(view.rows);

  return (
    <div className="flex flex-col gap-6" data-subscriptions-tab>
      <Region name="subscriptions-now" accent={ACC.now}>
        <RegionHead icon={BadgeDollarSign} title="Subscriptions right now" accent={ACC.now} meta={"Read from billing " + ago(view.asOf)} />
        {sample && <div className="-mt-1 mb-3 min-w-0"><SampleMark sample={sample} compact /></div>}
        {hasTrials && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 -mt-1 mb-3 min-w-0" data-trial-toggle={rateKey}>
            <span className="text-[12.5px] font-semibold text-pewter">Count trials as converting</span>
            <TabBar tabs={RATE_TABS} active={rateKey} onChange={pickRate} />
            <span className="font-mono text-[12px] text-pewter" data-sensitive>
              {vt
                ? vt.inTrial + " in trial now · " + money(vt.mrr) + " a month if all convert · " + vt.started + " started " + periodWords + (vt.pastRate !== null ? " · " + pct(vt.pastRate) + " converted over 12 months" : "")
                : data.trials!.count + " in trial now · " + money(data.trials!.products + data.trials!.newsletter) + " a month if all convert"}
            </span>
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3 mb-4">
          <Tile k={on ? "Monthly revenue, projected" : "Monthly revenue"} v={money(proj.mrr)} c={ACC.now} sub={on ? "+" + money(proj.addMrr) + " " + trialWord : "after discounts · " + money(view.total.listMrr) + " at list"} />
          <Tile k="A year at this rate" v={money(proj.arr)} c={SERIES[5]} sub={on ? "from " + money(view.total.arr) + " today" : undefined} />
          <Tile k={on ? "Paying subscribers, projected" : "Paying subscribers"} v={whole(proj.subscribers)} c={SERIES[1]} sub={on ? "+" + proj.addSubscribers + " " + trialWord : view.perSubscriber !== null ? money(view.perSubscriber) + " each a month" : undefined} />
          <Tile k={view.period} v={signedCount(net)} c={net < 0 ? "var(--warn)" : SERIES[3]} sub={view.total.started + " started · " + view.total.ended + " left"} />
          <Tile k="Free newsletter readers" v={nl ? whole(nl.free) : "—"} c={ACC.free} sub={nl ? "+" + whole(nl.new30d) + " in 30 days" : growthOff ? "growth is off on this install" : growth.error ? "newsletter feed did not load" : "reading…"} />
        </div>
        {mix.length > 0 && (
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold text-pewter mb-1.5">Where the monthly revenue comes from</div>
            <SegmentBar name="subscriptions-mix" parts={mix} label={"Subscription revenue by product: " + mix.map((p) => p.label).join(", ")} height={12} />
            <ul className="flex flex-wrap gap-x-4 gap-y-1 mt-2 min-w-0" data-sensitive>
              {mix.map((p) => (
                <li key={p.key} className="inline-flex items-center gap-1.5 text-[12.5px] text-ash min-w-0">
                  <span aria-hidden className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: p.color }} />{p.label}
                </li>
              ))}
            </ul>
          </div>
        )}
        {view.retired.length > 0 && (
          <div className="mt-3 flex flex-col gap-1" data-retired={view.retired.length}>
            {view.retired.map((r) => (
              <p key={r.name} className="flex items-start gap-2 text-[13px] text-ash min-w-0">
                <Archive className="w-3.5 h-3.5 mt-[3px] shrink-0 text-pewter" aria-hidden />
                <span className="min-w-0"><span className="font-semibold text-bone">{r.name}</span> is retired and left out of these totals. <span data-sensitive>{whole(r.subscribers)} still paying, {money(r.mrr)} a month</span>{r.movingTo ? ", to be moved to " + r.movingTo : ""}.</span>
              </p>
            ))}
          </div>
        )}
        {view.error && <p className="mt-3 text-[13px] text-[color:var(--warn)]">The last billing read failed, so these numbers may be stale: {view.error}</p>}
      </Region>

      <NewAccounts view={buildSignups(signups.data)} sample={sampleOf(signups.data)} loading={!signups.data && !signups.error} failed={!!signups.error} reason={signups.data?.configured === false ? signups.data.reason : undefined} />

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6 items-stretch" data-subscription-products={view.rows.length}>
        {major.map((r, i) => <ProductCard key={r.name} row={r} color={color(i)} period={view.period} add={on ? proj.byProduct[r.name] : undefined} trialWord={trialWord} trialsKnown={!!vt} />)}
        <Region name="subscriptions-free" accent={ACC.free} column>
          <RegionHead icon={Mail} title="Free newsletter" accent={ACC.free} meta="the newsletter platform" />
          {nl ? (
            <div className="flex flex-col gap-3 flex-1" data-sensitive>
              <div className="flex items-baseline gap-3 flex-wrap min-w-0">
                <span className="font-sans font-light text-[34px] leading-none tabular-nums pr-1" style={{ color: ACC.free }}>{whole(nl.free)}</span>
                <span className="text-[13px] text-ash">free readers</span>
              </div>
              <div className="font-mono text-[12px] text-pewter">{whole(nl.premium)} on a paid tier there · {whole(nl.totalActive)} in all</div>
              <div className="grid grid-cols-3 gap-2">
                <Tile k="Today" v={"+" + whole(nl.newToday)} c={ACC.free} />
                <Tile k="7 days" v={"+" + whole(nl.new7d)} c={ACC.free} />
                <Tile k="30 days" v={"+" + whole(nl.new30d)} c={ACC.free} />
              </div>
              <div className="mt-auto pt-1 min-w-0">
                <div className="flex items-baseline justify-between gap-2 mb-1 min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter">New readers a day</span>
                  <span className="font-mono text-[12.5px] text-pewter">opens {Math.round(nl.openRate)}% · clicks {Math.round(nl.clickRate * 10) / 10}%</span>
                </div>
                <Spark points={nl.dailyTrend.map((d) => d.count)} color={ACC.free} label={"New free readers a day over the last " + nl.dailyTrend.length + " days"} />
              </div>
            </div>
          ) : (
            <p className="text-[14px] text-ash">{growthOff ? "The newsletter numbers come from Growth, which is off on this install." : growth.error ? "The newsletter numbers did not load this time." : "Reading the newsletter numbers…"}</p>
          )}
        </Region>
        {(minor.length > 0 || (!vt && data.trials)) && <MinorCard rows={minor} colors={minor.map((_, i) => color(major.length + i))} trials={vt ? null : data.trials ?? null} period={view.period} />}
        {sponsor && <SponsorshipCard v={sponsor} />}
      </div>

      <p className="text-[12.5px] text-pewter max-w-[90ch]">
        <Repeat className="inline w-3.5 h-3.5 mr-1 -mt-0.5" aria-hidden />
        Monthly revenue is what active subscriptions charge after their live discounts; an annual plan counts as a twelfth of its price. The twelve-month lines are billed revenue spread over each service period, the same numbers as the <a href="#recurring" className="underline hover:text-halo">Recurring</a> tab. Started counts new subscriptions, trials included; left counts cancellations that took effect. Paying never counts a trial. On each card, in trial is who is in a free trial now and what they renew into a month; the past rate is the share of trials that ended in the last 12 months and went on to pay. The toggle adds that share of today's trials to each card and the headline, labelled projected.
      </p>
    </div>
  );
}

/** The new accounts of every product that reports them: how many, which channels they came from, who the newest are. */
function NewAccounts({ view, sample, loading, failed, reason }: { view: SignupsView | null; sample: SampleTag | null; loading: boolean; failed: boolean; reason?: string }) {
  if (loading) return null;
  if (!view) {
    return <QuietState name="subscriptions-new-accounts" accent={ACC.free} icon={UserPlus} title="New accounts"
      words={failed ? "The new accounts did not load this time. The rest of this tab is unaffected." : reason ?? "No new accounts have been read yet. Once a product's admin key is on this machine and the hourly read has run, its new accounts and where they came from draw here."} />;
  }
  return (
    <Region name="subscriptions-new-accounts" accent={ACC.free}>
      <RegionHead icon={UserPlus} title="New accounts" accent={ACC.free} meta={view.updated ? "Read from the products " + ago(view.updated) : undefined} />
      {sample && <div className="-mt-1 mb-3 min-w-0"><SampleMark sample={sample} compact /></div>}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-x-8 gap-y-8" data-new-accounts={view.products.length}>
        {view.products.map((p, i) => <ProductAccounts key={p.key} p={p} color={PALETTE[i % PALETTE.length]!} />)}
      </div>
      <p className="mt-4 text-[12.5px] text-pewter max-w-[90ch]">
        A new account is a signup that is not a test or one the product made itself. Subscribed means the account holds an active subscription, a trial included, which is not the same as money received. Accounts older than the source tracking read Not recorded.
      </p>
    </Region>
  );
}

function ProductAccounts({ p, color }: { p: SignupsProductView; color: string }) {
  const channelColor = (channel: string) => PALETTE[Math.max(0, p.channels.findIndex((c) => c.channel === channel)) % PALETTE.length]!;
  const parts: Part[] = p.channels.filter((c) => c.signups > 0).map((c) => ({ key: c.channel, label: c.label + " " + c.signups + ", " + c.subscribed + " subscribed", value: c.signups, color: channelColor(c.channel) }));
  return (
    <div className="min-w-0 flex flex-col gap-3" data-product-accounts={p.key}>
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 min-w-0">
        <span aria-hidden className="w-2.5 h-2.5 rounded-sm shrink-0 self-center" style={{ background: color }} />
        <h3 className="font-sans text-[15px] font-bold text-halo min-w-0">{p.name}</h3>
        {p.state === "stale" && <span className="font-mono text-[12px] text-[color:var(--warn)]">Stale</span>}
        {p.state === "unconfigured" && <span className="font-mono text-[12px] text-pewter">Not set up</span>}
      </div>
      {p.note && <p data-accounts-note={p.state} className={"text-[13px] min-w-0 " + (p.state === "stale" ? "text-[color:var(--warn)]" : "text-ash")}>{p.note}</p>}
      {p.counts && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Tile k="Last 7 days" v={"+" + whole(p.counts.d7)} c={color} />
            <Tile k="Last 30 days" v={"+" + whole(p.counts.d30)} c={color} />
            <Tile k="All time" v={whole(p.counts.total)} c={SERIES[7]} />
          </div>
          {parts.length > 0 && (
            <div className="min-w-0" data-accounts-sources={p.key}>
              <div className="text-[12.5px] font-semibold text-pewter mb-1.5">Where the last 30 days came from</div>
              <SegmentBar name={"accounts-" + p.key} parts={parts} label={p.name + " new accounts by channel, last 30 days: " + parts.map((x) => x.label).join(", ")} height={12} />
              <ul className="flex flex-wrap gap-x-4 gap-y-1 mt-2 min-w-0" data-sensitive>
                {p.channels.map((c) => (
                  <li key={c.channel} className="inline-flex items-center gap-1.5 text-[12.5px] text-ash min-w-0">
                    <span aria-hidden className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: channelColor(c.channel) }} />
                    <span className="font-semibold text-bone">{c.label}</span> {c.signups}, of which {c.subscribed} subscribed
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.recent.length > 0 && (
            <div className="min-w-0" data-accounts-recent={p.recent.length}>
              <div className="text-[12.5px] font-semibold text-pewter mb-1">Newest accounts</div>
              <ul className="flex flex-col" data-sensitive>
                {p.recent.map((r, i) => (
                  <li key={r.at + i} data-account-channel={r.channel} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 border-b border-line-1 last:border-b-0 min-w-0">
                    <span className="font-mono text-[12px] text-pewter tabular-nums whitespace-nowrap">{r.when}</span>
                    <span className="text-[14px] font-semibold" style={{ color: channelColor(r.channel) }}>{r.label}</span>
                    {r.source && <span className="text-[13px] text-ash min-w-0 flex-1 [overflow-wrap:anywhere]">{r.source}</span>}
                    {r.subscribed && <span className="ml-auto inline-flex items-center gap-1 text-[12.5px] font-semibold shrink-0" style={{ color: SERIES[3] }}><Check className="w-3.5 h-3.5" aria-hidden />Subscribed</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ProductCard({ row: r, color, period, add, trialWord, trialsKnown = false }: { row: SubsRow; color: string; period: string; add?: TrialAdd; trialWord: string; trialsKnown?: boolean }) {
  const net = r.started - r.ended;
  const projected = !!add && add.addMrr > 0;
  const firstMonth = r.trend[0]?.month;
  return (
    <Region name={"subscription-" + r.name} accent={color} column>
      <RegionHead icon={Users} title={r.name} accent={color} meta={Math.round(r.share * 100) + "% of revenue"} />
      <div className="flex items-baseline gap-3 flex-wrap min-w-0" data-sensitive>
        <span className="font-sans font-light text-[34px] leading-none tabular-nums pr-1" style={{ color }} data-card-mrr={projected ? "projected" : "now"}>{money(r.mrr + (projected ? add!.addMrr : 0))}</span>
        <span className="text-[13px] text-ash">a month{projected ? ", projected" : ""} · {whole(r.subscribers + (projected ? add!.addSubscribers : 0))} paying</span>
      </div>
      <div className="mt-1 font-mono text-[12px] text-pewter" data-sensitive>
        {projected
          ? "+" + money(add!.addMrr) + " and +" + add!.addSubscribers + " " + trialWord + " · " + money(r.mrr) + " today"
          : (r.subscribers > 0 ? money(r.mrr / r.subscribers) + " each" : "no one paying yet") + (r.listMrr > r.mrr + 0.5 ? " · " + money(r.listMrr) + " at list" : "")}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Tile k="Started" v={"+" + r.started} c={SERIES[3]} sub={period + (r.trial && r.trial.started > 0 ? " · " + r.trial.started + (r.trial.started === 1 ? " trial" : " trials") : "")} />
        <Tile k="Left" v={r.ended > 0 ? MINUS + r.ended : "0"} c={r.ended > r.started ? "var(--warn)" : SERIES[7]} sub={period} />
        <Tile k="Net" v={signedCount(net)} c={net < 0 ? "var(--warn)" : color} sub={period} />
      </div>
      {r.trial ? <TrialStrip t={r.trial} add={add} period={period} /> : trialsKnown && (
        <p className="mt-3 inline-flex items-center gap-1.5 text-[12.5px] text-pewter" data-product-trials="none"><Hourglass className="w-3.5 h-3.5 shrink-0" aria-hidden />No free trials in the last 12 months.</p>
      )}
      <div className="mt-auto pt-4 min-w-0">
        <div className="flex items-baseline justify-between gap-2 mb-1 min-w-0">
          <span className="text-[12.5px] font-semibold text-pewter">{r.trend.length === 12 ? "12 months" : r.trend.length + " months"} of revenue</span>
          <span className="font-mono text-[12.5px] tabular-nums" style={{ color: r.change12 !== null && r.change12 < 0 ? "var(--warn)" : color }}>
            {r.change12 !== null ? pctText(r.change12) + (firstMonth ? " since " + monthName(firstMonth) : "") : r.billedSince ? "billing since " + monthName(r.billedSince) : "no billed months yet"}
          </span>
        </div>
        <Spark points={r.trend.map((t) => t.mrr)} color={color} label={r.name + " monthly revenue, last " + r.trend.length + " months: " + r.trend.map((t) => monthName(t.month) + " " + money(t.mrr)).join(", ")} />
      </div>
    </Region>
  );
}

/** A product's trials: who is in trial now and what they renew into, how many started, and what share go on to pay. */
function TrialStrip({ t, add, period }: { t: RowTrial; add?: TrialAdd; period: string }) {
  const c = SERIES[4];
  const ended = t.converted + t.canceled;
  const projected = !!add && add.addMrr > 0;
  const atPast = t.pastRate !== null ? t.mrr * t.pastRate : null;
  return (
    <div className="mt-3 rounded-lg p-2.5 min-w-0" style={{ background: tint(c, 8), border: "1px solid " + tint(c, 30) }} data-product-trials={t.inTrial}>
      <div className="flex items-baseline justify-between gap-2 mb-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: c }}><Hourglass className="w-3.5 h-3.5" aria-hidden />Trials</span>
        <span className="font-mono text-[12px] text-pewter tabular-nums" data-sensitive>{t.pastRate !== null ? pct(t.pastRate) + " convert · " + t.converted + " of " + ended + " in 12 months" : "no trial has ended yet"}</span>
      </div>
      <div className="grid grid-cols-3 gap-2" data-sensitive>
        <Tile k="In trial now" v={whole(t.inTrial)} c={c} sub={money(t.mrr) + " a month if all convert"} />
        <Tile k="Trials started" v={"+" + whole(t.started)} c={c} sub={period} />
        <Tile k={projected ? "Projected" : "At past rate"} v={projected ? "+" + money(add!.addMrr) : atPast !== null ? "+" + money(atPast) : "—"} c={c} sub={projected ? pct(add!.rate) + " convert" : atPast !== null ? "a month from today's trials" : "no rate yet"} />
      </div>
    </div>
  );
}

/** The products too small for a card of their own, one row each: revenue, subscribers and the last 30 days. */
function MinorCard({ rows, colors, trials, period }: { rows: SubsRow[]; colors: string[]; period: string; trials: { count: number; products: number; newsletter: number; by_product: Record<string, number> } | null }) {
  const accent = colors[0] ?? SERIES[6];
  const trialMrr = trials ? trials.products + trials.newsletter : 0;
  return (
    <Region name="subscriptions-minor" accent={accent}>
      {trials && (
        <div className="mb-4" data-trials={trials.count}>
          <RegionHead icon={Hourglass} title="In trial now" accent={SERIES[4]} meta="if every one converts" />
          <div className="grid grid-cols-2 gap-2">
            <Tile k="Trials" v={whole(trials.count)} c={SERIES[4]} />
            <Tile k="Worth a month" v={money(trialMrr)} c={SERIES[4]} sub={Object.keys(trials.by_product).join(" · ") || undefined} />
          </div>
        </div>
      )}
      {rows.length > 0 && <RegionHead icon={Users} title="Smaller lines" accent={accent} meta={"under 2% of revenue each"} />}
      <ul className="flex flex-col" data-sensitive>
        {rows.map((r, i) => (
          <li key={r.name} data-minor={r.name} className="flex items-baseline gap-3 py-2 border-b border-line-1 last:border-b-0 min-w-0">
            <span aria-hidden className="w-2.5 h-2.5 rounded-sm shrink-0 self-center" style={{ background: colors[i] }} />
            <span className="text-[14px] font-semibold text-bone min-w-0 flex-1 truncate">{r.name}</span>
            <span className="font-mono text-[13px] tabular-nums" style={{ color: colors[i] }}>{money(r.mrr)}</span>
            <span className="font-mono text-[12px] text-pewter tabular-nums w-[86px] text-right">{whole(r.subscribers)} paying</span>
            <span className="font-mono text-[12px] text-pewter tabular-nums w-[52px] text-right">{signedCount(r.started - r.ended)}</span>
          </li>
        ))}
      </ul>
      {rows.length > 0 && <p className="mt-2 text-[12.5px] text-pewter">The last figure is the net change in subscribers, {period === "Last 30 days" ? "over the last 30 days" : period}.</p>}
    </Region>
  );
}

/** Sponsorship sales, receipts, and balances by recipient. */
function SponsorshipCard({ v }: { v: SponsorshipView }) {
  const accent = SERIES[0];
  const rows: { k: string; when: string; gross: number; toUs: number; toAgency: number; note?: string; warn?: boolean }[] = [
    { k: "Sold", when: monthName(v.sold.month), gross: v.sold.gross, toUs: v.sold.toUs, toAgency: v.sold.toAgency, note: v.sold.deals + " deals" },
    ...(v.collected ? [{ k: "Paid in", when: shortDay(v.collected.from) + " to " + shortDay(v.collected.to), gross: v.collected.gross, toUs: v.collected.toUs, toAgency: v.collected.toAgency, note: v.collected.count + " cleared" }] : []),
    ...(v.owed ? [{ k: "Owed now", when: "as of " + shortDay(v.owed.asOf), gross: v.owed.gross, toUs: v.owed.toUs, toAgency: v.owed.toAgency, note: v.owed.overdueCount ? v.owed.overdueCount + " overdue" : v.owed.count + " open", warn: v.owed.overdueCount > 0 }] : []),
  ];
  return (
    <Region name="subscriptions-sponsorships" accent={accent} column>
      <RegionHead icon={Briefcase} title={"Sponsorships via " + v.agency} accent={accent} meta={Math.round(v.rate * 100) + "% to the agency"} />
      <div className="grid grid-cols-[auto_1fr_auto_auto] gap-x-3 gap-y-2 items-baseline text-[13px] min-w-0" data-sensitive>
        <span /><span /><span className="font-mono text-[12px] text-pewter text-right">to us</span><span className="font-mono text-[12px] text-pewter text-right">to them</span>
        {rows.map((r) => (
          <div key={r.k} className="contents" data-sponsor-row={r.k}>
            <span className="font-semibold text-bone whitespace-nowrap">{r.k}</span>
            <span className="min-w-0 text-ash truncate">{r.when} · <span style={{ color: accent }}>{money(r.gross)}</span> <span className={r.warn ? "text-[color:var(--warn)]" : "text-pewter"}>· {r.note}</span></span>
            <span className="font-mono tabular-nums text-right text-halo">{money(r.toUs)}</span>
            <span className="font-mono tabular-nums text-right text-pewter">{money(r.toAgency)}</span>
          </div>
        ))}
      </div>
      <div className="mt-auto pt-4 min-w-0">
        <div className="flex items-baseline justify-between gap-2 mb-1 min-w-0">
          <span className="text-[12.5px] font-semibold text-pewter">Sold each month</span>
          <span className="font-mono text-[12.5px] text-pewter">{money(v.avgPerMonth)} a month on average</span>
        </div>
        <Spark points={v.trend.map((t) => t.gross)} color={accent} label={"Sponsorships sold by month: " + v.trend.map((t) => monthName(t.month) + " " + money(t.gross)).join(", ")} />
        <p className="mt-2 text-[12.5px] text-pewter">From the agency&apos;s monthly reports, last read {ago(v.updated)}. Paid in means it left the unpaid list between the two newest reports. Every deal is on the <a href="#income" className="underline hover:text-halo">Income</a> tab.</p>
      </div>
    </Region>
  );
}

const MONTHS3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (d: string) => MONTHS3[Number(d.slice(5, 7)) - 1] + " " + Number(d.slice(8, 10));

/** A small filled line over a series, scaled to its own top, drawn at the card's width. */
function Spark({ points, color, label }: { points: number[]; color: string; label: string }) {
  if (points.length < 2) return <div className="h-[44px] text-[12.5px] text-pewter">Not enough history yet.</div>;
  const W = 300, H = 44, max = Math.max(1, ...points);
  const xy = points.map((v, i) => [(i / (points.length - 1)) * W, H - 3 - (Math.max(0, v) / max) * (H - 6)] as const);
  const line = xy.map(([x, y], i) => (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1)).join(" ");
  return (
    <svg viewBox={"0 0 " + W + " " + H} preserveAspectRatio="none" className="w-full h-[44px] block" role="img" aria-label={label} data-spark={points.length}>
      <path d={line + " L" + W + " " + H + " L0 " + H + " Z"} fill={tint(color, 16)} />
      <path d={line} fill="none" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}
