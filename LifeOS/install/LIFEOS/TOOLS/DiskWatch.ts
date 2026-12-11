#!/usr/bin/env bun
/**
 * @version 0.0.2.1
 * DiskWatch — warns before the startup disk fills, and says how fast it is falling.
 *
 * Run every 5 minutes by the `disk-watch` workflow. Each run reads the data volume's free space, compares it with the
 * last sample, and writes one Replay event when it matters:
 *   - high (Vigil texts the principal): free under LOW_GB, where a write can fail with ENOSPC before macOS purges.
 *   - medium (digest): free under WARN_GB, or falling fast enough to reach LOW_GB within FALL_HORIZON_MIN.
 *   - nothing on a healthy run (the engine already records that it ran).
 * One alert per level per hour (dedup key), so a slow slide does not text every five minutes.
 *
 * Leftover run folders and APFS-purgeable files can reduce available disk space.
 * Monitor free space because builds can fail with ENOSPC before macOS reclaims it.
 *
 * Why it names directories: a "falling" text that said only how fast left the writer to be hunted by hand. The
 * `disk-growth` workflow runs `--sizes` hourly: it measures the configured roots and system temp folders (temp leftovers grouped by
 * name, so a thousand folders sharing a prefix read as one), and every warn or low event names the folders that grew most
 * over the last day. The usual cause is temp folders that killed runs leave behind (an engine's snapshots, Replay drill
 * copies). Chrome's code-sign clones read large in du but share blocks with the app; they are swept hourly too, so du of
 * the temp folder stays readable.
 *
 * USAGE: bun DiskWatch.ts [--json] [--dry-run]     one free-space reading (every 5 minutes)
 *        bun DiskWatch.ts --sizes [--force]         one folder-size snapshot (hourly; a no-op when the last is under 55 min old)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { invariant } from "./Invariant";
import { lifeosPath } from "./Paths";

export const LOW_GB = 60;
export const WARN_GB = 150;
/** Warn on a falling reading when it projects free space below LOW_GB within this many minutes. */
export const FALL_HORIZON_MIN = 60;
const VOLUME = "/System/Volumes/Data";
const STATE = lifeosPath("MEMORY", "STATE", "disk-watch.json");
const SIZES = lifeosPath("MEMORY", "STATE", "disk-watch-sizes.json");
/** Snapshots kept: two days of hourly ones. */
export const KEEP_SNAPSHOTS = 48;
/** Folders under this are not kept in a snapshot (a missing folder counts as zero, so its later growth still shows). */
export const KEEP_MIN_KB = 65536;
/** Growth under this is noise, never named. */
export const NAME_MIN_GB = 1;

export type SizeSnapshot = { at: string; kb: Record<string, number> };
export type Growth = { path: string; gb: number };

export type Sample = { at: string; freeGb: number };
export type Reading = { at: string; freeGb: number; rateGbPerMin: number | null; level: "ok" | "warn" | "low" };

export function freeGb(volume = VOLUME): number {
  const out = spawnSync("df", ["-k", volume], { encoding: "utf8" }).stdout.trim().split("\n").pop() ?? "";
  const kb = Number(out.split(/\s+/)[3]);
  invariant(Number.isFinite(kb) && kb >= 0, `df gave no free size for ${volume}`);
  return kb / 1048576;
}

/** The level for this reading: low under LOW_GB, warn under WARN_GB or when the fall would reach LOW_GB within FALL_HORIZON_MIN. */
export function classify(free: number, last: Sample | null, now: Date): Reading {
  const mins = last ? (now.getTime() - Date.parse(last.at)) / 60000 : 0;
  const rate = last && mins >= 1 ? (last.freeGb - free) / mins : null;
  const lowSoon = rate !== null && rate > 0 && (free - LOW_GB) / rate < FALL_HORIZON_MIN;
  const level = free < LOW_GB ? "low" : free < WARN_GB || lowSoon ? "warn" : "ok";
  return { at: now.toISOString(), freeGb: free, rateGbPerMin: rate, level };
}

