#!/usr/bin/env bun
/**
 * GearSync — keeps GEAR.md § Software true to what is installed and used (Pulse ISA F16).
 *
 * Weekly, from workflow `gear-software-sync`. Two outputs:
 *   1. The usage table inside GEAR.md's AUTOMATED region, a derived projection of Conduit's daily
 *      rollups, rewritten in place. Nothing outside the fenced region is ever touched (ISC-537).
 *   2. One Upgrades proposal (source `loop`) when the set of apps that are new, uninstalled, or unused
 *      for 90 days changed since the last proposal (ISC-538, ISC-539). Rows change only on the user's
 *      approval: the loop recommends, it does not edit them.
 *
 * Reads USER/CONDUIT/daily/*.json and USER/GEAR.md; its config and state live in USER/CONDUIT
 * (gear-sync.json, gear-sync-state.json). Every run writes one Replay event (ISC-540).
 *
 *   bun LIFEOS/PULSE/Conduit/GearSync.ts [--dry-run] [--json]
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { invariant } from "../../TOOLS/Invariant";
import { CLAUDE_ROOT, DAILY_DIR, DATA_ROOT } from "./paths";

export const GEAR_PATH = join(CLAUDE_ROOT, "LIFEOS", "USER", "GEAR.md");
const CONFIG_PATH = join(DATA_ROOT, "gear-sync.json");
const STATE_PATH = join(DATA_ROOT, "gear-sync-state.json");
export const START = "<!-- AUTOMATED:conduit-gear-usage START (written weekly by LIFEOS/PULSE/Conduit/GearSync.ts; edits inside are overwritten) -->";
export const END = "<!-- AUTOMATED:conduit-gear-usage END -->";

const USAGE_DAYS = 42;
const UNUSED_DAYS = 90;
const MIN_COVERAGE_FOR_UNUSED = 60;
const TOP_N = 15;
const NEW_FOCUS_MIN = 30;

/**
 * ignore: never listed (helpers, plugin portals). ignorePatterns: regexes for the same (old app copies).
 * background: listed, but never takes focus (menu-bar apps), so it is never called unused.
 * alias: installed or Conduit name to the name GEAR.md uses.
 */
export interface Config { ignore: string[]; ignorePatterns?: string[]; background?: string[]; alias: Record<string, string> }
export interface State { lastInstalled: string[]; lastProposalKey: string | null; lastRun: string | null }
export interface Diff { added: string[]; gone: string[]; unused: string[] }

export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** True when GEAR.md names this app in a bolded name, directly or through its alias. */
export function mentioned(app: string, gearNames: string[], cfg: Config): boolean {
  const names = [app, cfg.alias[app]].filter((n): n is string => typeof n === "string").map(norm).filter((n) => n.length >= 3);
  return names.some((n) => gearNames.some((g) => g === n || (g.length >= 3 && (g.includes(n) || n.includes(g)))));
}

/** Minutes per app label across the daily rollups dated within the last `days` days. */
export function focusMinutes(dailyDir: string, days: number, now = new Date()): { minutes: Map<string, number>; coveredDays: number } {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const minutes = new Map<string, number>();
  let coveredDays = 0;
  if (!existsSync(dailyDir)) return { minutes, coveredDays };
  for (const f of readdirSync(dailyDir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f) || f.slice(0, 10) < cutoff) continue;
    let j: { blocks?: { label?: string; minutes?: number }[] };
    try { j = JSON.parse(readFileSync(join(dailyDir, f), "utf8")); } catch { continue; }
    coveredDays++;
    for (const b of j.blocks ?? []) if (b.label && typeof b.minutes === "number") minutes.set(b.label, (minutes.get(b.label) ?? 0) + b.minutes);
  }
  return { minutes, coveredDays };
}

export function listApps(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".app")).map((f) => f.slice(0, -4));
}

/**
 * The names GEAR.md lists: every **bold** span outside the usage region, split on " · ", "/", "+" and
 * parentheses, normalized. Prose words never count, so "notes" in a Use column is not the Notes app.
 */
export function gearNames(doc: string): string[] {
  const s = doc.indexOf(START), e = doc.indexOf(END);
  const body = s >= 0 && e > s ? doc.slice(0, s) + doc.slice(e + END.length) : doc;
  const out = new Set<string>();
  for (const m of body.matchAll(/\*\*([^*\n]+)\*\*/g)) for (const part of m[1].split(/\s·\s|\/|\+|[()]/)) { const n = norm(part); if (n) out.add(n); }
  return [...out];
}

