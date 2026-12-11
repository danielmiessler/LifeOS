#!/usr/bin/env bun
/**
 * Preflight — read-only host check, run before DetectEnv and before anything is installed.
 *
 * Reads one manifest of the commands LifeOS needs (NEEDS below) and reports each as ready, missing, or installed
 * but not on PATH, with what needs it and the install command for the detected package manager (brew, apt, dnf,
 * pacman, zypper). It installs nothing. A bare server used to fail late and indirectly: a missing compiler broke a
 * native build, a missing ffmpeg surfaced in the first skill that ran it, and bun in ~/.bun/bin off PATH looked
 * exactly like no bun at all. public issue #2535, @toastymcphone-cmd
 *
 * Usage: bun Tools/Preflight.ts [--components <csv>] [--decline-services <csv>] [--json]
 * Exit:  0 ready (optional tools may still be missing)
 *        1 a required tool is missing: install it, then run Preflight again
 *        3 a tool is installed but not on PATH: add its directory to PATH, reload the shell, restart the installer
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findBin } from "./InstallEngine";

export type PackageManager = "brew" | "apt" | "dnf" | "pacman" | "zypper";

export interface Need {
  /** The name shown in the report. */
  name: string;
  /** Any one of these commands satisfies the need. */
  bins: string[];
  /** true everywhere; "darwin" on macOS only. */
  required: boolean | "darwin";
  neededBy: string;
  /** Package name per manager. */
  pkg: Partial<Record<PackageManager, string>>;
  /** A command that replaces the package manager for this need, by platform. */
  direct?: Partial<Record<NodeJS.Platform | "any", string>>;
  /** A caveat printed with the command, per manager. */
  note?: Partial<Record<PackageManager, string>>;
}

const XCODE = "xcode-select --install";
// On macOS make, cc and c++ come from the Command Line Tools: Homebrew's make installs only `gmake`.
const NATIVE_BUILD = "Pulse Desktop's native terminal module (node-pty) on macOS";
const MENU_BAR = "Pulse menu-bar app";

export const NEEDS: Need[] = [
  { name: "bun", bins: ["bun"], required: true, neededBy: "every install tool", pkg: {}, direct: { any: "curl -fsSL https://bun.sh/install | bash" } },
  { name: "git", bins: ["git"], required: true, neededBy: "fetching and updating the release", pkg: { brew: "git", apt: "git", dnf: "git", pacman: "git", zypper: "git" }, direct: { darwin: XCODE } },
  { name: "swiftc", bins: ["swiftc"], required: "darwin", neededBy: MENU_BAR, pkg: {}, direct: { darwin: XCODE } },
  { name: "make", bins: ["make"], required: "darwin", neededBy: NATIVE_BUILD, pkg: { apt: "make", dnf: "make", pacman: "make", zypper: "make" }, direct: { darwin: XCODE } },
  { name: "C compiler", bins: ["cc", "gcc", "clang"], required: "darwin", neededBy: NATIVE_BUILD, pkg: { apt: "gcc", dnf: "gcc", pacman: "gcc", zypper: "gcc" }, direct: { darwin: XCODE } },
  { name: "C++ compiler", bins: ["c++", "g++", "clang++"], required: "darwin", neededBy: NATIVE_BUILD, pkg: { apt: "g++", dnf: "gcc-c++", pacman: "gcc", zypper: "gcc-c++" }, direct: { darwin: XCODE } },
  {
    name: "ffmpeg", bins: ["ffmpeg"], required: false, neededBy: "audio and video skills",
    pkg: { brew: "ffmpeg", apt: "ffmpeg", dnf: "ffmpeg", pacman: "ffmpeg", zypper: "ffmpeg" },
    note: { dnf: "on RHEL-family systems ffmpeg needs the CRB repository enabled and usually comes from RPM Fusion or EPEL" },
  },
  {
    name: "yt-dlp", bins: ["yt-dlp"], required: false, neededBy: "video download skills",
    pkg: { brew: "yt-dlp", apt: "yt-dlp", dnf: "yt-dlp", pacman: "yt-dlp", zypper: "yt-dlp" },
    note: { dnf: "on RHEL-family systems yt-dlp usually comes from EPEL" },
  },
  {
    name: "ImageMagick 7", bins: ["magick"], required: false, neededBy: "image skills",
    pkg: { brew: "imagemagick", apt: "imagemagick", dnf: "ImageMagick", pacman: "imagemagick", zypper: "ImageMagick" },
    note: {
      dnf: "RHEL-family systems ship ImageMagick 6, which has no `magick` command; ImageMagick 7 needs the Remi repository",
      apt: "older Debian and Ubuntu releases ship ImageMagick 6, which has no `magick` command",
    },
  },
  { name: "pip", bins: ["pip3", "pip"], required: false, neededBy: "Python-based skill helpers", pkg: { brew: "python", apt: "python3-pip", dnf: "python3-pip", pacman: "python-pip", zypper: "python3-pip" } },
  { name: "npm", bins: ["npm"], required: false, neededBy: "skills that install npm packages", pkg: { brew: "node", apt: "npm", dnf: "npm", pacman: "npm", zypper: "npm" } },
];