export function event(r: Reading, growth: Growth[] = [], home = "") {
  const free = `${r.freeGb.toFixed(0)} GB free`;
  const growing = growthText(growth, home);
  const top = growth[0] ? `; most growth: ${shortPath(growth[0].path, home)} +${growth[0].gb.toFixed(0)} GB` : "";
  const fall = r.rateGbPerMin !== null && r.rateGbPerMin > 0 ? `, falling ${r.rateGbPerMin.toFixed(1)} GB a minute` : "";
  const eta = r.rateGbPerMin && r.rateGbPerMin > 0.1 ? ` (full in about ${Math.round(r.freeGb / r.rateGbPerMin)} minutes at this rate)` : "";
  return {
    id: crypto.randomUUID(), source: "disk-watch", ts: r.at, kind: "infra" as const,
    severity: (r.level === "low" ? "high" : "medium") as "high" | "medium",
    title: r.level === "low" ? `Mac disk nearly full: ${free}${top}` : `Mac disk falling: ${free}${fall}${top}`,
    summary: `${free}${fall}${eta}.${growing ? ` ${growing}` : ""} Under ${LOW_GB} GB a build or write can fail before macOS purges its caches.`,
    ref: "LIFEOS/TOOLS/DiskWatch.ts", url: null, privacy_class: "public" as const,
    dedup_key: `disk-watch:${r.level}:${r.at.slice(0, 13)}`,
    meta: { freeGb: Math.round(r.freeGb), rateGbPerMin: r.rateGbPerMin === null ? null : Math.round(r.rateGbPerMin * 10) / 10, level: r.level },
  };
}

/** System temp roots and optional home-relative roots from USER/CONFIG/disk-watch.json. */
export function growthRoots(home: string, userTemp: string | null): { root: string; temp: boolean }[] {
  const temps = ["/private/tmp", ...(userTemp ? [userTemp.replace(/\/T\/?$/, "/T"), userTemp.replace(/\/T\/?$/, "/X")] : [])];
  let roots: string[] = [];
  try {
    const { growthRoots } = JSON.parse(readFileSync(lifeosPath("USER", "CONFIG", "disk-watch.json"), "utf8"));
    if (Array.isArray(growthRoots)) {
      roots = growthRoots.filter((root): root is string => typeof root === "string" &&
        root.trim() !== "" && !root.startsWith("/") && !root.split("/").includes(".."));
    }
  } catch { /* no growth roots configured */ }
  const plain = home ? roots.map((root) => `${home}/${root}`) : [];
  return [...temps.map((root) => ({ root, temp: true })), ...plain.map((root) => ({ root, temp: false }))];
}

/** The name a child folder is counted under: a temp folder loses its random suffix, so every run of one writer adds up. */
export function groupName(parent: string, child: string, temp: boolean): string {
  if (!temp) return `${parent}/${child}`;
  return `${parent}/${child.replace(/([-_.])[A-Za-z0-9]{6,}$/, "$1*")}`;
}

/** Sums `du -k -d 1` lines (size TAB path) into group totals; the parent's own total line is skipped. */
export function groupDu(parent: string, duOut: string, temp: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of duOut.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const kb = Number(line.slice(0, tab));
    const p = line.slice(tab + 1);
    if (!Number.isFinite(kb) || p === parent || !p.startsWith(`${parent}/`)) continue;
    const key = groupName(parent, p.slice(parent.length + 1), temp);
    out[key] = (out[key] ?? 0) + kb;
  }
  return out;
}

/** The folders that grew most between the oldest snapshot inside `windowH` hours and the newest, largest first. */
export function topGrowth(snaps: SizeSnapshot[], now: Date, n = 3, windowH = 24): Growth[] {
  const inWindow = snaps.filter((s) => now.getTime() - Date.parse(s.at) <= windowH * 3_600_000).sort((a, b) => a.at.localeCompare(b.at));
  if (inWindow.length < 2) return [];
  const [first, last] = [inWindow[0], inWindow[inWindow.length - 1]];
  return Object.entries(last.kb)
    .map(([path, kb]) => ({ path, gb: (kb - (first.kb[path] ?? 0)) / 1048576 }))
    .filter((g) => g.gb >= NAME_MIN_GB)
    .sort((a, b) => b.gb - a.gb)
    .slice(0, n);
}

