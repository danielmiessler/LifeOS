#!/usr/bin/env bun
/**
 * Conduit CLI + capture entrypoint. Invoked by launchd on a poll interval (`capture`)
 * and by hand for inspection. Stateless one-shot per invocation — no long-lived
 * daemon to leak or crash. Every adapter is wrapped so a single failure never aborts
 * the poll (defense in depth on top of each adapter's own try/catch).
 *
 * Commands:
 *   capture         run enabled adapters once, append events, lazy-roll the prior day
 *   rollup [date]   build + persist the daily record (default: today)
 *   today           print today's live distribution (in-memory, not persisted)
 *   status          print config + event counts
 *   init            write default config under USER
 *   version         print Conduit version
 */
import { capture as captureAppFocus } from "./adapters/appFocus.ts";
import { capture as captureClaude } from "./adapters/claudeSession.ts";
import { capture as captureGit } from "./adapters/git.ts";
import { capture as captureGithub, commitGithubCursor } from "./adapters/github.ts";
import { DEFAULT_CONFIG, loadConfig } from "./config.ts";
import { CONFIG_PATH, DATA_ROOT } from "./paths.ts";
import { buildDailyRecord, renderMarkdown, writeDailyRecord } from "./rollup.ts";
import { appendEvent, dailyRecordExists, listEventDates, localDate, pruneOldEvents, readDayEvents, writeState } from "./store.ts";
import type { ConduitEvent } from "./types.ts";
import { CONDUIT_VERSION } from "./version.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

/** One poll step that threw. The poll still runs every other step, but the failure is
 * reported instead of passing for an idle day (public issue #2707, @drpaulobernardy). */
export type StepFailure = { step: string; message: string };

/** Run `fn`; on a throw, record it in `failures` and carry on. */
export function isolated(failures: StepFailure[], step: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    failures.push({ step, message: String((e as Error)?.message ?? e).split("\n")[0].slice(0, 200) });
  }
}

/** The capture command's one-line report: the event count, plus every step that failed. */
export function captureLine(n: number, failures: StepFailure[]): string {
  const base = `captured ${n} event(s)`;
  return failures.length ? `${base}, ${failures.length} step failure(s): ${failures.map((f) => `${f.step}: ${f.message}`).join("; ")}` : base;
}

/** Run one poll: gather from every enabled, fault-isolated adapter. */
function runCapture(failures: StepFailure[] = []): number {
  const config = loadConfig();
  if (!config.enabled) return 0;

  const events: ConduitEvent[] = [];
  const runners: Array<[string, boolean, () => ConduitEvent[]]> = [
    ["appFocus", config.sources.appFocus, () => captureAppFocus(config)],
    ["git", config.sources.git, () => captureGit(config)],
    ["claudeSession", config.sources.claudeSession, () => captureClaude()],
  ];
  for (const [name, enabled, run] of runners) {
    if (!enabled) continue;
    // one adapter down never aborts the poll, but it is reported
    isolated(failures, name, () => {
      for (const e of run()) {
        appendEvent(e);
        events.push(e);
      }
    });
  }

  // github is special-cased: its cursor must advance only over events that
  // actually appended, and only AFTER they land (see commitGithubCursor). The
  // adapter itself is a pure read.
  if (config.sources.github) {
    const appended: ConduitEvent[] = [];
    isolated(failures, "github", () => {
      for (const e of captureGithub(config)) {
        appendEvent(e);
        events.push(e);
        appended.push(e);
      }
    });
    // a missed cursor commit re-scans (SHA-deduped) next poll
    isolated(failures, "github-cursor", () => commitGithubCursor(appended));
  }

  // the FS tail (rollup/prune/state) never aborts the poll
  isolated(failures, "rollup", () => lazyRollUnrolledDays(failures));
  return events.length;
}

/**
 * Roll up EVERY past day that has raw events but no daily record — not just one boundary.
 * A multi-day gap (laptop asleep over a weekend coalesces into a single wake-up poll)
 * therefore loses no days; each un-rolled day gets its record before its raw is pruned.
 */
function lazyRollUnrolledDays(failures: StepFailure[] = []): void {
  const today = localDate(new Date());
  const config = loadConfig();
  for (const date of listEventDates()) {
    if (date >= today || dailyRecordExists(date)) continue;
    // one bad day never blocks the others
    isolated(failures, `rollup ${date}`, () => {
      const rec = buildDailyRecord(date, readDayEvents(date), config.pollIntervalSec, CONDUIT_VERSION);
      writeDailyRecord(rec);
      writeState({ lastRollupDate: date });
    });
  }
  // discard raw beyond retention (guarded by record-exists)
  isolated(failures, "prune", () => pruneOldEvents(config.retentionDays));
  writeState({ lastCaptureDate: today });
}

function doRollup(date: string): void {
  const config = loadConfig();
  const rec = buildDailyRecord(date, readDayEvents(date), config.pollIntervalSec, CONDUIT_VERSION);
  const paths = writeDailyRecord(rec);
  writeState({ lastRollupDate: date });
  console.log(`Rolled up ${date} → ${paths.md}`);
  console.log(renderMarkdown(rec));
}

function doToday(): void {
  const config = loadConfig();
  const date = localDate(new Date());
  const rec = buildDailyRecord(date, readDayEvents(date), config.pollIntervalSec, CONDUIT_VERSION);
  console.log(renderMarkdown(rec));
}

function doStatus(): void {
  const config = loadConfig();
  const date = localDate(new Date());
  const todayEvents = readDayEvents(date).length;
  console.log(`Conduit v${CONDUIT_VERSION}`);
  console.log(`  enabled:      ${config.enabled}`);
  console.log(`  poll:         ${config.pollIntervalSec}s`);
  console.log(`  sources:      ${Object.entries(config.sources).filter(([, v]) => v).map(([k]) => k).join(", ") || "(none)"}`);
  console.log(`  repos:        ${config.repos.length}`);
  console.log(`  data root:    ${DATA_ROOT}`);
  console.log(`  events today: ${todayEvents}`);
}

function doInit(): void {
  mkdirSync(DATA_ROOT, { recursive: true });
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    console.log(`Wrote default config → ${CONFIG_PATH}`);
  } else {
    console.log(`Config already exists → ${CONFIG_PATH}`);
  }
}

const cmd = import.meta.main ? (process.argv[2] ?? "status") : "";
switch (cmd) {
  case "": break; // imported (tests): run no command
  case "capture": {
    const failures: StepFailure[] = [];
    const n = runCapture(failures);
    console.log(captureLine(n, failures));
    // A failed step exits 1 and lands in the job's error log, so a fault never reads as an idle day.
    if (failures.length) {
      console.error(captureLine(n, failures));
      process.exitCode = 1;
    }
    break;
  }
  case "rollup":
    doRollup(process.argv[3] ?? localDate(new Date()));
    break;
  case "today":
    doToday();
    break;
  case "status":
    doStatus();
    break;
  case "init":
    doInit();
    break;
  case "version":
    console.log(CONDUIT_VERSION);
    break;
  default:
    console.log("usage: conduit <capture|rollup [date]|today|status|init|version>");
    process.exit(1);
}
