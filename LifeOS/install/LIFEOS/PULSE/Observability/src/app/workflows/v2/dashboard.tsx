"use client";

/**
 * Dashboard tab: the 24-hour run ring beside four readouts, then every scheduled and daemon workflow as
 * one row with its row actions, then what is running right now. Cue's
 * dashboard shape over our inventory.
 */

import { ExternalLink, Network } from "lucide-react";
import { EmptyState } from "@/components/ui/chrome";
import {
  HEALTH_META,
  HealthGlyph,
  RUNTIME_META,
  clock24,
  hhmm,
  lastRunNote,
  relativeAgo,
  type Health,
  type WorkflowRecord,
} from "../shared";
import type { ActivityRow, LiveState } from "./api";
import { RunButton } from "./run";
import { AppIcons } from "./app-icons";
import { StatusMark } from "./status";
import { RunRing } from "./ring";
import { statusWords } from "./status-words";
import { daemonTile } from "./daemon-tile";
import { useState } from "react";
import { useApi } from "@/lib/api";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { SERIES } from "@/lib/halo-series";
import { BAD, GOOD, QUIET, WARN, BarRow, Donut, Expander, Legend, QuietState, Region, SampledCards } from "@/app/atlas/atlasMarks";
import { ToneTiles } from "@/app/achilles/AchillesViews";
import { HEALTH_TONE, NextStrip, healthParts, nextRuns, readSpan, runtimeRows, spanWords } from "./dash-views";
import { PLAIN_RUNTIME, PLAIN_WHERE, firstOfEach, plainTitle, upcomingRuns } from "./first-runs";
import { Clock3, HeartPulse, TriangleAlert as Alert } from "lucide-react";
import { countWord } from "@/lib/count-words";

/** The day's run counts by status, read from the activity route with ?since= (true counts, not the capped run list). */
export interface DayCounts { total: number; failed: number; complete: boolean }

/** Shape-checks a ?since= answer: counts by status, a total, and whether every source reaches back to the window start. Pure. */
export function parseDayCounts(raw: unknown): DayCounts | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as { counts?: unknown; total?: unknown; complete?: unknown };
  const c = r.counts as { error?: unknown } | undefined;
  if (typeof r.total !== "number" || !Number.isFinite(r.total) || !c || typeof c !== "object" || typeof c.error !== "number" || typeof r.complete !== "boolean") return null;
  return { total: r.total, failed: c.error, complete: r.complete };
}

/** How many inventory rows show before "Show all": the rest stay one click away. */
const FIRST_ROWS = 40;
/**
 * The quiet Failing card's sentence, true of the rows the table draws beside it: a turned-off workflow keeps the outcome
 * of the run it stopped on, so when one of those failed the card says so instead of claiming every run record is clean
 * above a "failed" row (Pulse ISA F73). Pure.
 */
export function quietFailing(rows: readonly WorkflowRecord[]): string {
  const offFailed = rows.filter((r) => !r.enabled && r.evidence.lastRunAt && r.evidence.lastStatus === "error").length;
  if (offFailed === 0) return "Every workflow with a run record finished its last run without an error.";
  return "Every workflow that is turned on finished its last run without an error; the failed runs below belong to " + countWord(offFailed, "turned-off workflow") + ".";
}

/**
 * A row's Runs cell: the count when the record has one; on a sampled Dashboard "0" only for a workflow that has never run,
 * and "—" for one that shows a last run but no count, so a row never reads a last run beside "0" runs. Pure.
 */
export function runsCell(ev: WorkflowRecord["evidence"], fresh: boolean): string {
  if (ev.runs != null) return ev.runs.toLocaleString("en-US");
  return fresh && !ev.lastRunAt ? "0" : "—";
}

/** How many failing workflows the band names; the rest are first in the list below. */
const FAILING_SHOWN = 6;


export interface DashboardStats {
  scheduled: number;
  daemons: number;
  daemonsRunning: number | null;
  attention: number;
  runs24h: number | null;
  failed24h: number | null;
  /** True when the loaded history is truncated inside the last 24 hours, so runs24h is a minimum. */
  runsFloor: boolean;
  /** Plain words when no daemon was ever installed or started (a setup state, drawn quiet); null otherwise. */
  daemonSetup: string | null;
}