/** The usage table that lives between START and END. */
export function renderUsage(minutes: Map<string, number>, coveredDays: number, cfg: Config, today: string): string {
  const rows = [...minutes.entries()].filter(([a]) => !cfg.ignore.includes(a)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_N);
  const fmt = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
  return [
    START,
    `Most used over the last ${USAGE_DAYS} days, from Conduit focus time on this machine (${coveredDays} days of data, updated ${today}):`,
    "",
    "| App | Focus time |",
    "|-----|-----------:|",
    ...rows.map(([a, m]) => `| ${cfg.alias[a] ?? a} | ${fmt(m)} |`),
    END,
  ].join("\n");
}

/** Replace the fenced region. Refuses unless both markers appear exactly once, START first (ISC-537). */
export function replaceRegion(doc: string, region: string): string {
  const s = doc.indexOf(START), e = doc.indexOf(END);
  invariant(s >= 0 && e > s, "GEAR.md has the usage region markers, START before END");
  invariant(doc.indexOf(START, s + 1) < 0 && doc.indexOf(END, e + 1) < 0, "each usage marker appears once in GEAR.md");
  invariant(region.startsWith(START) && region.endsWith(END), "the new region carries both markers");
  const before = doc.slice(0, s), after = doc.slice(e + END.length);
  const out = before + region + after;
  invariant(out.startsWith(before) && out.endsWith(after), "only the fenced region changed");
  return out;
}

/** New, gone and unused apps against GEAR.md (ISC-538). */
export function computeDiff(args: {
  installed: string[]; systemApps: string[]; lastInstalled: string[]; gearNames: string[]; cfg: Config;
  focus90: Map<string, number>; covered90: number;
}): Diff {
  const { installed, systemApps, lastInstalled, gearNames, cfg, focus90, covered90 } = args;
  const patterns = (cfg.ignorePatterns ?? []).map((r) => new RegExp(r));
  const skip = (a: string) => cfg.ignore.includes(a) || patterns.some((r) => r.test(a));
  // Conduit labels differ from bundle names (a short label for a longer app name): match normalized, by prefix.
  const focusNorm = [...focus90].map(([l, m]) => [norm(l), m] as const).filter(([l]) => l.length >= 3);
  const used = (a: string) => {
    const keys = [a, cfg.alias[a]].filter((n): n is string => typeof n === "string").map(norm);
    return focusNorm.filter(([l]) => keys.some((k) => k === l || k.startsWith(l) || l.startsWith(k))).reduce((t, [, m]) => t + m, 0);
  };
  const background = new Set(cfg.background ?? []);
  const named = (a: string) => mentioned(a, gearNames, cfg);
  const added = new Set<string>();
  for (const a of installed) if (!skip(a) && !named(a)) added.add(a);
  for (const a of systemApps) if (!skip(a) && used(a) >= NEW_FOCUS_MIN && !named(a)) added.add(a);
  for (const [a, m] of focus90) if (!skip(a) && m >= NEW_FOCUS_MIN && !named(a)) added.add(a);
  const present = new Set(installed);
  const gone = lastInstalled.filter((a) => !present.has(a) && !skip(a) && named(a));
  const unused = covered90 >= MIN_COVERAGE_FOR_UNUSED ? installed.filter((a) => !skip(a) && !background.has(a) && named(a) && used(a) === 0) : [];
  return { added: [...added].sort(), gone: [...gone].sort(), unused: [...unused].sort() };
}

export const diffKey = (d: Diff): string => createHash("sha256").update(JSON.stringify(d)).digest("hex").slice(0, 16);
export const isEmpty = (d: Diff): boolean => d.added.length + d.gone.length + d.unused.length === 0;

/** File a proposal only for a non-empty diff that differs from the last one filed (ISC-539). */
export function shouldPropose(d: Diff, state: State): boolean {
  return !isEmpty(d) && diffKey(d) !== state.lastProposalKey;
}

function readJson<T>(p: string, fallback: T): T {
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : fallback;
}

