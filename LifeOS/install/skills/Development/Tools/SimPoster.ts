#!/usr/bin/env bun
// SimPoster: an iOS simulator we boot never starts from a damaged wallpaper store.
//
// PosterBoard, the simulated iPhone's wallpaper app, crash-loops (a crash report every few
// seconds) when its store at Library/Application Support/PRBPosterExtensionDataStore is
// half-written: clock faces pointing at clock designs that are gone. The iOS 27 simulator
// never repairs it, and a simulator shut down while PosterBoard is still writing can leave
// it that way (2026-11-24 and 2026-12-11).
//
//   before <udid>   call just before booting a simulator that is off: puts back the copy of
//                   the store that last ran clean for this device type and runtime
//   after <udid>    call after shutting it down: with no PosterBoard crash for this device
//                   since 'before', keeps the store as the clean copy (first time only);
//                   with any, moves the store (and a clean copy that crashed) to the Trash so
//                   iOS builds a fresh one on the next boot
//
// Env: SIM_POSTER_HOME (default ~/Library/Caches/LifeOS/sim-poster),
//      SIM_DEVICES (default ~/Library/Developer/CoreSimulator/Devices),
//      SIM_CRASH_DIR (default ~/Library/Logs/DiagnosticReports),
//      SIM_CRASH_DOMAIN (default com.apple.CrashReporter). Tests point these at fixtures.
//
// 'before' also keeps the Mac from drawing a "quit unexpectedly" dialog when an app inside the
// simulator crashes. SpringBoard and PosterBoard are ordinary apps to macOS, so each crash put a
// dialog on the screen of whoever was at the Mac. The iOS 27.2 SpringBoard aborts now and then
// while it snapshots its wallpaper soon after boot (an assertion inside PosterUIFoundation, no
// code of ours in the stack; 2026-12-08, -10 and -12), and no boot order we tried prevents it.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const HOME = homedir();
const STATE = process.env.SIM_POSTER_HOME ?? join(HOME, "Library/Caches/LifeOS/sim-poster");
const DEVICES = process.env.SIM_DEVICES ?? join(HOME, "Library/Developer/CoreSimulator/Devices");
const CRASHES = process.env.SIM_CRASH_DIR ?? join(HOME, "Library/Logs/DiagnosticReports");
const STORE_REL = "data/Library/Application Support/PRBPosterExtensionDataStore";
const CRASH_DOMAIN = process.env.SIM_CRASH_DOMAIN ?? "com.apple.CrashReporter";

function run(cmd: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: (p.stdout.toString() + p.stderr.toString()).trim() };
}

function plistValue(plist: string, key: string): string {
  const r = run(["plutil", "-extract", key, "raw", "-o", "-", plist]);
  return r.ok ? r.out : "";
}

export function paths(udid: string) {
  if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`not a simulator UDID: ${udid}`);
  const dev = join(DEVICES, udid);
  const plist = join(dev, "device.plist");
  const kind = `${plistValue(plist, "deviceType")}__${plistValue(plist, "runtime")}`.replace(/[^A-Za-z0-9_.-]/g, "_");
  return { dev, store: join(dev, STORE_REL), clean: join(STATE, "clean", kind), stamp: join(STATE, `${udid}.boot`), kind };
}

/** PosterBoard crash reports for this device written at or after since (ms). */
export function crashesSince(udid: string, since: number): string[] {
  if (!existsSync(CRASHES)) return [];
  return readdirSync(CRASHES)
    .filter((n) => n.startsWith("PosterBoard") && n.endsWith(".ips"))
    .map((n) => join(CRASHES, n))
    .filter((f) => statSync(f).mtimeMs >= since)
    .filter((f) => readFileSync(f, "utf8").includes(udid));
}

function toTrash(p: string): boolean {
  if (!existsSync(p)) return true;
  return run(["trash", p]).ok;
}

/**
 * Crash dialogs off for this user: the report is still written, nothing is drawn. ReportCrash reads the
 * setting once per launch, so it is restarted when the setting had to change (measured 2026-12-12: the
 * dialog still came up until the agent restarted). Returns "" when it was already off.
 */
export function quietCrashDialogs(): string {
  const read = () => run(["defaults", "read", CRASH_DOMAIN, "DialogType"]);
  const now = read();
  if (now.ok && now.out === "none") return "";
  run(["defaults", "write", CRASH_DOMAIN, "DialogType", "-string", "none"]);
  if (read().out !== "none") throw new Error("could not turn the Mac's crash dialogs off");
  if (CRASH_DOMAIN === "com.apple.CrashReporter") run(["launchctl", "kickstart", "-k", `gui/${process.getuid?.() ?? 501}/com.apple.ReportCrash`]);
  return "turned the Mac's crash dialogs off; ";
}

export function before(udid: string): string {
  const p = paths(udid);
  const quiet = quietCrashDialogs();
  mkdirSync(STATE, { recursive: true });
  writeFileSync(p.stamp, String(Date.now()));
  if (!existsSync(p.clean)) return quiet + "no clean copy yet; booting with the store as it is";
  mkdirSync(p.store, { recursive: true });
  const r = run(["rsync", "-a", "--delete", `${p.clean}/`, `${p.store}/`]);
  if (!r.ok) throw new Error(`restoring the clean wallpaper store failed: ${r.out}`);
  return quiet + "restored the clean wallpaper store";
}

export function after(udid: string): string {
  const p = paths(udid);
  const since = existsSync(p.stamp) ? Number(readFileSync(p.stamp, "utf8")) : NaN;
  if (existsSync(p.stamp)) unlinkSync(p.stamp);
  if (!Number.isFinite(since)) return "no boot recorded by before; nothing to judge";
  const crashes = crashesSince(udid, since);
  if (crashes.length > 0) {
    const a = toTrash(p.store);
    const b = toTrash(p.clean);
    if (!a || !b) throw new Error("could not move the damaged wallpaper store to the Trash");
    return `PosterBoard crashed ${crashes.length}x; store${existsSync(p.clean) ? "" : " and clean copy"} moved to the Trash, iOS rebuilds it next boot`;
  }
  if (!existsSync(p.clean) && existsSync(p.store)) {
    mkdirSync(p.clean, { recursive: true });
    const r = run(["rsync", "-a", "--delete", `${p.store}/`, `${p.clean}/`]);
    if (!r.ok) throw new Error(`saving the clean wallpaper store failed: ${r.out}`);
    return "ran clean; saved this store as the clean copy";
  }
  return "ran clean";
}

if (import.meta.main) {
  const [cmd, udid] = process.argv.slice(2);
  try {
    if (cmd === "before" && udid) console.log(`sim-poster: ${before(udid)}`);
    else if (cmd === "after" && udid) console.log(`sim-poster: ${after(udid)}`);
    else { console.error("usage: SimPoster.ts before|after <udid>"); process.exit(2); }
  } catch (e) {
    console.error(`sim-poster: ${(e as Error).message}`);
    process.exit(1);
  }
}