/** A path as a person reads it: home as ~, the per-user temp folders as temp/ and clones/. */
export function shortPath(p: string, home: string): string {
  return p.replace(/^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/T\//, "temp/").replace(/^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/X\//, "clones/")
    .replace(/^\/private\/tmp\//, "/tmp/").replace(new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`), "~/");
}

export function growthText(g: Growth[], home: string): string {
  return g.length ? `Growing most in the last day: ${g.map((x) => `${shortPath(x.path, home)} +${x.gb.toFixed(0)} GB`).join(", ")}.` : "";
}

function readSizes(): SizeSnapshot[] {
  try { return existsSync(SIZES) ? (JSON.parse(readFileSync(SIZES, "utf8")) as SizeSnapshot[]) : []; } catch { return []; }
}

/** One hourly snapshot: every root measured in parallel, each du bounded so one slow tree cannot stall the rest. */
async function snapshotSizes(force: boolean): Promise<string> {
  const snaps = readSizes();
  const last = snaps[snaps.length - 1];
  if (!force && last && Date.now() - Date.parse(last.at) < 55 * 60_000) return `sizes: last snapshot ${last.at}, skipped`;
  const home = process.env.HOME ?? "";
  const userTemp = spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout?.trim() || null;
  const kb: Record<string, number> = {};
  // One root at a time: scanning them together put a du per root on the disk at once, on a Mac that was already overloaded.
  for (const { root, temp } of growthRoots(home, userTemp).filter((r) => existsSync(r.root))) {
    const proc = Bun.spawn(["du", "-k", "-d", "1", "-x", root], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), 15 * 60_000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    Object.assign(kb, groupDu(root.replace(/\/$/, ""), out, temp));
  }
  const kept = Object.fromEntries(Object.entries(kb).filter(([, v]) => v >= KEEP_MIN_KB));
  const next = [...snaps, { at: new Date().toISOString(), kb: kept }].slice(-KEEP_SNAPSHOTS);
  mkdirSync(dirname(SIZES), { recursive: true });
  writeFileSync(`${SIZES}.tmp`, JSON.stringify(next));
  renameSync(`${SIZES}.tmp`, SIZES);
  return `sizes: ${Object.keys(kb).length} folders measured, ${Object.keys(kept).length} kept, ${next.length} snapshots kept`;
}

function readLast(): Sample | null {
  try { return existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as Sample) : null; } catch { return null; }
}

function writeLast(s: Sample): void {
  invariant(Number.isFinite(s.freeGb) && s.freeGb >= 0 && !Number.isNaN(Date.parse(s.at)), "a disk sample has a time and a free size");
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s));
  renameSync(`${STATE}.tmp`, STATE);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--sizes")) {
    console.log(await snapshotSizes(args.includes("--force")));
    process.exit(0);
  }
  const r = classify(freeGb(), readLast(), new Date());
  if (!args.includes("--dry-run")) {
    writeLast({ at: r.at, freeGb: r.freeGb });
    if (r.level !== "ok") {
      const { writeEvent } = await import("../REPLAY/index");
      const sent = writeEvent(event(r, topGrowth(readSizes(), new Date()), process.env.HOME ?? "")) as { ok: boolean; refused?: string };
      if (!sent.ok) console.error(`disk-watch: Replay refused the event: ${sent.refused}`);
    }
  }
  console.log(args.includes("--json") ? JSON.stringify(r) : `${r.level}: ${r.freeGb.toFixed(1)} GB free${r.rateGbPerMin === null ? "" : `, ${r.rateGbPerMin.toFixed(2)} GB/min`}`);
}