function atomicWrite(p: string, body: string): void {
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, p);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dry = argv.includes("--dry-run");
  const now = new Date();
  const today = new Intl.DateTimeFormat("en-CA").format(now); // local YYYY-MM-DD, never the UTC date

  const cfg = readJson<Config>(CONFIG_PATH, { ignore: [], alias: {} });
  invariant(Array.isArray(cfg.ignore) && cfg.alias !== null && typeof cfg.alias === "object", "gear-sync.json has ignore[] and alias{}");
  const state = readJson<State>(STATE_PATH, { lastInstalled: [], lastProposalKey: null, lastRun: null });

  // No GEAR.md means the user never wrote one: there is no table to keep true, so the run ends cleanly.
  if (!existsSync(GEAR_PATH)) {
    console.log(argv.includes("--json") ? JSON.stringify({ ok: true, skipped: "no GEAR.md" }) : "GearSync: no GEAR.md to keep current; nothing to do.");
    return;
  }
  const gear = readFileSync(GEAR_PATH, "utf8");
  const usage = focusMinutes(DAILY_DIR, USAGE_DAYS, now);
  const f90 = focusMinutes(DAILY_DIR, UNUSED_DAYS, now);
  const installed = [...new Set([...listApps("/Applications"), ...listApps(join(homedir(), "Applications"))])].sort();
  const systemApps = listApps("/System/Applications");
  // No application folders to read (not macOS): there is nothing to compare against, so the run ends cleanly.
  if (installed.length === 0) {
    console.log(argv.includes("--json") ? JSON.stringify({ ok: true, skipped: "no installed apps found" }) : "GearSync: no installed apps found on this machine; nothing to do.");
    return;
  }

  const diff = computeDiff({ installed, systemApps, lastInstalled: state.lastInstalled, gearNames: gearNames(gear), cfg, focus90: f90.minutes, covered90: f90.coveredDays });
  const nextGear = replaceRegion(gear, renderUsage(usage.minutes, usage.coveredDays, cfg, today));
  const regionChanged = nextGear !== gear;
  const propose = shouldPropose(diff, state);
  let proposal: { created: boolean; id: string; reason?: string } | null = null;

  if (!dry) {
    if (regionChanged) atomicWrite(GEAR_PATH, nextGear);
    if (propose) {
      const { addUpgrade } = await import("../../TOOLS/Upgrades");
      const parts = [
        diff.added.length ? `add ${diff.added.join(", ")}` : "",
        diff.gone.length ? `remove (uninstalled) ${diff.gone.join(", ")}` : "",
        diff.unused.length ? `mark Installed or drop (no focus time in ${UNUSED_DAYS} days, may be background apps) ${diff.unused.join(", ")}` : "",
      ].filter(Boolean);
      proposal = addUpgrade({
        claim: `GEAR.md § Software is out of date with the apps on this machine: ${parts.join("; ")}.`,
        source: "loop",
        current_state: `Weekly GearSync on ${today} found ${diff.added.length} new, ${diff.gone.length} uninstalled and ${diff.unused.length} unused apps against GEAR.md § Software.`,
        recommendation: "On yes, edit the § Software rows to match: add new apps under the right group, remove uninstalled ones, and mark unused ones Installed or drop them. An app that should never be listed goes in USER/CONDUIT/gear-sync.json ignore.",
        target_surface: "context",
        evidence: [GEAR_PATH, STATE_PATH],
      });
    }
    const filed = proposal !== null && (proposal.created || proposal.reason === "duplicate");
    const nextState: State = {
      lastInstalled: installed,
      lastProposalKey: isEmpty(diff) ? null : filed ? diffKey(diff) : state.lastProposalKey,
      lastRun: now.toISOString(),
    };
    invariant(nextState.lastInstalled.length > 0, "GearSync state records a non-empty install list");
    atomicWrite(STATE_PATH, JSON.stringify(nextState, null, 2) + "\n");

    const { writeEvent } = await import("../../REPLAY/index");
    const r = writeEvent({
      id: randomUUID(), source: "conduit", ts: now.toISOString(), kind: "infra", severity: "info",
      title: `Gear sync: ${diff.added.length} new, ${diff.gone.length} gone, ${diff.unused.length} unused`,
      summary: `Usage table ${regionChanged ? "rewritten" : "unchanged"}; proposal ${proposal ? (proposal.created ? proposal.id : proposal.reason ?? "not filed") : "none needed"}.`,
      ref: "gear-software-sync", url: null, privacy_class: "personal", dedup_key: `conduit:gear-sync:${today}`,
    });
    if (!r.ok) throw new Error(`gear-sync: event refused: ${r.refused}`);
  }

  const out = { ok: true, dry, today, installed: installed.length, usageDays: usage.coveredDays, covered90: f90.coveredDays, regionChanged, propose, diff, proposal };
  console.log(argv.includes("--json") ? JSON.stringify(out) : JSON.stringify(out, null, 2));
}

if (import.meta.main) await main();