/** Directories installers put commands in that are often not on PATH yet (`command -v` cannot see them). */
export function offPathDirs(home: string): string[] {
  return [join(home, ".bun", "bin"), join(home, ".local", "bin"), join(home, ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

const MANAGERS: Array<{ pm: PackageManager; bin: string }> = [
  { pm: "brew", bin: "brew" }, { pm: "apt", bin: "apt-get" }, { pm: "dnf", bin: "dnf" }, { pm: "pacman", bin: "pacman" }, { pm: "zypper", bin: "zypper" },
];

export interface Host {
  platform: NodeJS.Platform;
  home: string;
  isRoot: boolean;
  which: (bin: string) => string | null;
  exists: (path: string) => boolean;
  /** macOS only: are the Command Line Tools installed (xcode-select -p succeeds)? Absent means unknown. */
  clt?: () => boolean;
  /** macOS only: the compiler selected by xcrun, if available. */
  swiftc?: () => string | null;
}

export type Status = "ready" | "missing" | "off-path";
export interface Check { name: string; status: Status; required: boolean; neededBy: string; path?: string }
export interface Report { platform: NodeJS.Platform; packageManager: PackageManager | null; checks: Check[]; commands: string[]; notes: string[]; exitCode: 0 | 1 | 3 }

export function detectPackageManager(host: Host): PackageManager | null {
  for (const { pm, bin } of MANAGERS) {
    if (pm === "brew" && host.platform !== "darwin" && host.platform !== "linux") continue;
    if (host.which(bin)) return pm;
  }
  return null;
}

export function check(need: Need, host: Host): Check {
  const required = need.required === true || (need.required === "darwin" && host.platform === "darwin");
  const base = { name: need.name, required, neededBy: need.neededBy };
  if (need.neededBy === MENU_BAR) {
    const path = host.swiftc?.();
    return path ? { ...base, status: "ready", path } : { ...base, status: "missing" };
  }
  for (const bin of need.bins) {
    const p = host.which(bin);
    // macOS ships /usr/bin/git, make, cc and c++ as stubs that only offer the Command Line Tools install, so on
    // darwin they count as present only when the tools are (public issue #2535, review finding 2026-11-19).
    if (p && host.platform === "darwin" && need.direct?.darwin === XCODE && p.startsWith("/usr/bin/") && host.clt && !host.clt()) continue;
    if (p) return { ...base, status: "ready", path: p };
  }
  for (const dir of offPathDirs(host.home)) {
    for (const bin of need.bins) {
      const p = join(dir, bin);
      if (host.exists(p)) return { ...base, status: "off-path", path: p };
    }
  }
  return { ...base, status: "missing" };
}

/** The install commands for the missing tools: one line per package manager call, `sudo` dropped for root. */
export function installCommands(missing: Need[], pm: PackageManager | null, host: Host): { commands: string[]; notes: string[] } {
  const sudo = host.isRoot ? "" : "sudo ";
  const commands: string[] = [];
  const notes: string[] = [];
  const pkgs: string[] = [];
  for (const need of missing) {
    const direct = need.direct?.[host.platform] ?? need.direct?.any;
    if (direct) { if (!commands.includes(direct)) commands.push(direct); continue; }
    const pkg = pm ? need.pkg[pm] : undefined;
    if (!pkg) { notes.push(`${need.name}: no package known for ${pm ?? "this host"}; install it by hand`); continue; }
    if (!pkgs.includes(pkg)) pkgs.push(pkg);
    const note = pm ? need.note?.[pm] : undefined;
    if (note) notes.push(`${need.name}: ${note}`);
  }
  if (pkgs.length && pm) {
    const list = pkgs.join(" ");
    commands.push({
      brew: `brew install ${list}`,
      // A fresh Debian or Ubuntu server has an empty package index until `apt update` runs.
      apt: `${sudo}apt update && ${sudo}apt install -y ${list}`,
      dnf: `${sudo}dnf install -y ${list}`,
      pacman: `${sudo}pacman -S --needed ${list}`,
      zypper: `${sudo}zypper install -y ${list}`,
    }[pm]);
  }
  return { commands, notes };
}

export function preflight(host: Host, needs: Need[] = NEEDS, components: readonly string[] = [], declineServices: readonly string[] = []): Report {
  const mac = host.platform === "darwin";
  const menuBar = mac && !declineServices.some((label) => label === "pulse-menubar" || label === "com.lifeos.pulse-menubar");
  needs = needs.filter((need) => {
    if (need.neededBy === NATIVE_BUILD) return mac && components.includes("pulse-desktop");
    if (need.neededBy === MENU_BAR) return menuBar;
    return true;
  });
  const pm = detectPackageManager(host);
  const checks = needs.map((n) => check(n, host));
  const missing = needs.filter((_, i) => checks[i]!.status === "missing");
  const { commands, notes } = installCommands(missing, pm, host);
  if (host.platform === "linux") {
    const sandboxTools = [{ bin: "bwrap", name: "bubblewrap (bwrap)" }, { bin: "socat", name: "socat" }];
    const unavailable = sandboxTools.filter(({ bin }) => !host.which(bin)).map(({ name }) => name);
    if (unavailable.length) notes.push(`Claude Code's Bash sandbox is unavailable on Linux. Missing ${unavailable.join(" and ")} on PATH. Bash commands will follow the permission rules alone.`);
  }
  const exitCode = checks.some((c) => c.required && c.status === "missing") ? 1 : checks.some((c) => c.status === "off-path") ? 3 : 0;
  return { platform: host.platform, packageManager: pm, checks, commands, notes, exitCode };
}

export function render(r: Report): string {
  const label: Record<Status, string> = { ready: "ready   ", missing: "missing ", "off-path": "off PATH" };
  const lines = [`LifeOS preflight: ${r.platform}, package manager ${r.packageManager ?? "none found"}`];
  for (const c of r.checks) {
    const tail = c.status === "ready" ? c.path : c.status === "off-path" ? `found at ${c.path}, not on PATH` : `${c.required ? "required" : "optional"}, for ${c.neededBy}`;
    lines.push(`  ${label[c.status]}  ${c.name.padEnd(14)} ${tail}`);
  }
  if (r.commands.length) lines.push("", "Install the missing tools (Preflight installs nothing itself):", ...r.commands.map((c) => `  ${c}`));
  if (r.notes.length) lines.push("", ...r.notes.map((n) => `  note: ${n}`));
  if (r.exitCode === 1) lines.push("", "A required tool is missing. Install it, then run Preflight again.");
  if (r.exitCode === 3) lines.push("", "A tool is installed but not on PATH. Add its directory to PATH, reload the shell, and restart the installer.");
  if (r.exitCode === 0) lines.push("", "Ready.");
  return lines.join("\n");
}

if (import.meta.main) {
  const host: Host = {
    platform: process.platform,
    home: process.env.HOME || homedir(),
    isRoot: typeof process.getuid === "function" && process.getuid() === 0,
    which: (bin) => findBin(bin),
    exists: (p) => existsSync(p),
    clt: () => spawnSync("xcode-select", ["-p"], { stdio: "ignore", timeout: 5_000 }).status === 0,
    swiftc: () => {
      const result = spawnSync("xcrun", ["--find", "swiftc"], { encoding: "utf8", timeout: 5_000 });
      return result.status === 0 ? result.stdout.trim() : null;
    },
  };
  const args = process.argv.slice(2);
  const csv = (flag: string): string[] => {
    const i = args.indexOf(flag);
    return i === -1 ? [] : (args[i + 1] ?? "").split(",").map((name) => name.trim());
  };
  const report = preflight(host, NEEDS, csv("--components"), csv("--decline-services"));
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : render(report));
  process.exit(report.exitCode);
}