export function Dashboard({
  rows,
  healthMap,
  stats,
  live,
  liveProblem,
  runningRuns,
  byId,
  now,
  onView,
  onOpenCard,
  filtered,
  history,
  firstBoot,
  nextAt,
}: {
  /** The reader's own runs, drawn on the 24-hour ring (null while loading). On a first boot, each workflow's last-run evidence. */
  history?: ActivityRow[] | null;
  /**
   * Set while nothing of the reader's has run (the Activity answer is the shipped sample, Pulse ISA F67). The Dashboard
   * still draws the install's own workflows and only those, with no Sample mark (ISC-1340, standard 7): plain first-boot
   * words, rows that have not run yet in a designed state, and the tag's make-it-yours action once at the top.
   */
  firstBoot?: SampleTag | null;
  /** A definition's own next fire time by record id, for workflows that have not run yet (first boot only). */
  nextAt?: ReadonlyMap<string, string>;
  rows: WorkflowRecord[];
  healthMap: Map<string, Health>;
  stats: DashboardStats;
  live: LiveState | null;
  liveProblem: string | null;
  runningRuns: ActivityRow[];
  byId: Map<string, WorkflowRecord>;
  now: number;
  onView: (id: string) => void;
  onOpenCard: (id: string) => void;
  filtered: boolean;
}) {
  const running = (live?.running ?? []).filter((x) => byId.get(x.id)?.trigger.kind !== "daemon");
  const runningIds = new Set(running.map((x) => x.id));
  const logRunning = runningRuns.filter((a) => !runningIds.has(a.recordId));
  const daemons = daemonTile(stats, liveProblem);
  const [allRows, setAllRows] = useState(false);
  // The loaded history reaches back only so far inside the day (the activity read is capped); the tile says exactly how far.
  const span = readSpan(history, now);
  // The window start moves in five-minute steps, so the read is cached between renders and refreshed every minute.
  const since = new Date(Math.floor((now - 86_400_000) / 300_000) * 300_000).toISOString();
  const day = useApi<unknown, { counts: DayCounts | null; sample: SampleTag | null }>("/api/workflows/activity?since=" + encodeURIComponent(since), { refetchInterval: 60_000, select: (d) => ({ counts: parseDayCounts(d), sample: sampleOf(d) }) });
  // While nothing has run, the run history is the shipped sample (Decisions 2026-12-06 14:20): the ring, the tiles, health,
  // each row's runs and "Failing now" read it, every card says Sample in its own header, and the page's one action stands
  // at the top. The workflow list itself stays the install's own.
  const fresh = firstBoot ?? day.data?.sample ?? null;
  const dayCounts = day.data?.counts ?? null;
  const hParts = healthParts(rows, healthMap);
  // A sampled Dashboard counts a runtime's failing rows by health, so a scheduler's error with no recorded run, or a
  // turned-off job's stale status, never reads "1 failing" beside a sample.
  const rtRows = runtimeRows(rows, (rt) => (fresh ? PLAIN_RUNTIME[rt] : RUNTIME_META[rt].label))
    .map((x) => (fresh ? { ...x, failing: rows.filter((r) => r.runtime === x.key && healthMap.get(r.id) === "fail").length } : x));
  const rtColor = new Map(rtRows.map((r) => [r.key, r.color]));
  // A first boot places every expected run on the strip, from a last run or the definition's own next fire time, so the
  // six hours show the install's rhythm; the list below names each workflow once.
  const upcoming = fresh ? upcomingRuns(rows, now, 6 * 60, nextAt) : nextRuns(rows, now, 6 * 60);
  const nextList = fresh ? firstOfEach(upcoming) : upcoming;
  // Periodic workflows whose last run is older than twice their period, oldest first. A sampled Dashboard has none: the
  // sample's runs are illustrative, not a schedule a shipped workflow fell behind (Pulse ISA F67: no "late" tones).
  const late = fresh ? [] : rows.filter((r) => r.enabled && !r.paused && r.trigger.periodMinutes && r.evidence.lastRunAt && now - Date.parse(r.evidence.lastRunAt) > 2 * r.trigger.periodMinutes * 60_000)
    .sort((a, b) => Date.parse(a.evidence.lastRunAt!) - Date.parse(b.evidence.lastRunAt!));
  const failing = rows.filter((r) => (healthMap.get(r.id) ?? "unknown") === "fail").sort((a, b) => Date.parse(b.evidence.lastRunAt ?? "0") - Date.parse(a.evidence.lastRunAt ?? "0"));

  // A sampled Dashboard fills the hero's third row and the quiet Failing card from the sample's own runs, so neither
  // stands over a blank block; a set-up install draws exactly what it drew before.
  // The newest finished run of each workflow, so the list shows five workflows rather than one that runs every minute.
  const finished = fresh
    ? (history ?? []).filter((a, i, all) => (a.status === "ok" || a.status === "skipped") && all.findIndex((b) => b.recordId === a.recordId && (b.status === "ok" || b.status === "skipped")) === i).slice(0, 5)
    : [];
  const nextUp = fresh ? nextList[0] ?? null : null;
  const titleOf = (id: string) => byId.get(id)?.title ?? rows.find((r) => r.id === id)?.title ?? plainTitle(id.slice(id.indexOf(":") + 1));
  const turnedOn = rows.filter((r) => r.enabled).length;
  const ranToday = rows.filter((r) => r.evidence.lastRunAt && now - Date.parse(r.evidence.lastRunAt) <= 86_400_000).length;
  const sampleTiles = fresh
    ? [
        { key: "next", label: "Next run", value: null, display: nextUp ? hhmm(new Date(nextUp.at).toISOString()) : "–", color: SERIES[4]!, note: nextUp ? nextUp.title + " · " + (nextUp.at - now < 60_000 ? "due now" : "in " + spanWords(nextUp.at - now)) : "each runs on its own schedule" },
        { key: "latest", label: "Latest run", value: null, display: finished[0] ? hhmm(finished[0].at) : "–", color: GOOD, note: finished[0] ? titleOf(finished[0].recordId) + " · succeeded" : "runs show here as they happen" },
      ]
    : [];
  // An install with no always-on workflow has nothing for the daemons tile to count: a sampled Dashboard shows how many
  // workflows ran in the day instead, so no tile in the hero stands empty.
  const daemonEntry = fresh && stats.daemons === 0
    ? { key: "ran", label: "Workflows that ran", value: ranToday, color: GOOD, note: "of " + turnedOn + " turned on, last 24h" }
    : { key: "daemons", label: "Running daemons", value: null, display: <>{daemons.value} <span className="whitespace-nowrap">{daemons.unit}</span></>, color: daemons.dim === "warn" ? WARN : daemons.dim === "neutral" ? QUIET : GOOD, note: daemons.sub };
  // A sampled Dashboard counts the sample's runs in the day, the ones its ring draws, so the tile and the ring agree.
  const sampleDay = fresh ? (history ?? []).filter((a) => a.status !== "skipped" && now - Date.parse(a.at) <= 86_400_000 && Date.parse(a.at) <= now) : null;
  const runsTile = sampleDay
    ? { key: "runs", label: "Last 24h runs", value: sampleDay.length, color: SERIES[5]!, note: sampleDay.some((a) => a.status === "error") ? sampleDay.filter((a) => a.status === "error").length + " failed" : "none failed" }
    : dayCounts
    ? { key: "runs", label: "Last 24h runs", value: dayCounts.total, color: dayCounts.failed > 0 ? WARN : SERIES[5]!, note: (dayCounts.failed ? dayCounts.failed.toLocaleString("en-US") + " failed" : "none failed") + (dayCounts.complete ? "" : "; some sources' history starts inside the day") }
    : span === null
      ? { key: "runs", label: "Last 24h runs", value: null, color: QUIET, note: "the run history is not loaded yet" }
      : stats.runsFloor
        ? { key: "runs", label: "Runs in the last " + spanWords(now - span.from), value: span.runs, color: SERIES[5]!, note: (span.failed ? span.failed + " failed" : "none failed") + "; earlier runs today are not read" }
        : { key: "runs", label: "Last 24h runs", value: span.runs, color: SERIES[5]!, note: span.failed ? span.failed + " failed" : "none failed" };

  return (
    <SampledCards sample={fresh}>
    <div className="wf2-dash" data-first-boot={fresh ? "" : undefined} {...sampledScope(fresh)}>
      {fresh && <SampleMark sample={fresh} className="mb-4" />}
      <div className="wf2-hero">
      <RunRing stats={stats} rows={history ?? null} now={now} day={dayCounts} sampled={!!fresh} attention={fresh ? failing.length : undefined} />
      <div className="flex flex-col gap-3 min-w-0">
        <ToneTiles name="workflows" cols="grid-cols-2" tiles={[
          { key: "scheduled", label: "Scheduled", value: stats.scheduled, color: SERIES[1]!, note: fresh ? turnedOn + " on · " + (rows.length - turnedOn) + " off by default" : "plus " + countWord(stats.daemons, "daemon") },
          daemonEntry,
          { key: "attention", label: "Needs attention", value: stats.attention, color: stats.attention > 0 ? BAD : GOOD, note: fresh && stats.attention === 0 ? "nothing is failing" : "failing, or an open finding" },
          runsTile,
          ...sampleTiles,
        ]} />
      </div>
      </div>

      {/* items-start: each card sizes to its own content, so a short "Failing now" never stands over a blank block. */}
      <div data-band="workflows-overview" className="grid gap-6 grid-cols-1 lg:grid-cols-3 items-start min-w-0 my-6">
        <Region name="health" accent={failing.length ? BAD : GOOD} icon={<HeartPulse size={15} />} title="Every workflow's health" meta={countWord(rows.length, "workflow")}>
          {rows.length === 0
            ? <QuietState title="No workflow matches" body="Nothing scheduled matches the search or runtime filter." />
            : (
              <>
                <div className="flex flex-col sm:flex-row items-center gap-5 min-w-0">
                  <Donut parts={hParts} name="health" size={124} centre={rows.length} sub="workflows" label={hParts.map((p) => p.label + " " + p.value).join(", ")} />
                  <Legend parts={hParts} className="flex-col !items-start" />
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter mb-1">Where they run</span>
                  {rtRows.map((r) => <BarRow key={r.key} label={r.label} value={r.value} max={Math.max(1, rtRows[0]!.value)} color={r.color} note={r.failing ? "· " + r.failing + " failing" : undefined} />)}
                </div>
              </>
            )}
        </Region>
        <Region name="failing" accent={failing.length ? BAD : GOOD} icon={<Alert size={15} />} title="Failing now" meta={failing.length ? failing.length + " failing" : "none failing"}>
          {failing.length === 0
            ? (
              <>
                <QuietState tone="good" title="Nothing is failing" body={quietFailing(rows)} />
                {finished.length > 0 && (
                  <div data-latest-runs className="flex flex-col min-w-0">
                    <span className="text-[12.5px] font-semibold text-pewter mb-1">Latest runs</span>
                    {finished.map((a) => (
                      <div key={a.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 py-1 text-[13px] min-w-0">
                        <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: GOOD }} />
                        <span className="text-bone truncate min-w-0" title={titleOf(a.recordId)}>{titleOf(a.recordId)}</span>
                        <span className="font-mono text-[12px] text-halo whitespace-nowrap">{hhmm(a.at)} <span className="text-pewter">· {a.status === "skipped" ? "skipped" : "succeeded"}</span></span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )
            : (
              <div className="flex flex-col min-w-0">
                {failing.slice(0, FAILING_SHOWN).map((r) => (
                  <button key={r.id} type="button" onClick={() => onOpenCard(r.id)} title={"Open the card for " + r.title}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 py-1.5 border-b border-line-1 text-left min-w-0 hover:bg-[color:var(--surface-1)] rounded">
                    <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: BAD }} />
                    <span className="min-w-0">
                      <span className="block text-[13.5px] text-bone truncate" title={r.title}>{r.title}</span>
                      <span className="block text-[12px] text-pewter truncate" title={r.trigger.display}>{r.trigger.display || "—"}</span>
                    </span>
                    <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: BAD }}>{r.evidence.lastRunAt ? relativeAgo(r.evidence.lastRunAt, now) : "—"}</span>
                  </button>
                ))}
                {failing.length > FAILING_SHOWN && <span className="text-[12.5px] text-pewter mt-2">and {failing.length - FAILING_SHOWN} more in the list below, failing first</span>}
              </div>
            )}
        </Region>
        <Region name="next" accent={SERIES[4]!} icon={<Clock3 size={15} />} title="What runs next" meta={(fresh ? countWord(upcoming.length, "run") : String(upcoming.length)) + " in the next 6 h"}>
          {upcoming.length === 0
            ? <QuietState title="Nothing expected in the next six hours" body={fresh ? "Workflows on a regular schedule show their next runs here." : "Only workflows with a regular period and a recorded last run can be placed in time."} />
            : (
              <>
                <NextStrip runs={upcoming} now={now} hours={6} color={(id) => rtColor.get(byId.get(id)?.runtime ?? "") ?? SERIES[4]!} />
                <div className="flex flex-col min-w-0">
                  <span className="text-[12.5px] font-semibold text-pewter mb-1">Next up</span>
                  {nextList.slice(0, 6).map((u) => (
                    <div key={u.id + u.at} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 py-1 text-[13px] min-w-0">
                      <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: rtColor.get(u.runtime) ?? SERIES[4] }} />
                      <span className="text-bone truncate min-w-0" title={u.title}>{u.title}</span>
                      <span className="font-mono text-[12px] text-halo whitespace-nowrap">{hhmm(new Date(u.at).toISOString())} <span className="text-pewter">· {u.at - now < 60_000 ? "due now" : "in " + spanWords(u.at - now)}</span></span>
                    </div>
                  ))}
                </div>
                {late.length > 0 && (
                  <div className="flex flex-col min-w-0">
                    <span className="text-[12.5px] font-semibold text-pewter mb-1">Late: <span style={{ color: WARN }}>{late.length}</span> past twice their period</span>
                    {late.slice(0, 3).map((r) => (
                      <div key={r.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 py-0.5 text-[13px] min-w-0">
                        <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: WARN }} />
                        <span className="text-bone truncate min-w-0" title={r.title}>{r.title}</span>
                        <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: WARN }}>{r.evidence.lastRunAt ? relativeAgo(r.evidence.lastRunAt, now) : "never"}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
        </Region>
      </div>

      <div className="wf2-section-title">
        <span aria-hidden className="inline-block w-[3px] h-[16px] rounded-full mr-2 align-[-2px]" style={{ background: SERIES[1] }} />
        Scheduled and daemon workflows <span className="mono wf2-muted">{rows.length}</span>
        {filtered && <span className="wf2-muted"> · filtered</span>}
        {fresh && <SampleMark sample={fresh} compact className="ml-2 align-middle" />}
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={Network} title="No workflow matches" hint="Nothing scheduled matches the search or runtime filter." />
      ) : (
        <div className="wf2-table" role="table" aria-label="Scheduled and daemon workflows" data-first-boot={fresh ? "" : undefined}>
          <div className="wf2-tr wf2-th" role="row">
            <span role="columnheader" />
            <span role="columnheader">Workflow</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Trigger</span>
            <span role="columnheader">Last run</span>
            <span role="columnheader" className="wf2-num">Runs</span>
            <span role="columnheader" className="wf2-sr">Actions</span>
          </div>
          {(allRows ? rows : rows.slice(0, FIRST_ROWS)).map((r) => {
            const h = healthMap.get(r.id) ?? "unknown";
            const ev = r.evidence;
            // A first boot says what each row is in plain words: not run yet, or off until the reader turns it on.
            const words = fresh && h === "off"
              ? { text: "off", quiet: true, title: "Turned off; it runs once you turn it on" }
              : fresh && h === "unknown" && !ev.lastRunAt
                ? { text: "not run yet", quiet: true, title: "This workflow has not run on this install yet" }
                : r.needsMigration && h === "unknown"
                  ? { text: "needs migration", quiet: true, title: "This job still runs outside Workflows" }
                  : statusWords(h, ev);
            const firstAt = fresh && !ev.lastRunAt && r.enabled ? nextList.find((u) => u.id === r.id)?.at ?? null : null;
            return (
              <div key={r.id} className="wf2-tr" role="row" data-health={h} style={{ boxShadow: "inset 3px 0 0 " + HEALTH_TONE[h] }}>
                <span role="cell">
                  <span className="wf2-dot" style={{ background: RUNTIME_META[r.runtime].color }} title={RUNTIME_META[r.runtime].label} aria-label={RUNTIME_META[r.runtime].label} />
                </span>
                <span role="cell" className="wf2-td-name">
                  <span className="wf2-name-row">
                    <button type="button" className="wf2-name" onClick={() => onOpenCard(r.id)} title="Open the card">{r.title}</button>
                    <AppIcons apps={r.apps} />
                  </span>
                  <span className="wf2-muted wf2-sub">{fresh ? PLAIN_WHERE[r.runtime] : RUNTIME_META[r.runtime].label + " · " + r.group}</span>
                </span>
                <span role="cell" className="wf2-td-status" title={words.title ?? HEALTH_META[h].label}>
                  <HealthGlyph health={h} />
                  <span className={words.quiet ? "wf2-muted" : undefined} style={{ color: h === "fail" ? "var(--err)" : h === "warn" ? "var(--warn)" : undefined }}>{words.text}</span>
                </span>
                <span role="cell" className="wf2-td-trigger" title={r.trigger.display || undefined}>{r.trigger.display || "—"}</span>
                <span role="cell" className="wf2-td-last" title={ev.lastRunAt ? clock24(ev.lastRunAt) : lastRunNote(r)}>
                  {ev.lastRunAt ? (
                    <>
                      {ev.lastStatus === "ok" || ev.lastStatus === "error" ? (
                        <span className="wf2-last-outcome" style={{ color: ev.lastStatus === "error" ? "var(--err)" : "var(--ok)" }}>{ev.lastStatus === "ok" ? "succeeded" : "failed"}</span>
                      ) : (
                        <span className="wf2-muted">outcome unknown</span>
                      )}{" "}
                      <span className="mono">{hhmm(ev.lastRunAt)}</span> <span className="wf2-muted">{relativeAgo(ev.lastRunAt, now)}</span>
                    </>
                  ) : fresh ? (
                    <span className="wf2-muted">{!r.enabled ? "off by default" : firstAt != null ? <>first run <span className="mono">{hhmm(new Date(firstAt).toISOString())}</span></> : "waiting for its first run"}</span>
                  ) : (
                    <span className="wf2-muted">—</span>
                  )}
                </span>
                <span role="cell" className={"wf2-num mono" + (fresh && ev.runs == null ? " wf2-muted" : "")}>{runsCell(ev, !!fresh)}</span>
                <span role="cell" className="wf2-row-actions">
                  <RunButton record={r} />
                  <button type="button" className="wf2-iconact" onClick={() => onView(r.id)} title="View in Pipeline" aria-label={`View ${r.title} in Pipeline`}>
                    <Network size={15} aria-hidden />
                  </button>
                  <button type="button" className="wf2-iconact" onClick={() => onOpenCard(r.id)} title="Open card" aria-label={`Open the card for ${r.title}`}>
                    <ExternalLink size={15} aria-hidden />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      {rows.length > FIRST_ROWS && <div className="mt-3"><Expander name="workflow-rows" open={allRows} onToggle={() => setAllRows((v) => !v)} more={"Show all " + rows.length} less={"Show the first " + FIRST_ROWS} /></div>}

      <div className="wf2-section-title"><span aria-hidden className="inline-block w-[3px] h-[16px] rounded-full mr-2 align-[-2px]" style={{ background: GOOD }} />Active runs</div>
      {!live ? (
        <div className="wf2-muted wf2-pad">{liveProblem ?? "Reading the scheduler…"}</div>
      ) : !live.launchctlRead ? (
        <div className="wf2-muted wf2-pad">The scheduler could not be read, so what is running now is unknown.</div>
      ) : running.length === 0 && logRunning.length === 0 ? (
        <div className="wf2-muted wf2-pad">No scheduled workflow is running right now.</div>
      ) : (
        <ul className="wf2-active">
          {running.map((x) => {
            const r = byId.get(x.id);
            return (
              <li key={x.id}>
                <span className="wf2-dot" style={{ background: r ? RUNTIME_META[r.runtime].color : "var(--ink-3)" }} aria-hidden />
                <span>{r?.title ?? x.id}</span>
                <span className="mono wf2-muted">{x.label} · pid {x.pid}</span>
                <button type="button" className="wf2-act" data-tone="view" onClick={() => onView(x.id)}>View in Pipeline</button>
              </li>
            );
          })}
          {logRunning.map((a) => {
            const r = byId.get(a.recordId);
            return (
              <li key={a.key}>
                <span className="wf2-dot" style={{ background: r ? RUNTIME_META[r.runtime].color : "var(--ink-3)" }} aria-hidden />
                <span>{r?.title ?? a.recordId}</span>
                <StatusMark status="running" />
                <span className="mono wf2-muted">since {hhmm(a.at)} (run log)</span>
                <button type="button" className="wf2-act" data-tone="view" onClick={() => onView(a.recordId)}>View in Pipeline</button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
    </SampledCards>
  );
}
